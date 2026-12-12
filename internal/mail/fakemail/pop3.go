package fakemail

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

// POP3Message is one message in an account's POP3 maildrop.
type POP3Message struct {
	UIDL string
	Data []byte
}

// POP3Failure makes the fake POP3 server misbehave once, for tests of a
// session that breaks part-way.
type POP3Failure struct {
	// Command is the POP3 command (RETR, DELE, QUIT, ...) the failure hits.
	Command string
	// Drop cuts the connection instead of replying, as a server or network
	// that dies mid-session would. Otherwise Reply is sent (an -ERR line).
	Drop  bool
	Reply string
}

// pop3State holds the fake POP3 listeners, every account's maildrop, and
// what sessions did. It shares the Server's accounts and certificate.
type pop3State struct {
	listeners []net.Listener

	mu       sync.Mutex
	drops    map[string]*pop3Drop
	failures []POP3Failure
	log      []string
	changed  chan struct{}

	plainAddr    string
	startTLSAddr string
	tlsAddr      string
}

// pop3Drop is one account's maildrop. A session holds the lock (RFC 1939's
// exclusive-access lock) from sign-in until it ends.
type pop3Drop struct {
	msgs    []POP3Message
	locked  bool
	nextID  int
	refusal string // "-ERR ..." sent to PASS until cleared
	tries   int
}

// POP3PlainAddr returns the host:port of the plain POP3 listener (Local bridge).
func (s *Server) POP3PlainAddr() string { return s.pop3.plainAddr }

// POP3StartTLSAddr returns the host:port of the POP3 listener that offers STLS.
func (s *Server) POP3StartTLSAddr() string { return s.pop3.startTLSAddr }

// POP3TLSAddr returns the host:port of the implicit TLS POP3 listener.
func (s *Server) POP3TLSAddr() string { return s.pop3.tlsAddr }

func (s *Server) pop3Drop(username string) *pop3Drop {
	if s.pop3.drops == nil {
		s.pop3.drops = make(map[string]*pop3Drop)
	}
	d := s.pop3.drops[username]
	if d == nil {
		d = &pop3Drop{}
		s.pop3.drops[username] = d
	}
	return d
}

// DeliverPOP3 adds a raw RFC 5322 message to the account's POP3 maildrop and
// returns its UIDL.
func (a *Account) DeliverPOP3(raw []byte) string {
	p := &a.server.pop3
	p.mu.Lock()
	defer p.mu.Unlock()
	d := a.server.pop3Drop(a.username)
	d.nextID++
	sum := sha256.Sum256(append([]byte(strconv.Itoa(d.nextID)+":"), raw...))
	uidl := hex.EncodeToString(sum[:8])
	d.msgs = append(d.msgs, POP3Message{UIDL: uidl, Data: bytes.Clone(raw)})
	return uidl
}

// DeliverPOP3WithUIDL adds a raw message under the given UIDL, which may
// repeat one already in the maildrop, as a faulty server's can.
func (a *Account) DeliverPOP3WithUIDL(raw []byte, uidl string) {
	p := &a.server.pop3
	p.mu.Lock()
	defer p.mu.Unlock()
	d := a.server.pop3Drop(a.username)
	d.nextID++
	d.msgs = append(d.msgs, POP3Message{UIDL: uidl, Data: bytes.Clone(raw)})
}

// DeliverPOP3Message builds a message from structured fields and adds it to
// the POP3 maildrop.
func (a *Account) DeliverPOP3Message(m SeedMessage) string {
	return a.DeliverPOP3(a.buildSeedMessage(m))
}

// POP3Messages returns the account's maildrop as it stands, oldest first.
func (a *Account) POP3Messages() []POP3Message {
	p := &a.server.pop3
	p.mu.Lock()
	defer p.mu.Unlock()
	d := a.server.pop3Drop(a.username)
	out := make([]POP3Message, len(d.msgs))
	for i, m := range d.msgs {
		out[i] = POP3Message{UIDL: m.UIDL, Data: bytes.Clone(m.Data)}
	}
	return out
}

// FailPOP3Logins makes every POP3 PASS fail with reply (a full "-ERR ..."
// line, such as "-ERR [AUTH] Invalid credentials" or "-ERR [SYS/TEMP] Try
// again later") until it is called again with "".
func (a *Account) FailPOP3Logins(reply string) {
	p := &a.server.pop3
	p.mu.Lock()
	defer p.mu.Unlock()
	a.server.pop3Drop(a.username).refusal = reply
}

// POP3LoginAttempts counts POP3 PASS commands for this username.
func (a *Account) POP3LoginAttempts() int {
	p := &a.server.pop3
	p.mu.Lock()
	defer p.mu.Unlock()
	return a.server.pop3Drop(a.username).tries
}

// FailPOP3 queues failures: each one hits the next session command that
// matches its Command.
func (s *Server) FailPOP3(failures ...POP3Failure) {
	s.pop3.mu.Lock()
	defer s.pop3.mu.Unlock()
	s.pop3.failures = append(s.pop3.failures, failures...)
}

// POP3Log returns every command POP3 sessions sent, in order, with PASS
// arguments hidden: "USER alice", "PASS ***", "RETR 1", "DELE 1", "QUIT".
// A session that ended without QUIT is followed by "<dropped>".
func (s *Server) POP3Log() []string {
	s.pop3.mu.Lock()
	defer s.pop3.mu.Unlock()
	return append([]string(nil), s.pop3.log...)
}

// WaitPOP3Log blocks until the log holds an entry equal to want, or ctx ends.
func (s *Server) WaitPOP3Log(ctx context.Context, want string) error {
	for {
		s.pop3.mu.Lock()
		found := false
		for _, l := range s.pop3.log {
			if l == want {
				found = true
				break
			}
		}
		changed := s.pop3.changed
		s.pop3.mu.Unlock()
		if found {
			return nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return fmt.Errorf("fakemail: waiting for POP3 %q: %w", want, ctx.Err())
		}
	}
}

func (s *Server) recordPOP3(line string) {
	s.pop3.mu.Lock()
	defer s.pop3.mu.Unlock()
	s.pop3.log = append(s.pop3.log, line)
	if s.pop3.changed != nil {
		close(s.pop3.changed)
	}
	s.pop3.changed = make(chan struct{})
}

func (s *Server) takePOP3Failure(cmd string) *POP3Failure {
	s.pop3.mu.Lock()
	defer s.pop3.mu.Unlock()
	for i, f := range s.pop3.failures {
		if strings.EqualFold(f.Command, cmd) {
			s.pop3.failures = append(s.pop3.failures[:i:i], s.pop3.failures[i+1:]...)
			return &f
		}
	}
	return nil
}

func (s *Server) startPOP3() error {
	s.pop3.mu.Lock()
	s.pop3.changed = make(chan struct{})
	s.pop3.mu.Unlock()
	listen := func(mode listenerMode, addr *string) error {
		bind := s.opts.ListenAddr
		if host, _, err := net.SplitHostPort(bind); err == nil {
			bind = net.JoinHostPort(host, "0")
		}
		if mode == modePlain && s.opts.POP3ListenAddr != "" {
			bind = s.opts.POP3ListenAddr
		}
		ln, err := net.Listen("tcp", bind)
		if err != nil {
			return err
		}
		*addr = ln.Addr().String()
		if mode == modeImplicitTLS {
			ln = tls.NewListener(ln, s.tlsCfg.Clone())
		}
		s.pop3.listeners = append(s.pop3.listeners, ln)
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			for {
				conn, err := ln.Accept()
				if err != nil {
					return
				}
				s.mu.Lock()
				if s.closed {
					s.mu.Unlock()
					_ = conn.Close()
					return
				}
				s.conns[conn] = struct{}{}
				s.wg.Add(1)
				s.mu.Unlock()
				go func() {
					defer s.wg.Done()
					defer func() {
						s.mu.Lock()
						delete(s.conns, conn)
						s.mu.Unlock()
						_ = conn.Close()
					}()
					(&pop3Session{server: s, mode: mode}).serve(conn)
				}()
			}
		}()
		return nil
	}
	if s.opts.EnablePlain {
		if err := listen(modePlain, &s.pop3.plainAddr); err != nil {
			return fmt.Errorf("fakemail: listen pop3 plain: %w", err)
		}
	}
	if s.opts.EnableStartTLS {
		if err := listen(modeStartTLS, &s.pop3.startTLSAddr); err != nil {
			return fmt.Errorf("fakemail: listen pop3 stls: %w", err)
		}
	}
	if s.opts.EnableTLS {
		if err := listen(modeImplicitTLS, &s.pop3.tlsAddr); err != nil {
			return fmt.Errorf("fakemail: listen pop3 tls: %w", err)
		}
	}
	return nil
}

func (s *Server) closePOP3() {
	for _, ln := range s.pop3.listeners {
		_ = ln.Close()
	}
}

type pop3Session struct {
	server   *Server
	mode     listenerMode
	conn     net.Conn
	br       *bufio.Reader
	bw       *bufio.Writer
	tls      bool
	user     string
	drop     *pop3Drop
	snapshot []POP3Message
	deleted  map[int]bool
}

func (p *pop3Session) serve(conn net.Conn) {
	p.conn = conn
	p.br = bufio.NewReader(conn)
	p.bw = bufio.NewWriter(conn)
	p.tls = p.mode == modeImplicitTLS
	quit := false
	releaseDrop := func(commit bool) {
		if p.drop == nil {
			return
		}
		p.server.pop3.mu.Lock()
		if commit {
			// UPDATE state: DELE takes effect only on QUIT.
			kept := p.drop.msgs[:0:0]
			for _, m := range p.drop.msgs {
				if !p.deletedUIDL(m.UIDL) {
					kept = append(kept, m)
				}
			}
			p.drop.msgs = kept
		}
		p.drop.locked = false
		p.drop = nil
		p.server.pop3.mu.Unlock()
	}
	defer func() {
		releaseDrop(false)
		if !quit {
			p.server.recordPOP3("<dropped>")
		}
	}()
	p.reply("+OK fakemail POP3 ready")
	for {
		_ = conn.SetReadDeadline(time.Now().Add(time.Minute))
		line, err := p.br.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		cmd, arg, _ := strings.Cut(line, " ")
		cmd = strings.ToUpper(cmd)
		if cmd == "PASS" {
			p.server.recordPOP3("PASS ***")
		} else {
			p.server.recordPOP3(strings.TrimSpace(cmd + " " + arg))
		}
		if f := p.server.takePOP3Failure(cmd); f != nil {
			if f.Drop {
				return
			}
			p.reply(f.Reply)
			continue
		}
		switch cmd {
		case "CAPA":
			lines := []string{"USER", "RESP-CODES", "AUTH-RESP-CODE", "PIPELINING"}
			if !p.server.opts.POP3DisableTOP {
				lines = append(lines, "TOP")
			}
			if !p.server.opts.POP3DisableUIDL {
				lines = append(lines, "UIDL")
			}
			if p.mode == modeStartTLS && !p.tls && !p.server.opts.POP3DisableSTLS {
				lines = append(lines, "STLS")
			}
			p.multi("+OK capability list follows", lines)
		case "STLS":
			if p.mode != modeStartTLS || p.tls || p.drop != nil || p.server.opts.POP3DisableSTLS {
				p.reply("-ERR STLS not available")
				continue
			}
			p.reply("+OK begin TLS")
			tlsConn := tls.Server(conn, p.server.tlsCfg.Clone())
			if err := tlsConn.Handshake(); err != nil {
				return
			}
			p.conn = tlsConn
			p.br = bufio.NewReader(tlsConn)
			p.bw = bufio.NewWriter(tlsConn)
			p.tls = true
			conn = tlsConn
		case "USER":
			if p.drop != nil {
				p.reply("-ERR already signed in")
				continue
			}
			if p.mode != modePlain && !p.tls {
				p.reply("-ERR [AUTH] TLS required")
				continue
			}
			p.user = arg
			p.reply("+OK")
		case "PASS":
			if p.user == "" || p.drop != nil {
				p.reply("-ERR USER first")
				continue
			}
			p.pass(arg)
		case "QUIT":
			quit = true
			releaseDrop(true)
			p.reply("+OK bye")
			return
		case "NOOP":
			p.authed(func() { p.reply("+OK") })
		case "STAT":
			p.authed(func() {
				n, size := 0, 0
				for i, m := range p.snapshot {
					if !p.deleted[i] {
						n++
						size += len(m.Data)
					}
				}
				p.reply(fmt.Sprintf("+OK %d %d", n, size))
			})
		case "LIST", "UIDL":
			if cmd == "UIDL" && p.server.opts.POP3DisableUIDL {
				p.reply("-ERR unknown command")
				continue
			}
			p.authed(func() {
				value := func(i int) string {
					if cmd == "UIDL" {
						return p.snapshot[i].UIDL
					}
					return strconv.Itoa(len(p.snapshot[i].Data))
				}
				if arg != "" {
					i, ok := p.msg(arg)
					if ok {
						p.reply(fmt.Sprintf("+OK %d %s", i+1, value(i)))
					}
					return
				}
				var lines []string
				for i := range p.snapshot {
					if !p.deleted[i] {
						lines = append(lines, fmt.Sprintf("%d %s", i+1, value(i)))
					}
				}
				p.multi("+OK", lines)
			})
		case "RETR", "TOP":
			if cmd == "TOP" && p.server.opts.POP3DisableTOP {
				p.reply("-ERR unknown command")
				continue
			}
			p.authed(func() {
				num, rest, _ := strings.Cut(arg, " ")
				i, ok := p.msg(num)
				if !ok {
					return
				}
				data := p.snapshot[i].Data
				if cmd == "TOP" {
					n, err := strconv.Atoi(strings.TrimSpace(rest))
					if err != nil || n < 0 {
						p.reply("-ERR bad TOP")
						return
					}
					data = topOf(data, n)
				}
				p.data(fmt.Sprintf("+OK %d octets", len(p.snapshot[i].Data)), data)
			})
		case "DELE":
			p.authed(func() {
				i, ok := p.msg(arg)
				if !ok {
					return
				}
				p.deleted[i] = true
				p.reply("+OK deleted")
			})
		case "RSET":
			p.authed(func() {
				p.deleted = map[int]bool{}
				p.reply("+OK")
			})
		default:
			p.reply("-ERR unknown command")
		}
	}
}

func (p *pop3Session) pass(password string) {
	s := p.server
	acct := s.Account(p.user)
	s.pop3.mu.Lock()
	var d *pop3Drop
	if acct != nil {
		d = s.pop3Drop(p.user)
		d.tries++
	}
	switch {
	case d != nil && d.refusal != "":
		reply := d.refusal
		s.pop3.mu.Unlock()
		p.reply(reply)
		return
	case acct == nil || password != acct.Password():
		s.pop3.mu.Unlock()
		p.reply("-ERR [AUTH] invalid username or password")
		return
	case d.locked:
		s.pop3.mu.Unlock()
		p.reply("-ERR [IN-USE] maildrop already locked")
		return
	}
	d.locked = true
	p.drop = d
	p.snapshot = append([]POP3Message(nil), d.msgs...)
	p.deleted = map[int]bool{}
	s.pop3.mu.Unlock()
	p.reply(fmt.Sprintf("+OK %d messages", len(p.snapshot)))
}

func (p *pop3Session) deletedUIDL(uidl string) bool {
	for i, m := range p.snapshot {
		if p.deleted[i] && m.UIDL == uidl {
			return true
		}
	}
	return false
}

func (p *pop3Session) authed(fn func()) {
	if p.drop == nil {
		p.reply("-ERR sign in first")
		return
	}
	fn()
}

func (p *pop3Session) msg(arg string) (int, bool) {
	n, err := strconv.Atoi(strings.TrimSpace(arg))
	if err != nil || n < 1 || n > len(p.snapshot) || p.deleted[n-1] {
		p.reply("-ERR no such message")
		return 0, false
	}
	return n - 1, true
}

func (p *pop3Session) reply(line string) {
	_, _ = p.bw.WriteString(line + "\r\n")
	_ = p.bw.Flush()
}

func (p *pop3Session) multi(first string, lines []string) {
	_, _ = p.bw.WriteString(first + "\r\n")
	for _, l := range lines {
		_, _ = p.bw.WriteString(l + "\r\n")
	}
	_, _ = p.bw.WriteString(".\r\n")
	_ = p.bw.Flush()
}

// data sends a dot-stuffed multi-line response (RFC 1939 §3).
func (p *pop3Session) data(first string, body []byte) {
	_, _ = p.bw.WriteString(first + "\r\n")
	body = bytes.ReplaceAll(body, []byte("\r\n"), []byte("\n"))
	body = bytes.TrimSuffix(body, []byte("\n"))
	for _, l := range bytes.Split(body, []byte("\n")) {
		if bytes.HasPrefix(l, []byte(".")) {
			_ = p.bw.WriteByte('.')
		}
		_, _ = p.bw.Write(l)
		_, _ = p.bw.WriteString("\r\n")
	}
	_, _ = p.bw.WriteString(".\r\n")
	_ = p.bw.Flush()
}

// topOf returns the header block and the first n body lines.
func topOf(data []byte, n int) []byte {
	norm := bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n"))
	head, body, found := bytes.Cut(norm, []byte("\n\n"))
	if !found {
		return data
	}
	out := append(append([]byte(nil), head...), '\n', '\n')
	lines := bytes.Split(body, []byte("\n"))
	if n < len(lines) {
		lines = lines[:n]
	}
	out = append(out, bytes.Join(lines, []byte("\n"))...)
	return out
}
