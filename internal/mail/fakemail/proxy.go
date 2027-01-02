package fakemail

import (
	"bufio"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/emersion/go-imap/v2"
)

// The in-memory server knows neither CONDSTORE nor QRESYNC (RFC 7162), so
// every client connection goes through a small protocol layer that adds them:
// it strips the extension syntax from commands before the in-memory server
// sees them and adds mod-sequences, HIGHESTMODSEQ and VANISHED to the
// responses. The same layer adds SPECIAL-USE attributes to LIST responses and
// runs STARTTLS, so every listener behaves the same way.

type listenerMode int

const (
	modePlain listenerMode = iota
	modeStartTLS
	modeImplicitTLS
)

var (
	literalSuffix   = regexp.MustCompile(`~?\{(\d+)\+?\}\r\n$`)
	modseqItem      = regexp.MustCompile(`(?i)\bMODSEQ\b`)
	highestModseq   = regexp.MustCompile(`(?i)\bHIGHESTMODSEQ\b`)
	fetchUIDItem    = regexp.MustCompile(`(?i)\bUID (\d+)`)
	uidWord         = regexp.MustCompile(`(?i)\bUID\b`)
	capabilityBlock = regexp.MustCompile(`(?i)(\[CAPABILITY |^\* CAPABILITY )([^\]\r\n]*)`)
	uidPlusCode     = regexp.MustCompile(`(?i)\[(COPYUID|APPENDUID) [^\]]*\] ?`)
	unchangedSince  = regexp.MustCompile(`(?i)^\(UNCHANGEDSINCE (\d+)\) `)
)

type proxy struct {
	server *Server
	mode   listenerMode
	inner  net.Conn

	wmu    sync.Mutex
	client net.Conn
	secure bool

	acct atomic.Pointer[Account]

	// greeted closes once the server greeting has reached the client, so a
	// STARTTLS reply can never overtake it.
	greeted     chan struct{}
	greetedOnce sync.Once

	mu                sync.Mutex
	pending           map[string]*pendingCmd
	selected          string
	selectedCondStore bool
	condstore         bool
	qresync           bool
	fetch             *fetchFilter
	storeBox          string
	status            map[string]boxSnapshot
}

type pendingCmd struct {
	name           string
	selectMailbox  string
	selectModSeq   bool
	selectSnapshot boxSnapshot
	enable         []imap.Cap
	fetch          *fetchFilter
	storeBox       string
	statusModSeq   bool
	// modified is the UID set a conditional STORE left out because those
	// messages changed after its UNCHANGEDSINCE mod-sequence.
	modified string
}

type fetchFilter struct {
	since    uint64
	vanished bool
	set      string // the command's UID set; VANISHED reports only UIDs in it
	box      boxSnapshot
}

func (s *Server) serveProxy(client net.Conn, mode listenerMode) {
	p := &proxy{
		server:  s,
		mode:    mode,
		client:  client,
		secure:  mode == modeImplicitTLS,
		pending: make(map[string]*pendingCmd),
		greeted: make(chan struct{}),
	}
	var serverEnd net.Conn
	inner, err := s.innerLn.dial(func(c net.Conn) {
		serverEnd = c
		s.proxies.Store(c, p)
	})
	if serverEnd != nil {
		defer s.proxies.Delete(serverEnd)
	}
	if err != nil {
		return
	}
	p.inner = inner

	done := make(chan struct{})
	go func() {
		defer close(done)
		defer p.greetedOnce.Do(func() { close(p.greeted) })
		p.serverLoop()
		_ = p.closeClient()
	}()
	p.clientLoop()
	_ = inner.Close()
	<-done
}

func (p *proxy) closeClient() error {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	return p.client.Close()
}

func (p *proxy) writeClient(b []byte) error {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	_, err := p.client.Write(b)
	return err
}

func (p *proxy) caps() (condstore, qresync bool) {
	return p.server.opts.condStore(), p.server.opts.qresync()
}

// clientLoop forwards client commands to the in-memory server.
func (p *proxy) clientLoop() {
	<-p.greeted
	r := bufio.NewReader(p.client)
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		if m := literalSuffix.FindStringSubmatch(line); m != nil {
			if p.rejectsCharset(line) {
				if !p.refuseCharsetSearch(r, line) {
					return
				}
				continue
			}
			// Commands with literals (APPEND, odd LOGIN names) go through untouched.
			if !p.forwardLiterals(r, line) {
				return
			}
			continue
		}
		out, reply, upgrade := p.rewriteCommand(strings.TrimRight(line, "\r\n"))
		if reply != "" {
			if p.writeClient([]byte(reply)) != nil {
				return
			}
		}
		if upgrade {
			p.wmu.Lock()
			tlsConn := tls.Server(p.client, p.server.tlsCfg.Clone())
			err := tlsConn.Handshake()
			p.client = tlsConn
			p.secure = err == nil
			p.wmu.Unlock()
			if err != nil {
				return
			}
			r = bufio.NewReader(tlsConn)
			continue
		}
		if out == "" {
			continue
		}
		if _, err := io.WriteString(p.inner, out+"\r\n"); err != nil {
			return
		}
	}
}

// rejectsCharset reports a SEARCH naming a CHARSET on a server set up to
// search US-ASCII only.
func (p *proxy) rejectsCharset(line string) bool {
	if !p.server.opts.DisableUTF8Search {
		return false
	}
	_, name, _, args := splitCommand(strings.TrimRight(line, "\r\n"))
	if name != "SEARCH" {
		return false
	}
	rest := strings.TrimSpace(args)
	if strings.HasPrefix(strings.ToUpper(rest), "RETURN ") {
		if closeIdx := strings.Index(rest, ")"); closeIdx >= 0 {
			rest = strings.TrimSpace(rest[closeIdx+1:])
		}
	}
	fields := strings.Fields(strings.ToUpper(rest))
	return len(fields) >= 2 && fields[0] == "CHARSET" && fields[1] != "US-ASCII"
}

// refuseCharsetSearch reads the rest of the command, literals included,
// and answers it with NO [BADCHARSET] as a US-ASCII-only server does.
func (p *proxy) refuseCharsetSearch(r *bufio.Reader, line string) bool {
	tag, _, _, _ := splitCommand(strings.TrimRight(line, "\r\n"))
	for {
		m := literalSuffix.FindStringSubmatch(line)
		if m == nil {
			break
		}
		if !strings.Contains(m[0], "+}") {
			if p.writeClient([]byte("+ Ready for literal data\r\n")) != nil {
				return false
			}
		}
		n, _ := strconv.ParseInt(m[1], 10, 64)
		if _, err := io.CopyN(io.Discard, r, n); err != nil {
			return false
		}
		var err error
		if line, err = r.ReadString('\n'); err != nil {
			return false
		}
	}
	return p.writeClient([]byte(tag+" NO [BADCHARSET (US-ASCII)] Only US-ASCII searches are supported\r\n")) == nil
}

func (p *proxy) forwardLiterals(r *bufio.Reader, line string) bool {
	for {
		if _, err := io.WriteString(p.inner, line); err != nil {
			return false
		}
		m := literalSuffix.FindStringSubmatch(line)
		if m == nil {
			return true
		}
		n, _ := strconv.ParseInt(m[1], 10, 64)
		if _, err := io.CopyN(p.inner, r, n); err != nil {
			return false
		}
		var err error
		if line, err = r.ReadString('\n'); err != nil {
			return false
		}
	}
}

// rewriteCommand returns the command to forward (empty to forward nothing),
// a reply to send the client directly, and whether to start TLS.
func (p *proxy) rewriteCommand(line string) (out, reply string, upgrade bool) {
	tag, name, uid, args := splitCommand(line)
	if tag == "" {
		return line, "", false // IDLE's DONE, SASL responses
	}
	if fn := p.server.getBeforeCommand(); fn != nil {
		p.mu.Lock()
		selected := p.selected
		p.mu.Unlock()
		fn(name, selected, args)
	}
	condstore, qresync := p.caps()
	if p.mode == modeStartTLS && !p.isSecure() {
		switch name {
		case "STARTTLS":
			return "", tag + " OK Begin TLS negotiation now\r\n", true
		case "LOGIN", "AUTHENTICATE":
			return "", tag + " NO [PRIVACYREQUIRED] TLS is required\r\n", false
		}
	}

	if name == "SEARCH" && p.rejectsCharset(line) {
		return "", tag + " NO [BADCHARSET (US-ASCII)] Only US-ASCII searches are supported\r\n", false
	}
	cmd := &pendingCmd{name: name}
	opts := p.server.opts
	switch name {
	case "MOVE":
		if opts.DisableMove {
			return "", tag + " BAD Unknown command\r\n", false
		}
	case "STORE":
		set, rest, _ := strings.Cut(args, " ")
		m := unchangedSince.FindStringSubmatch(rest)
		p.mu.Lock()
		selected := p.selected
		condStoreActive := p.condstore || p.selectedCondStore
		p.mu.Unlock()
		if m != nil {
			if !condstore {
				return "", tag + " BAD Unknown modifier\r\n", false
			}
			since, _ := strconv.ParseUint(m[1], 10, 64)
			rest = rest[len(m[0]):]
			prefix := tag + " "
			if uid {
				prefix += "UID "
			}
			line = prefix + "STORE " + set + " " + rest
			if uid {
				box := p.snapshot(selected)
				inSet := uidSetMatcher(set, box)
				var keep, modified imap.UIDSet
				for uid, modseq := range box.modseq {
					if !inSet(uid) {
						continue
					}
					if modseq > since {
						modified.AddNum(uid)
					} else {
						keep.AddNum(uid)
					}
				}
				if len(modified) > 0 {
					if len(keep) == 0 {
						return "", fmt.Sprintf("%s OK [MODIFIED %s] Conditional STORE failed\r\n", tag, modified.String()), false
					}
					cmd.modified = modified.String()
					line = prefix + "STORE " + keep.String() + " " + rest
				}
			}
		}
		if condstore && selected != "" && (condStoreActive || m != nil) {
			cmd.storeBox = selected
		}
	case "ENABLE":
		for _, c := range strings.Fields(args) {
			switch strings.ToUpper(c) {
			case "CONDSTORE":
				if condstore {
					cmd.enable = append(cmd.enable, imap.CapCondStore)
				}
			case "QRESYNC":
				if qresync {
					cmd.enable = append(cmd.enable, imap.CapQResync, imap.CapCondStore)
				}
			}
		}
	case "SELECT", "EXAMINE":
		mailbox, rest, ok := parseAString(args)
		if !ok {
			break
		}
		upper := strings.ToUpper(rest)
		p.mu.Lock()
		wantModSeq := p.condstore || p.qresync
		p.mu.Unlock()
		if strings.Contains(upper, "CONDSTORE") || strings.Contains(upper, "QRESYNC") {
			wantModSeq = true
			line = tag + " " + name + " " + quote(mailbox)
		}
		cmd.selectMailbox = mailbox
		if wantModSeq && condstore {
			cmd.selectModSeq = true
			cmd.selectSnapshot = p.snapshot(mailbox)
		}
	case "STATUS", "LIST":
		if highestModseq.MatchString(args) {
			line = cleanItems(highestModseq.ReplaceAllString(line, ""))
			if condstore {
				cmd.statusModSeq = true
				var names []string
				if name == "STATUS" {
					if mailbox, _, ok := parseAString(args); ok {
						names = []string{mailbox}
					}
				}
				snaps := p.snapshots(names...)
				p.mu.Lock()
				p.status = snaps
				p.mu.Unlock()
			}
		}
	case "FETCH":
		set, items, modifiers := splitFetchArgs(args)
		upperMods := strings.ToUpper(modifiers)
		wantsModSeq := modseqItem.MatchString(items)
		if !condstore || (!wantsModSeq && !strings.Contains(upperMods, "CHANGEDSINCE")) {
			break
		}
		filter := &fetchFilter{set: set}
		if i := strings.Index(upperMods, "CHANGEDSINCE"); i >= 0 {
			fields := strings.Fields(strings.Trim(modifiers[i+len("CHANGEDSINCE"):], "() "))
			if len(fields) > 0 {
				filter.since, _ = strconv.ParseUint(fields[0], 10, 64)
			}
			p.mu.Lock()
			filter.vanished = uid && qresync && p.qresync && strings.Contains(upperMods, "VANISHED")
			p.mu.Unlock()
		}
		items = withUIDItem(cleanItems(modseqItem.ReplaceAllString(items, "")))
		p.mu.Lock()
		selected := p.selected
		p.mu.Unlock()
		filter.box = p.snapshot(selected)
		cmd.fetch = filter
		prefix := tag + " "
		if uid {
			prefix += "UID "
		}
		line = prefix + "FETCH " + set + " " + items
	}
	p.mu.Lock()
	p.pending[tag] = cmd
	if cmd.fetch != nil {
		p.fetch = cmd.fetch
	}
	if cmd.storeBox != "" {
		p.storeBox = cmd.storeBox
	}
	p.mu.Unlock()
	return line, "", false
}

func (p *proxy) isSecure() bool {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	return p.secure
}

func (p *proxy) snapshot(mailbox string) boxSnapshot {
	return p.snapshots(mailbox)[mailbox]
}

func (p *proxy) snapshots(names ...string) map[string]boxSnapshot {
	acct := p.acct.Load()
	if acct == nil {
		return nil
	}
	if len(names) == 0 {
		names = nil
	}
	snaps, err := acct.observe(names...)
	if err != nil {
		return nil
	}
	return snaps
}

// serverLoop forwards in-memory server responses to the client.
func (p *proxy) serverLoop() {
	r := bufio.NewReader(p.inner)
	for {
		first, raw, err := readRecord(r)
		if err != nil {
			return
		}
		for _, out := range p.rewriteResponse(first, raw) {
			if err := p.writeClient(out); err != nil {
				return
			}
		}
		p.greetedOnce.Do(func() { close(p.greeted) })
	}
}

func readRecord(r *bufio.Reader) (string, []byte, error) {
	var (
		first string
		raw   []byte
	)
	for {
		line, err := r.ReadBytes('\n')
		if err != nil {
			return "", nil, err
		}
		if first == "" {
			first = string(line)
		}
		raw = append(raw, line...)
		m := literalSuffix.FindSubmatch(line)
		if m == nil {
			return first, raw, nil
		}
		n, _ := strconv.Atoi(string(m[1]))
		buf := make([]byte, n)
		if _, err := io.ReadFull(r, buf); err != nil {
			return "", nil, err
		}
		raw = append(raw, buf...)
	}
}

func (p *proxy) rewriteResponse(first string, raw []byte) [][]byte {
	condstore, qresync := p.caps()
	line := strings.TrimRight(first, "\r\n")
	upper := strings.ToUpper(line)

	if capabilityBlock.MatchString(line) && len(raw) == len(first) {
		line = capabilityBlock.ReplaceAllStringFunc(line, func(block string) string {
			m := capabilityBlock.FindStringSubmatch(block)
			return m[1] + p.rewriteCaps(m[2], condstore, qresync)
		})
		return [][]byte{[]byte(line + "\r\n")}
	}

	if strings.HasPrefix(upper, "* LIST ") && len(raw) == len(first) {
		return [][]byte{[]byte(p.rewriteList(line) + "\r\n")}
	}

	if strings.HasPrefix(upper, "* ENABLED") {
		p.mu.Lock()
		var add []imap.Cap
		for _, cmd := range p.pending {
			if cmd.name == "ENABLE" {
				add = append(add, cmd.enable...)
			}
		}
		for _, c := range add {
			if c == imap.CapCondStore {
				p.condstore = true
			}
			if c == imap.CapQResync {
				p.qresync = true
			}
			if !strings.Contains(strings.ToUpper(line), " "+string(c)) {
				line += " " + string(c)
			}
		}
		p.mu.Unlock()
		return [][]byte{[]byte(line + "\r\n")}
	}

	if strings.HasPrefix(upper, "* STATUS ") && len(raw) == len(first) {
		p.mu.Lock()
		snaps := p.status
		p.mu.Unlock()
		if snaps != nil {
			if mailbox, _, ok := parseAString(line[len("* STATUS "):]); ok {
				if snap, ok := snaps[mailbox]; ok && strings.HasSuffix(line, ")") {
					line = strings.TrimSuffix(line, ")") + fmt.Sprintf(" HIGHESTMODSEQ %d)", max(snap.highest, 1))
					line = strings.Replace(line, "( HIGHESTMODSEQ", "(HIGHESTMODSEQ", 1)
				}
			}
		}
		return [][]byte{[]byte(line + "\r\n")}
	}

	if strings.HasPrefix(upper, "* ") && strings.Contains(upper, " FETCH (") {
		p.mu.Lock()
		filter := p.fetch
		storeBox := p.storeBox
		p.mu.Unlock()
		if filter == nil && storeBox == "" {
			return [][]byte{raw}
		}
		m := fetchUIDItem.FindStringSubmatch(first)
		if m == nil {
			return [][]byte{raw}
		}
		uid, _ := strconv.ParseUint(m[1], 10, 32)
		var modseq uint64
		if filter != nil {
			modseq = filter.box.modseq[imap.UID(uid)]
			if modseq == 0 {
				modseq = max(filter.box.highest, 1)
			}
			if filter.since > 0 && modseq <= filter.since {
				return nil
			}
		} else {
			box := p.snapshot(storeBox)
			modseq = box.modseq[imap.UID(uid)]
			if modseq == 0 {
				modseq = max(box.highest, 1)
			}
		}
		trimmed := strings.TrimSuffix(string(raw), "\r\n")
		if !strings.HasSuffix(trimmed, ")") {
			return [][]byte{raw}
		}
		return [][]byte{[]byte(strings.TrimSuffix(trimmed, ")") + fmt.Sprintf(" MODSEQ (%d))\r\n", modseq))}
	}

	if p.server.opts.DisableUIDPlus && len(raw) == len(first) && uidPlusCode.MatchString(line) {
		line = uidPlusCode.ReplaceAllString(line, "")
		raw = []byte(line + "\r\n")
	}

	tag, rest, _ := strings.Cut(line, " ")
	if tag == "*" || tag == "+" || tag == "" {
		return [][]byte{raw}
	}
	p.mu.Lock()
	cmd := p.pending[tag]
	delete(p.pending, tag)
	if cmd != nil && cmd.fetch != nil && p.fetch == cmd.fetch {
		p.fetch = nil
	}
	if cmd != nil && cmd.storeBox != "" && p.storeBox == cmd.storeBox {
		p.storeBox = ""
	}
	if cmd != nil && cmd.statusModSeq {
		p.status = nil
	}
	ok := strings.HasPrefix(strings.ToUpper(rest), "OK")
	if cmd != nil && cmd.selectMailbox != "" {
		if ok {
			p.selected = cmd.selectMailbox
			p.selectedCondStore = cmd.selectModSeq
		} else {
			p.selected = ""
			p.selectedCondStore = false
		}
	}
	p.mu.Unlock()
	if cmd == nil || !ok {
		return [][]byte{raw}
	}
	if cmd.modified != "" {
		raw = []byte(tag + " OK [MODIFIED " + cmd.modified + "] " + strings.TrimSpace(rest[2:]) + "\r\n")
	}
	var out [][]byte
	if cmd.selectModSeq {
		out = append(out, fmt.Appendf(nil, "* OK [HIGHESTMODSEQ %d] Highest\r\n", max(cmd.selectSnapshot.highest, 1)))
	}
	if cmd.fetch != nil && cmd.fetch.vanished {
		var set imap.UIDSet
		uids := make([]imap.UID, 0, len(cmd.fetch.box.vanished))
		inSet := uidSetMatcher(cmd.fetch.set, cmd.fetch.box)
		for uid, modseq := range cmd.fetch.box.vanished {
			if modseq > cmd.fetch.since && inSet(uid) {
				uids = append(uids, uid)
			}
		}
		slices.Sort(uids)
		for _, uid := range uids {
			set.AddNum(uid)
		}
		if len(uids) > 0 {
			out = append(out, fmt.Appendf(nil, "* VANISHED (EARLIER) %s\r\n", set.String()))
		}
	}
	return append(out, raw)
}

func (p *proxy) rewriteCaps(list string, condstore, qresync bool) string {
	caps := strings.Fields(list)
	has := func(c string) bool {
		return slices.ContainsFunc(caps, func(x string) bool { return strings.EqualFold(x, c) })
	}
	if p.mode == modeStartTLS && !p.isSecure() {
		caps = slices.DeleteFunc(caps, func(c string) bool { return strings.HasPrefix(strings.ToUpper(c), "AUTH=") })
		if !has("STARTTLS") {
			caps = append(caps, "STARTTLS")
		}
		if !has("LOGINDISABLED") {
			caps = append(caps, "LOGINDISABLED")
		}
	}
	opts := p.server.opts
	if opts.DisableMove || opts.DisableUTF8Search {
		// IMAP4rev2 includes MOVE and searches UTF-8 without being asked.
		caps = slices.DeleteFunc(caps, func(c string) bool {
			return strings.EqualFold(c, "IMAP4rev2") ||
				(opts.DisableMove && strings.EqualFold(c, "MOVE")) ||
				(opts.DisableUTF8Search && strings.EqualFold(c, "UTF8=ACCEPT"))
		})
	}
	if opts.DisableListStatus {
		// IMAP4rev2 includes LIST-STATUS, so a server without it is IMAP4rev1.
		caps = slices.DeleteFunc(caps, func(c string) bool {
			return strings.EqualFold(c, "LIST-STATUS") || strings.EqualFold(c, "IMAP4rev2")
		})
	}
	if opts.DisableIdle {
		// IMAP4rev2 includes IDLE, so a server without it is IMAP4rev1.
		caps = slices.DeleteFunc(caps, func(c string) bool {
			return strings.EqualFold(c, "IDLE") || strings.EqualFold(c, "IMAP4rev2")
		})
	}
	if opts.DisableUIDPlus {
		// IMAP4rev2 includes UIDPLUS, so a server without it is IMAP4rev1.
		caps = slices.DeleteFunc(caps, func(c string) bool {
			return strings.EqualFold(c, "UIDPLUS") || strings.EqualFold(c, "IMAP4rev2")
		})
	}
	if !opts.specialUse() {
		caps = slices.DeleteFunc(caps, func(c string) bool {
			return strings.EqualFold(c, "SPECIAL-USE") || strings.EqualFold(c, "CREATE-SPECIAL-USE")
		})
	}
	if condstore && !has("CONDSTORE") {
		caps = append(caps, "CONDSTORE")
	}
	if qresync && !has("QRESYNC") {
		caps = append(caps, "QRESYNC")
	}
	return strings.Join(caps, " ")
}

// rewriteList adds the SPECIAL-USE attributes recorded for the mailbox and
// applies any configured personal namespace hierarchy delimiter.
func (p *proxy) rewriteList(line string) string {
	acct := p.acct.Load()
	if acct == nil {
		return line
	}
	open := strings.Index(line, "(")
	closeIdx := strings.Index(line, ")")
	if open < 0 || closeIdx < open {
		return line
	}
	if ns := p.server.opts.PersonalNamespace; ns != nil && ns.Delim != 0 {
		afterClose := line[closeIdx+1:]
		if strings.HasPrefix(afterClose, ` "/" `) {
			line = line[:closeIdx+1] + ` "` + string(ns.Delim) + `" ` + afterClose[len(` "/" `):]
		}
	}
	if !p.server.opts.specialUse() {
		return line
	}
	rest := strings.TrimSpace(line[closeIdx+1:])
	// Skip the delimiter: a quoted character or NIL.
	if strings.HasPrefix(rest, `"`) {
		end := 1
		if strings.HasPrefix(rest, `"\`) {
			end = 2
		}
		if i := strings.Index(rest[end+1:], `"`); i >= 0 {
			rest = strings.TrimSpace(rest[end+1+i+1:])
		}
	} else {
		_, rest, _ = strings.Cut(rest, " ")
	}
	mailbox, tail, ok := parseAString(rest)
	if !ok {
		return line
	}
	_ = tail
	attrs := acct.SpecialUse(mailbox)
	if len(attrs) == 0 {
		return line
	}
	existing := strings.Fields(line[open+1 : closeIdx])
	for _, a := range attrs {
		if !slices.ContainsFunc(existing, func(x string) bool { return strings.EqualFold(x, string(a)) }) {
			existing = append(existing, string(a))
		}
	}
	return line[:open+1] + strings.Join(existing, " ") + line[closeIdx:]
}

// splitCommand splits "tag [UID] NAME args".
func splitCommand(line string) (tag, name string, uid bool, args string) {
	tag, rest, ok := strings.Cut(line, " ")
	if !ok || tag == "" {
		return "", "", false, ""
	}
	name, args, _ = strings.Cut(rest, " ")
	name = strings.ToUpper(name)
	if name == "UID" {
		uid = true
		name, args, _ = strings.Cut(args, " ")
		name = strings.ToUpper(name)
	}
	return tag, name, uid, args
}

// splitFetchArgs splits "set items [modifiers]".
func splitFetchArgs(args string) (set, items, modifiers string) {
	set, rest, _ := strings.Cut(args, " ")
	rest = strings.TrimSpace(rest)
	if !strings.HasPrefix(rest, "(") {
		items, modifiers, _ = strings.Cut(rest, " ")
		return set, items, strings.TrimSpace(modifiers)
	}
	depth := 0
	for i, r := range rest {
		switch r {
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return set, rest[:i+1], strings.TrimSpace(rest[i+1:])
			}
		}
	}
	return set, rest, ""
}

// withUIDItem makes sure a FETCH item list asks for UID, which the protocol
// layer needs to find each message's mod-sequence.
func withUIDItem(items string) string {
	inner := strings.TrimSuffix(strings.TrimPrefix(items, "("), ")")
	if uidWord.MatchString(inner) {
		return "(" + inner + ")"
	}
	return "(" + strings.TrimSpace("UID "+inner) + ")"
}

// cleanItems tidies the spaces left after removing an item from a list.
func cleanItems(s string) string {
	for strings.Contains(s, "  ") {
		s = strings.ReplaceAll(s, "  ", " ")
	}
	s = strings.ReplaceAll(s, "( ", "(")
	s = strings.ReplaceAll(s, " )", ")")
	return strings.TrimSpace(s)
}

// parseAString reads an IMAP astring (quoted string or atom) from the start of s.
func parseAString(s string) (value, rest string, ok bool) {
	s = strings.TrimLeft(s, " ")
	if s == "" {
		return "", "", false
	}
	if s[0] == '"' {
		var b strings.Builder
		for i := 1; i < len(s); i++ {
			switch s[i] {
			case '\\':
				if i+1 < len(s) {
					i++
					b.WriteByte(s[i])
				}
			case '"':
				return b.String(), strings.TrimLeft(s[i+1:], " "), true
			default:
				b.WriteByte(s[i])
			}
		}
		return "", "", false
	}
	end := strings.IndexAny(s, " ()")
	if end < 0 {
		return s, "", true
	}
	if end == 0 {
		return "", "", false
	}
	return s[:end], strings.TrimLeft(s[end:], " "), true
}

func quote(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

// uidSetMatcher reports whether a UID is in a command's UID set, the way a
// real server reads it: "*" is the highest UID the mailbox still has, so an
// expunged newest message is outside "1:*" (RFC 3501 §6.4.8).
func uidSetMatcher(set string, box boxSnapshot) func(imap.UID) bool {
	var highest uint64
	for uid := range box.modseq {
		highest = max(highest, uint64(uid))
	}
	num := func(s string) uint64 {
		if s == "*" {
			return highest
		}
		n, _ := strconv.ParseUint(s, 10, 32)
		return n
	}
	type span struct{ lo, hi uint64 }
	var spans []span
	for _, part := range strings.Split(set, ",") {
		lo, hi, isRange := strings.Cut(part, ":")
		a := num(lo)
		b := a
		if isRange {
			b = num(hi)
		}
		spans = append(spans, span{min(a, b), max(a, b)})
	}
	return func(uid imap.UID) bool {
		for _, sp := range spans {
			if uint64(uid) >= sp.lo && uint64(uid) <= sp.hi {
				return true
			}
		}
		return false
	}
}
