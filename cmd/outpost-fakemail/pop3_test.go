package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
)

func TestOutpostFakeMailPOP3(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(t.Context())
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, []string{"-user", "alice@example.test", "-password", "pass-123"}, pw)
		_ = pw.Close()
	}()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("run: %v", err)
		}
	})
	line, err := bufio.NewReader(pr).ReadBytes('\n')
	if err != nil {
		t.Fatalf("read listening line: %v", err)
	}
	var ev listeningEvent
	if err := json.Unmarshal(line, &ev); err != nil {
		t.Fatal(err)
	}
	if ev.POP3Addr == "" || ev.POP3Port <= 0 {
		t.Fatalf("listening event has no POP3 address: %+v", ev)
	}

	resp, err := http.Post(ev.ControlURL+"/pop3/messages", "application/json",
		bytes.NewBufferString(`{"username":"alice@example.test","from":"bob@example.test","to":["alice@example.test"],"subject":"Over POP3","body":"hi"}`))
	if err != nil {
		t.Fatal(err)
	}
	var delivered struct{ UIDL string }
	_ = json.NewDecoder(resp.Body).Decode(&delivered)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusCreated || delivered.UIDL == "" {
		t.Fatalf("POST /pop3/messages = %d, uidl %q", resp.StatusCode, delivered.UIDL)
	}

	conn, err := net.Dial("tcp", ev.POP3Addr)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	r := bufio.NewReader(conn)
	expectOK := func(cmd string) string {
		t.Helper()
		if cmd != "" {
			if _, err := conn.Write([]byte(cmd + "\r\n")); err != nil {
				t.Fatal(err)
			}
		}
		reply, err := r.ReadString('\n')
		if err != nil || !strings.HasPrefix(reply, "+OK") {
			t.Fatalf("%s: %q, %v", cmd, reply, err)
		}
		return reply
	}
	readMulti := func() string {
		t.Helper()
		var b strings.Builder
		for {
			l, err := r.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			if l == ".\r\n" {
				return b.String()
			}
			b.WriteString(l)
		}
	}
	expectOK("")
	expectOK("USER alice@example.test")
	expectOK("PASS pass-123")
	expectOK("UIDL")
	if got := readMulti(); !strings.Contains(got, delivered.UIDL) {
		t.Fatalf("UIDL listing %q lacks %q", got, delivered.UIDL)
	}
	expectOK("RETR 1")
	if got := readMulti(); !strings.Contains(got, "Subject: Over POP3") {
		t.Fatalf("RETR = %q", got)
	}
	expectOK("DELE 1")
	expectOK("QUIT")

	listResp, err := http.Get(ev.ControlURL + "/pop3/messages?username=alice@example.test")
	if err != nil {
		t.Fatal(err)
	}
	var listed struct {
		Messages []struct{ UIDL, Subject string }
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listed)
	_ = listResp.Body.Close()
	if len(listed.Messages) != 0 {
		t.Fatalf("maildrop after DELE and QUIT = %+v, want empty", listed.Messages)
	}
	logResp, err := http.Get(ev.ControlURL + "/pop3/log")
	if err != nil {
		t.Fatal(err)
	}
	var log struct{ Commands []string }
	_ = json.NewDecoder(logResp.Body).Decode(&log)
	_ = logResp.Body.Close()
	for _, c := range log.Commands {
		if strings.Contains(c, "pass-123") {
			t.Fatalf("POP3 log shows the password: %q", c)
		}
	}
}
