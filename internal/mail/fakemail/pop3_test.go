package fakemail

import (
	"bufio"
	"crypto/tls"
	"net"
	"strings"
	"testing"
)

// pop3TestConn speaks raw POP3 to the fake server.
type pop3TestConn struct {
	t    *testing.T
	conn net.Conn
	r    *bufio.Reader
}

func dialPOP3Test(t *testing.T, addr string) *pop3TestConn {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	c := &pop3TestConn{t: t, conn: conn, r: bufio.NewReader(conn)}
	c.reply("") // greeting
	return c
}

// reply sends cmd (unless empty) and returns the status line.
func (c *pop3TestConn) reply(cmd string) string {
	c.t.Helper()
	if cmd != "" {
		if _, err := c.conn.Write([]byte(cmd + "\r\n")); err != nil {
			c.t.Fatal(err)
		}
	}
	line, err := c.r.ReadString('\n')
	if err != nil {
		c.t.Fatalf("%s: %v", cmd, err)
	}
	return line
}

func (c *pop3TestConn) ok(cmd string) {
	c.t.Helper()
	if line := c.reply(cmd); !strings.HasPrefix(line, "+OK") {
		c.t.Fatalf("%s = %q, want +OK", cmd, line)
	}
}

func (c *pop3TestConn) multi(cmd string) []string {
	c.t.Helper()
	c.ok(cmd)
	var out []string
	for {
		line, err := c.r.ReadString('\n')
		if err != nil {
			c.t.Fatal(err)
		}
		if line == ".\r\n" {
			return out
		}
		out = append(out, strings.TrimRight(line, "\r\n"))
	}
}

func TestPOP3DeleteAppliesOnlyOnQuit(t *testing.T) {
	t.Parallel()
	srv, err := Start(Options{EnablePlain: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	acct, err := srv.AddAccount("alice", "pw")
	if err != nil {
		t.Fatal(err)
	}
	first := acct.DeliverPOP3Message(SeedMessage{Subject: "one", Body: "1"})
	acct.DeliverPOP3Message(SeedMessage{Subject: "two", Body: "2"})

	// A session that marks a message and drops keeps it.
	c := dialPOP3Test(t, srv.POP3PlainAddr())
	c.ok("USER alice")
	c.ok("PASS pw")
	if got := c.multi("UIDL"); len(got) != 2 || got[0] != "1 "+first {
		t.Fatalf("UIDL = %q", got)
	}
	c.ok("DELE 1")
	_ = c.conn.Close()
	if err := srv.WaitPOP3Log(t.Context(), "<dropped>"); err != nil {
		t.Fatal(err)
	}
	if n := len(acct.POP3Messages()); n != 2 {
		t.Fatalf("after a dropped session the maildrop has %d messages, want 2", n)
	}

	// QUIT applies the deletion; the next session sees one message.
	c = dialPOP3Test(t, srv.POP3PlainAddr())
	c.ok("USER alice")
	c.ok("PASS pw")
	if got := c.multi("TOP 1 0"); !strings.Contains(strings.Join(got, "\n"), "Subject: one") {
		t.Fatalf("TOP = %q", got)
	}
	c.ok("DELE 1")
	c.ok("QUIT")
	msgs := acct.POP3Messages()
	if len(msgs) != 1 || msgs[0].UIDL == first {
		t.Fatalf("maildrop after QUIT = %+v", msgs)
	}
	for _, l := range srv.POP3Log() {
		if strings.Contains(l, "pw") && strings.HasPrefix(l, "PASS") {
			t.Fatalf("log shows the password: %q", l)
		}
	}
}

func TestPOP3STLSAndNoUIDL(t *testing.T) {
	t.Parallel()
	srv, err := Start(Options{EnableStartTLS: true, POP3DisableUIDL: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	acct, err := srv.AddAccount("alice", "pw")
	if err != nil {
		t.Fatal(err)
	}
	acct.DeliverPOP3Message(SeedMessage{Subject: "one", Body: "1"})

	c := dialPOP3Test(t, srv.POP3StartTLSAddr())
	if caps := c.multi("CAPA"); !strings.Contains(strings.Join(caps, " "), "STLS") {
		t.Fatalf("CAPA = %q, want STLS", caps)
	}
	if line := c.reply("USER alice"); !strings.HasPrefix(line, "-ERR") {
		t.Fatalf("USER before STLS = %q, want -ERR", line)
	}
	c.ok("STLS")
	tlsConn := tls.Client(c.conn, &tls.Config{RootCAs: srv.RootCAs(), ServerName: "localhost"})
	if err := tlsConn.HandshakeContext(t.Context()); err != nil {
		t.Fatal(err)
	}
	c.conn, c.r = tlsConn, bufio.NewReader(tlsConn)
	c.ok("USER alice")
	c.ok("PASS pw")
	if line := c.reply("UIDL"); !strings.HasPrefix(line, "-ERR") {
		t.Fatalf("UIDL = %q, want -ERR", line)
	}
	if got := c.multi("LIST"); len(got) != 1 {
		t.Fatalf("LIST = %q", got)
	}
	c.ok("QUIT")
}
