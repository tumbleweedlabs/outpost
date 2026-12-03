package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestOutpostFakeMailCLIAndControlAPI(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()

	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"-user", "alice@example.test", "-password", "pass-123"}, pw)
		_ = pw.Close()
	}()

	line, err := bufio.NewReader(pr).ReadBytes('\n')
	if err != nil {
		cancel()
		t.Fatalf("read listening line: %v", err)
	}
	var ev listeningEvent
	if err := json.Unmarshal(line, &ev); err != nil {
		cancel()
		t.Fatalf("unmarshal listening line %q: %v", string(line), err)
	}
	if ev.Msg != "listening" || ev.IMAPAddr == "" || ev.IMAPPort <= 0 || ev.ControlURL == "" {
		cancel()
		t.Fatalf("unexpected listening event: %+v", ev)
	}

	// Verify control API can add another account and deliver a message.
	addResp, err := http.Post(ev.ControlURL+"/accounts", "application/json",
		bytes.NewBufferString(`{"username":"bob@example.test","password":"bob-pass","mailboxes":["Projects"]}`))
	if err != nil {
		cancel()
		t.Fatalf("POST /accounts: %v", err)
	}
	_ = addResp.Body.Close()
	if addResp.StatusCode != http.StatusCreated {
		cancel()
		t.Fatalf("POST /accounts status = %d, want 201", addResp.StatusCode)
	}

	mbResp, err := http.Post(ev.ControlURL+"/mailboxes", "application/json",
		bytes.NewBufferString(`{"username":"bob@example.test","name":"Old Mail","special_use":["\\Archive"]}`))
	if err != nil {
		cancel()
		t.Fatalf("POST /mailboxes: %v", err)
	}
	_ = mbResp.Body.Close()
	if mbResp.StatusCode != http.StatusCreated {
		cancel()
		t.Fatalf("POST /mailboxes status = %d, want 201", mbResp.StatusCode)
	}
	if got := fakeSpecialUse(t, ev.IMAPAddr, "bob@example.test", "bob-pass", "Old Mail"); !slices.Contains(got, imap.MailboxAttrArchive) {
		cancel()
		t.Fatalf("Old Mail attrs = %v, want \\Archive", got)
	}

	msgResp, err := http.Post(ev.ControlURL+"/messages", "application/json",
		bytes.NewBufferString(`{"username":"bob@example.test","mailbox":"INBOX","from":"a@example.test","subject":"Hello","body":"Hi Bob"}`))
	if err != nil {
		cancel()
		t.Fatalf("POST /messages: %v", err)
	}
	_ = msgResp.Body.Close()
	if msgResp.StatusCode != http.StatusCreated {
		cancel()
		t.Fatalf("POST /messages status = %d, want 201", msgResp.StatusCode)
	}

	// Verify IMAP login over loopback works for both seeded and control-added accounts.
	conn, err := net.Dial("tcp", ev.IMAPAddr)
	if err != nil {
		cancel()
		t.Fatalf("dial IMAP: %v", err)
	}
	client := imapclient.New(conn, nil)
	if err := client.Login("bob@example.test", "bob-pass").Wait(); err != nil {
		_ = client.Close()
		cancel()
		t.Fatalf("Login bob: %v", err)
	}
	sel, err := client.Select("INBOX", nil).Wait()
	if err != nil {
		_ = client.Close()
		cancel()
		t.Fatalf("Select INBOX: %v", err)
	}
	if sel.NumMessages != 1 {
		_ = client.Close()
		cancel()
		t.Fatalf("INBOX NumMessages = %d, want 1", sel.NumMessages)
	}
	_ = client.Logout().Wait()
	_ = client.Close()

	// Send over plain SMTP (Local bridge) and read it back from the control API.
	if ev.SMTPAddr == "" || ev.SMTPPort <= 0 {
		cancel()
		t.Fatalf("listening event has no SMTP address: %+v", ev)
	}
	smtpClient, err := smtp.Dial(ev.SMTPAddr)
	if err != nil {
		cancel()
		t.Fatalf("dial SMTP: %v", err)
	}
	err = smtpClient.Auth(sasl.NewPlainClient("", "bob@example.test", "bob-pass"))
	if err == nil {
		err = smtpClient.SendMail("bob@example.test", []string{"carol@example.test"}, strings.NewReader("Subject: Hi\r\n\r\nHello\r\n"))
	}
	_ = smtpClient.Close()
	if err != nil {
		cancel()
		t.Fatalf("SMTP send: %v", err)
	}
	smtpResp, err := http.Get(ev.ControlURL + "/smtp/messages")
	if err != nil {
		cancel()
		t.Fatalf("GET /smtp/messages: %v", err)
	}
	var sent struct {
		Messages []struct {
			Username string   `json:"username"`
			To       []string `json:"to"`
			Data     string   `json:"data"`
		} `json:"messages"`
	}
	err = json.NewDecoder(smtpResp.Body).Decode(&sent)
	_ = smtpResp.Body.Close()
	if err != nil || len(sent.Messages) != 1 || sent.Messages[0].Username != "bob@example.test" ||
		!slices.Equal(sent.Messages[0].To, []string{"carol@example.test"}) || !strings.Contains(sent.Messages[0].Data, "Hello") {
		cancel()
		t.Fatalf("GET /smtp/messages = %+v, %v", sent, err)
	}

	cancel()
	if err := <-done; err != nil {
		t.Fatalf("run returned error on clean shutdown: %v", err)
	}

	if err := run(t.Context(), []string{"-imap-addr", "0.0.0.0:0"}, io.Discard); err == nil {
		t.Fatal("expected non-loopback -imap-addr to be rejected")
	}
}

// fakeSpecialUse lists name over IMAP and returns its attributes.
func fakeSpecialUse(t *testing.T, addr, user, pass, name string) []imap.MailboxAttr {
	t.Helper()
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("dial IMAP: %v", err)
	}
	client := imapclient.New(conn, nil)
	defer func() { _ = client.Close() }()
	if err := client.Login(user, pass).Wait(); err != nil {
		t.Fatalf("login: %v", err)
	}
	rows, err := client.List("", name, &imap.ListOptions{ReturnSpecialUse: true}).Collect()
	if err != nil || len(rows) != 1 {
		t.Fatalf("LIST %q = %v, %v", name, rows, err)
	}
	return rows[0].Attrs
}

func TestOutpostFakeMailControlChangesPassword(t *testing.T) {
	t.Parallel()
	srv, err := fakemail.Start(fakemail.Options{})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	if _, err := srv.AddAccount("alice@example.test", "old-pass"); err != nil {
		t.Fatal(err)
	}
	control := httptest.NewServer(newControlHandler(srv))
	t.Cleanup(control.Close)

	post := func(body string) int {
		t.Helper()
		resp, err := http.Post(control.URL+"/accounts/password", "application/json", bytes.NewBufferString(body))
		if err != nil {
			t.Fatalf("POST /accounts/password: %v", err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	if got := post(`{"username":"alice@example.test","password":"new-pass"}`); got != http.StatusNoContent {
		t.Fatalf("POST /accounts/password status = %d, want 204", got)
	}
	if got := srv.Account("alice@example.test").Password(); got != "new-pass" {
		t.Fatalf("password after change = %q, want new-pass", got)
	}
	if got := post(`{"username":"nobody@example.test","password":"x"}`); got != http.StatusNotFound {
		t.Fatalf("unknown account status = %d, want 404", got)
	}
}

func TestOutpostFakeMailSMTPAllowNoAuth(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"-user", "", "-smtp-allow-no-auth"}, pw)
		_ = pw.Close()
	}()

	line, err := bufio.NewReader(pr).ReadBytes('\n')
	if err != nil {
		cancel()
		t.Fatalf("read listening line: %v", err)
	}
	var ev listeningEvent
	if err := json.Unmarshal(line, &ev); err != nil {
		cancel()
		t.Fatalf("unmarshal listening line %q: %v", string(line), err)
	}

	c, err := smtp.Dial(ev.SMTPAddr)
	if err != nil {
		cancel()
		t.Fatalf("dial SMTP: %v", err)
	}
	err = c.SendMail("outpost@example.test", []string{"admin@example.test"}, strings.NewReader("Subject: NoAuth\r\n\r\nHi\r\n"))
	_ = c.Close()
	if err != nil {
		cancel()
		t.Fatalf("SendMail without auth: %v", err)
	}
	resp, err := http.Get(ev.ControlURL + "/smtp/messages")
	if err != nil {
		cancel()
		t.Fatalf("GET /smtp/messages: %v", err)
	}
	var sent struct {
		Messages []struct {
			Username string   `json:"username"`
			From     string   `json:"from"`
			To       []string `json:"to"`
			Data     string   `json:"data"`
		} `json:"messages"`
	}
	err = json.NewDecoder(resp.Body).Decode(&sent)
	_ = resp.Body.Close()
	if err != nil || len(sent.Messages) != 1 || sent.Messages[0].Username != "" ||
		sent.Messages[0].From != "outpost@example.test" || !slices.Equal(sent.Messages[0].To, []string{"admin@example.test"}) {
		cancel()
		t.Fatalf("GET /smtp/messages = %+v, %v", sent, err)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("run shutdown: %v", err)
	}
}
