// Command outpost-fakemail runs a loopback-only standalone fake mail server
// backed by internal/mail/fakemail. Playwright browser tests start it next to
// the compiled outpost binary and connect through the real Local bridge option.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

type listeningEvent struct {
	Msg        string `json:"msg"`
	IMAPAddr   string `json:"imap_addr"`
	IMAPHost   string `json:"imap_host"`
	IMAPPort   int    `json:"imap_port"`
	SMTPAddr   string `json:"smtp_addr"`
	SMTPHost   string `json:"smtp_host"`
	SMTPPort   int    `json:"smtp_port"`
	POP3Addr   string `json:"pop3_addr"`
	POP3Host   string `json:"pop3_host"`
	POP3Port   int    `json:"pop3_port"`
	ControlURL string `json:"control_url"`
	Seeded     int    `json:"seeded,omitempty"`
}

func main() {
	if err := run(context.Background(), os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintf(os.Stderr, "outpost-fakemail: %v\n", err)
		os.Exit(1)
	}
}

func run(parentCtx context.Context, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("outpost-fakemail", flag.ContinueOnError)
	imapAddr := fs.String("imap-addr", "127.0.0.1:0", "loopback TCP address for plain IMAP (Local bridge)")
	smtpAddr := fs.String("smtp-addr", "127.0.0.1:0", "loopback TCP address for plain SMTP (Local bridge)")
	pop3Addr := fs.String("pop3-addr", "127.0.0.1:0", "loopback TCP address for plain POP3 (Local bridge)")
	controlAddr := fs.String("control-addr", "127.0.0.1:0", "loopback HTTP address for test seeding control API")
	seedUser := fs.String("user", "alice@example.test", "initial seeded IMAP username (empty to skip)")
	seedPass := fs.String("password", "test-app-password", "initial seeded IMAP password")
	bulkSeedCount := fs.Int("bulk-seed", 0, "number of synthetic threaded messages to seed into -user before listening")
	bulkSeedMailbox := fs.String("bulk-seed-mailbox", "", "optional single mailbox for -bulk-seed (empty distributes across standard folders)")
	bulkSeedSeed := fs.Int64("bulk-seed-seed", 1, "deterministic PRNG seed for -bulk-seed")
	bulkSeedSpanDays := fs.Int("bulk-seed-span-days", 365, "timestamp span in days for -bulk-seed")
	bulkSeedNow := fs.String("bulk-seed-now", "", "optional RFC 3339 anchor timestamp for -bulk-seed (defaults to current time)")
	smtpMax := fs.Int64("smtp-max-message-bytes", 0, "SIZE the SMTP server advertises and enforces (0 for 50 MB)")
	smtpAllowNoAuth := fs.Bool("smtp-allow-no-auth", false, "accept SMTP mail without AUTH (unauthenticated relay)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *bulkSeedCount < 0 {
		return errors.New("-bulk-seed must be non-negative")
	}
	if *bulkSeedCount > 0 && strings.TrimSpace(*seedUser) == "" {
		return errors.New("-bulk-seed requires a non-empty -user")
	}
	var parsedBulkNow time.Time
	if strings.TrimSpace(*bulkSeedNow) != "" {
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(*bulkSeedNow))
		if err != nil {
			return fmt.Errorf("-bulk-seed-now: %w", err)
		}
		parsedBulkNow = parsed
	}
	if err := requireLoopbackListenAddr(*imapAddr); err != nil {
		return fmt.Errorf("-imap-addr: %w", err)
	}
	if err := requireLoopbackListenAddr(*smtpAddr); err != nil {
		return fmt.Errorf("-smtp-addr: %w", err)
	}
	if err := requireLoopbackListenAddr(*pop3Addr); err != nil {
		return fmt.Errorf("-pop3-addr: %w", err)
	}
	if err := requireLoopbackListenAddr(*controlAddr); err != nil {
		return fmt.Errorf("-control-addr: %w", err)
	}

	srv, err := fakemail.Start(fakemail.Options{
		EnablePlain: true,
		// The IMAP server reports a dropped connection or a handler panic
		// only here, and the browser tests attach stderr to a failed run.
		Logger:              log.New(os.Stderr, "imap: ", log.LstdFlags|log.Lmicroseconds),
		ListenAddr:          *imapAddr,
		SMTPListenAddr:      *smtpAddr,
		POP3ListenAddr:      *pop3Addr,
		SMTPMaxMessageBytes: *smtpMax,
		SMTPAllowNoAuth:     *smtpAllowNoAuth,
	})
	if err != nil {
		return err
	}
	defer func() { _ = srv.Close() }()

	seeded := 0
	if strings.TrimSpace(*seedUser) != "" {
		acct, err := srv.AddAccount(strings.TrimSpace(*seedUser), *seedPass)
		if err != nil {
			return err
		}
		for _, box := range []struct {
			name string
			attr imap.MailboxAttr
		}{
			{"Sent", imap.MailboxAttrSent},
			{"Drafts", imap.MailboxAttrDrafts},
			{"Archive", imap.MailboxAttrArchive},
			{"Trash", imap.MailboxAttrTrash},
		} {
			if err := acct.CreateMailbox(box.name, box.attr); err != nil {
				return err
			}
		}
		if *bulkSeedCount > 0 {
			res, err := acct.BulkSeed(fakemail.BulkSeedOptions{
				Count:    *bulkSeedCount,
				Mailbox:  strings.TrimSpace(*bulkSeedMailbox),
				Seed:     *bulkSeedSeed,
				SpanDays: *bulkSeedSpanDays,
				Now:      parsedBulkNow,
			})
			if err != nil {
				return fmt.Errorf("bulk seed: %w", err)
			}
			seeded = res.Count
		}
	}

	controlLn, err := net.Listen("tcp", *controlAddr)
	if err != nil {
		return fmt.Errorf("listen control: %w", err)
	}
	defer func() { _ = controlLn.Close() }()

	controlSrv := &http.Server{
		Handler:           newControlHandler(srv),
		ReadHeaderTimeout: 5 * time.Second,
	}
	controlSrv.SetKeepAlivesEnabled(false)
	go func() {
		_ = controlSrv.Serve(controlLn)
	}()

	host, port, err := splitAddr(srv.PlainAddr())
	if err != nil {
		return err
	}
	smtpHost, smtpPort, err := splitAddr(srv.SMTPPlainAddr())
	if err != nil {
		return err
	}

	pop3Host, pop3Port, err := splitAddr(srv.POP3PlainAddr())
	if err != nil {
		return err
	}

	ev := listeningEvent{
		Msg:        "listening",
		IMAPAddr:   srv.PlainAddr(),
		IMAPHost:   host,
		IMAPPort:   port,
		SMTPAddr:   srv.SMTPPlainAddr(),
		SMTPHost:   smtpHost,
		SMTPPort:   smtpPort,
		POP3Addr:   srv.POP3PlainAddr(),
		POP3Host:   pop3Host,
		POP3Port:   pop3Port,
		ControlURL: "http://" + controlLn.Addr().String(),
		Seeded:     seeded,
	}
	if err := json.NewEncoder(stdout).Encode(ev); err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(parentCtx, syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = controlSrv.Shutdown(shutdownCtx)
	return srv.Close()
}

func newControlHandler(srv *fakemail.Server) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("POST /accounts", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Username  string   `json:"username"`
			Password  string   `json:"password"`
			Mailboxes []string `json:"mailboxes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		acct, err := srv.AddAccount(strings.TrimSpace(body.Username), body.Password)
		if err != nil {
			writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
			return
		}
		for _, m := range body.Mailboxes {
			if m == "" || strings.EqualFold(m, "INBOX") {
				continue
			}
			_ = acct.CreateMailbox(m)
		}
		writeJSON(w, http.StatusCreated, map[string]string{"username": acct.Username()})
	})
	// Changes the password an account accepts, as a User changing it at the
	// provider would.
	mux.HandleFunc("POST /accounts/password", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		acct := srv.Account(strings.TrimSpace(body.Username))
		if acct == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "account not found"})
			return
		}
		acct.SetPassword(body.Password)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /mailboxes", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Username   string   `json:"username"`
			Name       string   `json:"name"`
			SpecialUse []string `json:"special_use"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		acct := srv.Account(strings.TrimSpace(body.Username))
		if acct == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "account not found"})
			return
		}
		attrs := make([]imap.MailboxAttr, 0, len(body.SpecialUse))
		for _, a := range body.SpecialUse {
			attrs = append(attrs, imap.MailboxAttr(a))
		}
		if err := acct.CreateMailbox(strings.TrimSpace(body.Name), attrs...); err != nil {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusCreated, map[string]string{"name": body.Name})
	})
	mux.HandleFunc("POST /messages", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Username string            `json:"username"`
			Mailbox  string            `json:"mailbox"`
			From     string            `json:"from"`
			To       []string          `json:"to"`
			Subject  string            `json:"subject"`
			Body     string            `json:"body"`
			Raw      string            `json:"raw"`
			Flags    []string          `json:"flags"`
			Headers  map[string]string `json:"headers"`
			// Date sets the Date header and the IMAP INTERNALDATE (RFC 3339).
			Date string `json:"date"`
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
		flags := make([]imap.Flag, 0, len(body.Flags))
		for _, f := range body.Flags {
			flags = append(flags, imap.Flag(f))
		}
		var (
			uid imap.UID
			err error
		)
		if body.Raw != "" {
			var opts []fakemail.DeliverOption
			if len(flags) > 0 {
				opts = append(opts, fakemail.WithFlags(flags...))
			}
			if !date.IsZero() {
				opts = append(opts, fakemail.WithInternalDate(date))
			}
			uid, err = acct.Deliver(body.Mailbox, []byte(body.Raw), opts...)
		} else {
			uid, err = acct.DeliverMessage(body.Mailbox, fakemail.SeedMessage{
				From:    body.From,
				To:      body.To,
				Subject: body.Subject,
				Body:    body.Body,
				Flags:   flags,
				Headers: body.Headers,
				Date:    date,
			})
		}
		if err != nil {
			status := http.StatusInternalServerError
			var imapErr *imap.Error
			if errors.As(err, &imapErr) {
				status = http.StatusUnprocessableEntity
			}
			writeJSON(w, status, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{"uid": uint32(uid)})
	})
	mux.HandleFunc("GET /messages", func(w http.ResponseWriter, r *http.Request) {
		username := strings.TrimSpace(r.URL.Query().Get("username"))
		mailbox := strings.TrimSpace(r.URL.Query().Get("mailbox"))
		if mailbox == "" {
			mailbox = "INBOX"
		}
		uidStr := strings.TrimSpace(r.URL.Query().Get("uid"))
		uidNum, err := strconv.ParseUint(uidStr, 10, 32)
		if err != nil || uidNum == 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "valid uid query parameter is required"})
			return
		}
		acct := srv.Account(username)
		if acct == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "account not found"})
			return
		}
		flags, err := acct.MessageFlags(mailbox, imap.UID(uidNum))
		if err != nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
			return
		}
		flagStrs := make([]string, 0, len(flags))
		for _, f := range flags {
			flagStrs = append(flagStrs, string(f))
		}
		writeJSON(w, http.StatusOK, map[string]any{"uid": uint32(uidNum), "flags": flagStrs})
	})
	// GET /smtp/messages lists what the fake SMTP server accepted, oldest
	// first, so browser tests can check what a send put on the wire.
	mux.HandleFunc("GET /smtp/messages", func(w http.ResponseWriter, _ *http.Request) {
		type smtpMessage struct {
			Username string   `json:"username"`
			From     string   `json:"from"`
			To       []string `json:"to"`
			Data     string   `json:"data"`
		}
		msgs := srv.SMTPMessages()
		out := make([]smtpMessage, 0, len(msgs))
		for _, m := range msgs {
			out = append(out, smtpMessage{Username: m.Username, From: m.From, To: m.To, Data: string(m.Data)})
		}
		writeJSON(w, http.StatusOK, map[string]any{"messages": out})
	})
	// POST /messages/bulk generates and delivers synthetic threaded messages in
	// memory without per-message HTTP roundtrips.
	mux.HandleFunc("POST /messages/bulk", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Username string `json:"username"`
			Count    int    `json:"count"`
			Mailbox  string `json:"mailbox"`
			Seed     int64  `json:"seed"`
			SpanDays int    `json:"span_days"`
			Now      string `json:"now"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		if body.Count < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "count must be non-negative"})
			return
		}
		var now time.Time
		if body.Now != "" {
			parsed, err := time.Parse(time.RFC3339, body.Now)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "now: " + err.Error()})
				return
			}
			now = parsed
		}
		acct := srv.Account(strings.TrimSpace(body.Username))
		if acct == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "account not found"})
			return
		}
		res, err := acct.BulkSeed(fakemail.BulkSeedOptions{
			Count:    body.Count,
			Mailbox:  strings.TrimSpace(body.Mailbox),
			Seed:     body.Seed,
			SpanDays: body.SpanDays,
			Now:      now,
		})
		if err != nil {
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusCreated, res)
	})
	registerPOP3Control(mux, srv)
	return mux
}

func splitAddr(addr string) (string, int, error) {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return "", 0, err
	}
	port, err := strconv.Atoi(portStr)
	return host, port, err
}

func requireLoopbackListenAddr(addr string) error {
	host, _, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return fmt.Errorf("invalid host:port %q", addr)
	}
	if strings.EqualFold(host, "localhost") {
		return nil
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.Unmap().IsLoopback() {
		return fmt.Errorf("listen address %q must be loopback (127.0.0.1, ::1, or localhost)", addr)
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
