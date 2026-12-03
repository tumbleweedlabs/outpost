package seed

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func startMailSeed(ctx context.Context, inst *app.Instance, workspaceID, userID string, opts Options) (accountID string, cleanup func(), err error) {
	imapAddr := strings.TrimSpace(opts.IMAPAddr)
	smtpAddr := strings.TrimSpace(opts.SMTPAddr)
	mailUser := strings.TrimSpace(opts.MailUser)
	mailPass := opts.MailPassword

	if imapAddr == "" {
		srv, err := fakemail.Start(fakemail.Options{
			EnablePlain: true,
			DisablePOP3: true,
		})
		if err != nil {
			return "", nil, fmt.Errorf("start ephemeral fakemail: %w", err)
		}
		cleanup = func() { _ = srv.Close() }

		acct, err := srv.AddAccount(mailUser, mailPass)
		if err != nil {
			cleanup()
			return "", nil, fmt.Errorf("add ephemeral fakemail account: %w", err)
		}
		tBulk := time.Now()
		res, err := acct.BulkSeed(fakemail.BulkSeedOptions{
			Count:    opts.Emails,
			Seed:     opts.Seed,
			Now:      opts.Now,
			SpanDays: opts.MailSpanDays,
		})
		if err != nil {
			cleanup()
			return "", nil, fmt.Errorf("bulk seed ephemeral fakemail: %w", err)
		}
		progressf(opts.Progress, "bulk-seeded %d messages (%d threads) into ephemeral fakemail (%dms)\n",
			res.Count, res.Threads, time.Since(tBulk).Milliseconds())
		imapAddr = srv.PlainAddr()
		smtpAddr = srv.SMTPPlainAddr()
	} else if controlURL := strings.TrimRight(strings.TrimSpace(opts.MailControlURL), "/"); controlURL != "" {
		if err := bulkSeedExternalFakeMail(ctx, controlURL, mailUser, opts); err != nil {
			return "", nil, err
		}
	}

	imapHost, imapPort, err := splitHostPortInt(imapAddr)
	if err != nil {
		if cleanup != nil {
			cleanup()
		}
		return "", nil, fmt.Errorf("parse imap addr %q: %w", imapAddr, err)
	}

	params := mail.CreateAccountParams{
		Name:         "Reference Mail",
		Email:        mailUser,
		Provider:     mail.ProviderGeneric,
		IMAPHost:     imapHost,
		IMAPPort:     imapPort,
		IMAPSecurity: mail.SecurityLocalBridge,
		IMAPUsername: mailUser,
		IMAPPassword: mailPass,
	}
	if smtpAddr != "" {
		smtpHost, smtpPort, err := splitHostPortInt(smtpAddr)
		if err != nil {
			if cleanup != nil {
				cleanup()
			}
			return "", nil, fmt.Errorf("parse smtp addr %q: %w", smtpAddr, err)
		}
		params.SMTPHost = smtpHost
		params.SMTPPort = smtpPort
		params.SMTPSecurity = mail.SecurityLocalBridge
		params.SMTPUsername = mailUser
		params.SMTPPassword = mailPass
	}

	acct, err := inst.Mail().CreateAccount(ctx, workspaceID, userID, params)
	if err != nil {
		if cleanup != nil {
			cleanup()
		}
		return "", nil, fmt.Errorf("create mail account: %w", err)
	}
	if opts.MailLocalCopyWindow != "" && opts.MailLocalCopyWindow != acct.LocalCopyWindow {
		w := opts.MailLocalCopyWindow
		if _, err := inst.Mail().UpdateAccount(ctx, workspaceID, userID, acct.ID, mail.UpdateAccountParams{
			LocalCopyWindow: &w,
			IfMatch:         acct.ETag,
		}); err != nil {
			if cleanup != nil {
				cleanup()
			}
			return "", nil, fmt.Errorf("set mail local_copy_window: %w", err)
		}
	}
	if _, err := inst.Mail().EnqueueAccountSync(ctx, workspaceID, userID, acct.ID); err != nil {
		if cleanup != nil {
			cleanup()
		}
		return "", nil, fmt.Errorf("enqueue mail sync: %w", err)
	}
	return acct.ID, cleanup, nil
}

func bulkSeedExternalFakeMail(ctx context.Context, controlURL, username string, opts Options) error {
	payload, err := json.Marshal(map[string]any{
		"username":  username,
		"count":     opts.Emails,
		"seed":      opts.Seed,
		"span_days": opts.MailSpanDays,
		"now":       opts.Now.UTC().Format(time.RFC3339),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, controlURL+"/messages/bulk", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 60 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("POST %s/messages/bulk: %w", controlURL, err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusCreated {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("POST %s/messages/bulk returned %d: %s", controlURL, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

func splitHostPortInt(addr string) (string, int, error) {
	host, portStr, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return "", 0, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 {
		return "", 0, fmt.Errorf("invalid port %q", portStr)
	}
	return host, port, nil
}
