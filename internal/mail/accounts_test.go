package mail_test

import (
	"context"
	"errors"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func newTestMailService(t *testing.T, fake *fakemail.Server, trustCert bool) (*mail.Service, *db.Store, *crypto.Service, string, string) {
	t.Helper()
	dir := t.TempDir()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}

	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(clk.Now())
	err = store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		return crypt.EnsureUserDEKTx(ctx, q, userID)
	})
	if err != nil {
		t.Fatalf("seed user/workspace: %v", err)
	}

	syncSvc := wsync.NewService(store, clk)
	opts := mail.Options{
		Store:  store,
		Crypto: crypt,
		Clock:  clk,
		Sync:   syncSvc,
	}
	if fake != nil {
		opts.ProviderNetwork = fake.ProviderNetwork(trustCert, "imap.example.test")
	}
	svc, err := mail.NewService(opts)
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	return svc, store, crypt, userID, workspaceID
}

func TestIMAPConnectionModesAndErrors(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	acct, err := fake.AddAccount("alice@example.test", "secret-app-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	if err := acct.CreateMailbox("Archive"); err != nil {
		t.Fatalf("CreateMailbox: %v", err)
	}

	svc, _, _, _, _ := newTestMailService(t, fake, true)

	_, plainPortStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	plainPort, _ := strconv.Atoi(plainPortStr)

	// 1. Implicit TLS (993) succeeds.
	res, err := svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
		Host: "imap.example.test", Port: 993, Security: mail.SecurityTLS,
		Username: "alice@example.test", Password: "secret-app-pw",
	})
	if err != nil {
		t.Fatalf("TestIMAPConnection TLS: %v", err)
	}
	if !res.OK || res.Mailboxes < 2 {
		t.Fatalf("TLS test result = %+v, want OK with >=2 mailboxes", res)
	}

	// 2. STARTTLS (143) succeeds.
	res, err = svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
		Host: "imap.example.test", Port: 143, Security: mail.SecurityStartTLS,
		Username: "alice@example.test", Password: "secret-app-pw",
	})
	if err != nil {
		t.Fatalf("TestIMAPConnection STARTTLS: %v", err)
	}
	if !res.OK || res.Mailboxes < 2 {
		t.Fatalf("STARTTLS test result = %+v, want OK with >=2 mailboxes", res)
	}

	// 3. Local bridge (loopback plain TCP) succeeds for IPv4 127.0.0.1 and IPv6 ::1 / [::1].
	for _, host := range []string{"127.0.0.1", "::1", "[::1]"} {
		res, err = svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host: host, Port: plainPort, Security: mail.SecurityLocalBridge,
			Username: "alice@example.test", Password: "secret-app-pw",
		})
		if err != nil {
			t.Fatalf("TestIMAPConnection LocalBridge(%q): %v", host, err)
		}
		if !res.OK {
			t.Fatalf("LocalBridge(%q) test result = %+v, want OK", host, res)
		}
	}

	// 4. Wrong password fails with ErrMailAuthFailed.
	_, err = svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
		Host: "imap.example.test", Port: 993, Security: mail.SecurityTLS,
		Username: "alice@example.test", Password: "wrong-password",
	})
	if !errors.Is(err, mail.ErrMailAuthFailed) {
		t.Fatalf("wrong password err = %v, want ErrMailAuthFailed", err)
	}

	// 5. Local bridge refuses non-loopback addresses (hostnames, IPv4, IPv6).
	for _, host := range []string{"imap.example.test", "192.168.1.5", "2001:db8::1", "fe80::1"} {
		_, err = svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host: host, Port: 143, Security: mail.SecurityLocalBridge,
			Username: "alice@example.test", Password: "secret-app-pw",
		})
		if !errors.Is(err, mail.ErrMailDestinationBlocked) {
			t.Fatalf("non-loopback LocalBridge(%q) err = %v, want ErrMailDestinationBlocked", host, err)
		}
	}

	// 6. Untrusted TLS certificate is rejected in TLS and STARTTLS modes.
	untrustedSvc, _, _, _, _ := newTestMailService(t, fake, false)
	for _, tc := range []struct {
		name string
		port int
		sec  string
	}{
		{"tls", 993, mail.SecurityTLS},
		{"starttls", 143, mail.SecurityStartTLS},
	} {
		_, err := untrustedSvc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host: "imap.example.test", Port: tc.port, Security: tc.sec,
			Username: "alice@example.test", Password: "secret-app-pw",
		})
		if !errors.Is(err, mail.ErrMailConnectionFailed) {
			t.Fatalf("untrusted %s err = %v, want ErrMailConnectionFailed", tc.name, err)
		}
	}
}

func TestMailAccountCredentialsBoundToRecordAndPurpose(t *testing.T) {
	t.Parallel()

	svc, store, crypt, userID, workspaceID := newTestMailService(t, nil, false)

	created, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:         "Personal",
		Email:        "alice@example.test",
		Color:        "#10b981",
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: mail.SecurityTLS,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "super-secret-imap-password",
		SMTPHost:     "smtp.example.test",
		SMTPPort:     465,
		SMTPSecurity: mail.SecurityTLS,
		SMTPUsername: "alice-smtp@example.test",
		SMTPPassword: "super-secret-smtp-password",
	})
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}

	row, err := store.Queries().GetMailAccount(t.Context(), sqlcgen.GetMailAccountParams{
		WorkspaceID: workspaceID, ID: created.ID,
	})
	if err != nil {
		t.Fatalf("GetMailAccount: %v", err)
	}
	if strings.Contains(row.CredentialCipher, "super-secret") {
		t.Fatal("plaintext password found in credential_cipher")
	}

	// Decrypt via service succeeds and matches both passwords.
	creds, err := svc.AccountCredentials(t.Context(), workspaceID, userID, created.ID)
	if err != nil {
		t.Fatalf("AccountCredentials: %v", err)
	}
	if creds.IMAPPassword != "super-secret-imap-password" || creds.SMTPPassword != "super-secret-smtp-password" {
		t.Fatalf("decrypted credentials mismatch: %+v", creds)
	}
	if creds.EffectiveSMTPPassword() != "super-secret-smtp-password" {
		t.Fatalf("EffectiveSMTPPassword = %q", creds.EffectiveSMTPPassword())
	}
	if got := (mail.AccountCredentials{IMAPPassword: "imap-only"}).EffectiveSMTPPassword(); got != "imap-only" {
		t.Fatalf("EffectiveSMTPPassword fallback = %q, want imap-only", got)
	}

	// Decrypting with a different record ID or purpose must fail (AAD binding).
	if _, err := crypt.DecryptForUser(t.Context(), userID, id.MustNew(id.PrefixMailAccount), mail.CredentialPurpose, row.CredentialCipher); err == nil {
		t.Fatal("expected decryption with different record ID to fail")
	}
	if _, err := crypt.DecryptForUser(t.Context(), userID, created.ID, "wrong_purpose", row.CredentialCipher); err == nil {
		t.Fatal("expected decryption with different purpose to fail")
	}
}
