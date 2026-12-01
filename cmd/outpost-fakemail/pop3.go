package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/mail"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

// registerPOP3Control adds the control endpoints for an account's POP3
// maildrop, which is separate from its IMAP mailboxes.
func registerPOP3Control(mux *http.ServeMux, srv *fakemail.Server) {
	// POST /pop3/messages delivers one message to the maildrop.
	mux.HandleFunc("POST /pop3/messages", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Username string            `json:"username"`
			From     string            `json:"from"`
			To       []string          `json:"to"`
			Subject  string            `json:"subject"`
			Body     string            `json:"body"`
			Raw      string            `json:"raw"`
			Headers  map[string]string `json:"headers"`
			Date     string            `json:"date"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		var date time.Time
		if body.Date != "" {
			parsed, err := time.Parse(time.RFC3339, body.Date)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "date: " + err.Error()})
				return
			}
			date = parsed
		}
		acct := srv.Account(strings.TrimSpace(body.Username))
		if acct == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "account not found"})
			return
		}
		var uidl string
		if body.Raw != "" {
			uidl = acct.DeliverPOP3([]byte(body.Raw))
		} else {
			uidl = acct.DeliverPOP3Message(fakemail.SeedMessage{
				From: body.From, To: body.To, Subject: body.Subject, Body: body.Body, Headers: body.Headers, Date: date,
			})
		}
		writeJSON(w, http.StatusCreated, map[string]string{"uidl": uidl})
	})
	// GET /pop3/messages lists what is still on the server, oldest first, so
	// browser tests can check what retention deleted.
	mux.HandleFunc("GET /pop3/messages", func(w http.ResponseWriter, r *http.Request) {
		acct := srv.Account(strings.TrimSpace(r.URL.Query().Get("username")))
		if acct == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "account not found"})
			return
		}
		type pop3Message struct {
			UIDL    string `json:"uidl"`
			Subject string `json:"subject"`
		}
		msgs := acct.POP3Messages()
		out := make([]pop3Message, 0, len(msgs))
		for _, m := range msgs {
			var subject string
			if parsed, err := mail.ReadMessage(bytes.NewReader(m.Data)); err == nil {
				subject = parsed.Header.Get("Subject")
			}
			out = append(out, pop3Message{UIDL: m.UIDL, Subject: subject})
		}
		writeJSON(w, http.StatusOK, map[string]any{"messages": out})
	})
	// GET /pop3/log lists the commands the POP3 server received, with
	// passwords masked.
	mux.HandleFunc("GET /pop3/log", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"commands": srv.POP3Log()})
	})
}
