package mail_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"math/big"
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

func TestProviderPresetsAndSavesSentMailDefaults(t *testing.T) {
	t.Parallel()

	presets := mail.ProviderPresets()
	wantOrder := []string{
		mail.ProviderGmail,
		mail.ProviderMicrosoft365,
		mail.ProviderFastmail,
		mail.ProviderICloud,
		mail.ProviderGeneric,
		mail.ProviderPOP3,
	}
	if len(presets) != len(wantOrder) {
		t.Fatalf("len(ProviderPresets()) = %d, want %d", len(presets), len(wantOrder))
	}
	for i, wantID := range wantOrder {
		if presets[i].ID != wantID {
			t.Fatalf("presets[%d].ID = %q, want %q", i, presets[i].ID, wantID)
		}
	}

	// Verify canonical settings and saves_sent_mail defaults.
	checks := map[string]struct {
		enabled       bool
		protocol      string
		inHost        string
		inPort        int
		inSec         string
		smtpHost      string
		smtpPort      int
		smtpSec       string
		appPassReq    bool
		savesSentMail bool
	}{
		mail.ProviderGmail:        {true, "imap", "imap.gmail.com", 993, mail.SecurityTLS, "smtp.gmail.com", 465, mail.SecurityTLS, true, true},
		mail.ProviderMicrosoft365: {true, "imap", "outlook.office365.com", 993, mail.SecurityTLS, "smtp.office365.com", 587, mail.SecurityStartTLS, false, true},
		mail.ProviderFastmail:     {true, "imap", "imap.fastmail.com", 993, mail.SecurityTLS, "smtp.fastmail.com", 465, mail.SecurityTLS, true, true},
		mail.ProviderICloud:       {true, "imap", "imap.mail.me.com", 993, mail.SecurityTLS, "smtp.mail.me.com", 587, mail.SecurityStartTLS, true, false},
		mail.ProviderGeneric:      {true, "imap", "", 993, mail.SecurityTLS, "", 465, mail.SecurityTLS, false, false},
		mail.ProviderPOP3:         {false, "pop3", "", 995, mail.SecurityTLS, "", 465, mail.SecurityTLS, false, false},
	}
	for id, want := range checks {
		got, ok := mail.LookupProviderPreset(id)
		if !ok {
			t.Fatalf("LookupProviderPreset(%q) not found", id)
		}
		if got.Enabled != want.enabled || got.Protocol != want.protocol ||
			got.IncomingHost != want.inHost || got.IncomingPort != want.inPort || got.IncomingSecurity != want.inSec ||
			got.SMTPHost != want.smtpHost || got.SMTPPort != want.smtpPort || got.SMTPSecurity != want.smtpSec ||
			got.AppPasswordRequired != want.appPassReq || got.SavesSentMail != want.savesSentMail {
			t.Fatalf("preset %q = %+v, want %+v", id, got, want)
		}
		if got.AuthGuidance == "" {
			t.Fatalf("preset %q has empty AuthGuidance", id)
		}
	}

	svc, _, _, userID, workspaceID := newTestMailService(t, nil, false)

	// Fastmail preset defaults saves_sent_mail to true.
	fm, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:         "Fastmail",
		Email:        "alice@fastmail.example",
		Provider:     mail.ProviderFastmail,
		IMAPHost:     "imap.fastmail.com",
		IMAPPort:     993,
		IMAPSecurity: mail.SecurityTLS,
		IMAPUsername: "alice@fastmail.example",
		IMAPPassword: "app-password",
	})
	if err != nil {
		t.Fatalf("CreateAccount(fastmail): %v", err)
	}
	if fm.Provider != mail.ProviderFastmail || !fm.SavesSentMail {
		t.Fatalf("fastmail account = %+v, want provider=fastmail saves_sent_mail=true", fm)
	}

	// iCloud preset defaults saves_sent_mail to false.
	ic, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:         "iCloud",
		Email:        "alice@icloud.example",
		Provider:     mail.ProviderICloud,
		IMAPHost:     "imap.mail.me.com",
		IMAPPort:     993,
		IMAPSecurity: mail.SecurityTLS,
		IMAPUsername: "alice@icloud.example",
		IMAPPassword: "app-password",
	})
	if err != nil {
		t.Fatalf("CreateAccount(icloud): %v", err)
	}
	if ic.Provider != mail.ProviderICloud || ic.SavesSentMail {
		t.Fatalf("icloud account = %+v, want provider=icloud saves_sent_mail=false", ic)
	}

	// Explicit saves_sent_mail override is respected on create and update.
	overrideFalse := false
	gm, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:          "Gmail Custom",
		Email:         "alice@gmail.example",
		Provider:      mail.ProviderGmail,
		IMAPHost:      "imap.gmail.com",
		IMAPPort:      993,
		IMAPSecurity:  mail.SecurityTLS,
		IMAPUsername:  "alice@gmail.example",
		IMAPPassword:  "app-password",
		SavesSentMail: &overrideFalse,
	})
	if err != nil {
		t.Fatalf("CreateAccount(gmail override): %v", err)
	}
	if gm.SavesSentMail {
		t.Fatalf("expected explicit saves_sent_mail=false override to hold")
	}

	overrideTrue := true
	updated, err := svc.UpdateAccount(t.Context(), workspaceID, userID, gm.ID, mail.UpdateAccountParams{
		SavesSentMail: &overrideTrue,
		IfMatch:       gm.ETag,
	})
	if err != nil {
		t.Fatalf("UpdateAccount(saves_sent_mail): %v", err)
	}
	if !updated.SavesSentMail {
		t.Fatalf("expected UpdateAccount to toggle saves_sent_mail=true")
	}

	// Disabled POP3 preset and unknown provider are rejected.
	for _, badProvider := range []string{mail.ProviderPOP3, "yahoo"} {
		_, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
			Name:         "Bad",
			Email:        "alice@example.test",
			Provider:     badProvider,
			IMAPHost:     "imap.example.test",
			IMAPPort:     993,
			IMAPSecurity: mail.SecurityTLS,
			IMAPUsername: "alice@example.test",
			IMAPPassword: "pw",
		})
		if !errors.Is(err, mail.ErrInvalidAccount) {
			t.Fatalf("CreateAccount(provider=%q) err = %v, want ErrInvalidAccount", badProvider, err)
		}
	}
}

func certToPEM(raw []byte) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: raw}))
}

func TestParsePinnedCertPEM(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	validPEM := certToPEM(fake.Certificate().Raw)
	parsed, err := mail.ParsePinnedCertPEM("\n  " + validPEM + "\n")
	if err != nil {
		t.Fatalf("ParsePinnedCertPEM(valid): %v", err)
	}
	wantSum := sha256.Sum256(fake.Certificate().Raw)
	wantHex := hex.EncodeToString(wantSum[:])
	if parsed.SHA256 != wantHex {
		t.Fatalf("SHA256 = %q, want %q", parsed.SHA256, wantHex)
	}
	if parsed.Subject == "" || parsed.NotAfter.IsZero() {
		t.Fatalf("expected subject and expiry, got %+v", parsed)
	}

	for name, bad := range map[string]string{
		"empty":         "",
		"not pem":       "not a certificate",
		"private key":   string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("abc")})),
		"corrupt der":   string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: []byte("not-asn1")})),
		"two certs":     validPEM + "\n" + validPEM,
		"trailing text": validPEM + "\nextra-garbage",
		"oversized":     strings.Repeat("A", 20000),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := mail.ParsePinnedCertPEM(bad); !errors.Is(err, mail.ErrInvalidAccount) {
				t.Fatalf("ParsePinnedCertPEM(%s) err = %v, want ErrInvalidAccount", name, err)
			}
		})
	}
}

func TestPinnedCertificateScopedToAccountAndRefusesDifferentCert(t *testing.T) {
	t.Parallel()

	fake1, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start(1): %v", err)
	}
	t.Cleanup(func() { _ = fake1.Close() })
	if _, err := fake1.AddAccount("alice@example.test", "secret-pw"); err != nil {
		t.Fatalf("fake1.AddAccount: %v", err)
	}

	fake2, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start(2): %v", err)
	}
	t.Cleanup(func() { _ = fake2.Close() })

	cert1PEM := certToPEM(fake1.Certificate().Raw)
	cert2PEM := certToPEM(fake2.Certificate().Raw)
	cert1Sum := sha256.Sum256(fake1.Certificate().Raw)
	cert1SHA := hex.EncodeToString(cert1Sum[:])

	// trustCert=false: standard TLS verification rejects fake1's self-signed cert.
	svc, _, _, userID, workspaceID := newTestMailService(t, fake1, false)

	// 1. Pinned matching cert succeeds over implicit TLS (993) and STARTTLS (143).
	for _, tc := range []struct {
		name string
		port int
		sec  string
	}{
		{"tls", 993, mail.SecurityTLS},
		{"starttls", 143, mail.SecurityStartTLS},
	} {
		res, err := svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host: "imap.example.test", Port: tc.port, Security: tc.sec,
			Username: "alice@example.test", Password: "secret-pw",
			PinnedCertPEM: cert1PEM,
		})
		if err != nil {
			t.Fatalf("pinned cert1 %s failed: %v", tc.name, err)
		}
		if !res.OK {
			t.Fatalf("pinned cert1 %s not OK: %+v", tc.name, res)
		}

		// Different pinned cert (cert2) is refused against fake1.
		_, err = svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
			Host: "imap.example.test", Port: tc.port, Security: tc.sec,
			Username: "alice@example.test", Password: "secret-pw",
			PinnedCertPEM: cert2PEM,
		})
		if !errors.Is(err, mail.ErrMailConnectionFailed) {
			t.Fatalf("mismatched cert2 %s err = %v, want ErrMailConnectionFailed", tc.name, err)
		}
	}

	// 2. Even when ProviderNetwork trusts fake1's cert, pinning a different cert (cert2)
	// must still refuse fake1 (no fallback to network/system roots).
	trustedSvc, _, _, _, _ := newTestMailService(t, fake1, true)
	if _, err := trustedSvc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
		Host: "imap.example.test", Port: 993, Security: mail.SecurityTLS,
		Username: "alice@example.test", Password: "secret-pw",
		PinnedCertPEM: cert2PEM,
	}); !errors.Is(err, mail.ErrMailConnectionFailed) {
		t.Fatalf("mismatched pin against trusted network root err = %v, want ErrMailConnectionFailed", err)
	}

	// 3. Pinned cert with Local bridge is rejected as invalid.
	if _, err := svc.TestIMAPConnection(t.Context(), mail.IMAPConnectConfig{
		Host: "127.0.0.1", Port: 1143, Security: mail.SecurityLocalBridge,
		Username: "alice@example.test", Password: "secret-pw",
		PinnedCertPEM: cert1PEM,
	}); !errors.Is(err, mail.ErrInvalidAccount) {
		t.Fatalf("pinned cert with local_bridge err = %v, want ErrInvalidAccount", err)
	}

	// 4. Create Account A with pinned cert1 and Account B without a pinned cert.
	acctA, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:             "Self-Signed",
		Email:            "alice@example.test",
		IMAPHost:         "imap.example.test",
		IMAPPort:         993,
		IMAPSecurity:     mail.SecurityTLS,
		IMAPUsername:     "alice@example.test",
		IMAPPassword:     "secret-pw",
		TLSPinnedCertPEM: cert1PEM,
	})
	if err != nil {
		t.Fatalf("CreateAccount(A): %v", err)
	}
	if !acctA.HasPinnedCert || acctA.TLSPinnedCertSHA256 != cert1SHA || acctA.TLSPinnedCertSubject == "" || acctA.TLSPinnedCertNotAfter == "" {
		t.Fatalf("acctA pinned fields unexpected: %+v", acctA)
	}

	acctB, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:         "Unpinned",
		Email:        "alice@example.test",
		IMAPHost:     "imap.example.test",
		IMAPPort:     993,
		IMAPSecurity: mail.SecurityTLS,
		IMAPUsername: "alice@example.test",
		IMAPPassword: "secret-pw",
	})
	if err != nil {
		t.Fatalf("CreateAccount(B): %v", err)
	}
	if acctB.HasPinnedCert || acctB.TLSPinnedCertSHA256 != "" {
		t.Fatalf("acctB should have no pinned cert: %+v", acctB)
	}

	// Saved Account A connects through Service.DialIMAP using its pinned cert.
	resA, err := svc.TestSavedAccountConnection(t.Context(), workspaceID, userID, acctA.ID)
	if err != nil || !resA.OK {
		t.Fatalf("TestSavedAccountConnection(A) = %+v, %v", resA, err)
	}

	// Saved Account B (same host, same service, no pin) is refused.
	if _, err := svc.TestSavedAccountConnection(t.Context(), workspaceID, userID, acctB.ID); !errors.Is(err, mail.ErrMailConnectionFailed) {
		t.Fatalf("TestSavedAccountConnection(B) err = %v, want ErrMailConnectionFailed", err)
	}

	// Direct DialIMAP with AccountID+WorkspaceID picks up Account A's pinned cert automatically.
	clientA, _, err := svc.DialIMAP(t.Context(), mail.IMAPConnectConfig{
		WorkspaceID: workspaceID,
		AccountID:   acctA.ID,
		Host:        "imap.example.test",
		Port:        993,
		Security:    mail.SecurityTLS,
	})
	if err != nil {
		t.Fatalf("DialIMAP(acctA): %v", err)
	}
	_ = clientA.Close()

	// DialIMAP with AccountID set but WorkspaceID missing fails instead of silently skipping the pin.
	if _, _, err := trustedSvc.DialIMAP(t.Context(), mail.IMAPConnectConfig{
		AccountID: acctA.ID,
		Host:      "imap.example.test",
		Port:      993,
		Security:  mail.SecurityTLS,
	}); !errors.Is(err, mail.ErrInvalidAccount) {
		t.Fatalf("DialIMAP(missing workspaceID) err = %v, want ErrInvalidAccount", err)
	}

	// Creating or updating a Local bridge IMAP account with a pinned cert is rejected
	// even when outgoing SMTP uses TLS (since IMAP cannot use the pin).
	if _, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:             "Bridge + TLS SMTP",
		Email:            "bridge@example.test",
		IMAPHost:         "127.0.0.1",
		IMAPPort:         1143,
		IMAPSecurity:     mail.SecurityLocalBridge,
		IMAPUsername:     "bridge@example.test",
		IMAPPassword:     "secret-pw",
		SMTPHost:         "smtp.example.test",
		SMTPPort:         465,
		SMTPSecurity:     mail.SecurityTLS,
		TLSPinnedCertPEM: cert1PEM,
	}); !errors.Is(err, mail.ErrInvalidAccount) {
		t.Fatalf("CreateAccount(local_bridge IMAP + TLS SMTP + pin) err = %v, want ErrInvalidAccount", err)
	}
	bridgeAcct, err := svc.CreateAccount(t.Context(), workspaceID, userID, mail.CreateAccountParams{
		Name:         "Bridge + TLS SMTP",
		Email:        "bridge@example.test",
		IMAPHost:     "127.0.0.1",
		IMAPPort:     1143,
		IMAPSecurity: mail.SecurityLocalBridge,
		IMAPUsername: "bridge@example.test",
		IMAPPassword: "secret-pw",
		SMTPHost:     "smtp.example.test",
		SMTPPort:     465,
		SMTPSecurity: mail.SecurityTLS,
	})
	if err != nil {
		t.Fatalf("CreateAccount(bridge): %v", err)
	}
	if _, err := svc.UpdateAccount(t.Context(), workspaceID, userID, bridgeAcct.ID, mail.UpdateAccountParams{
		TLSPinnedCertPEM: &cert1PEM,
		IfMatch:          bridgeAcct.ETag,
	}); !errors.Is(err, mail.ErrInvalidAccount) {
		t.Fatalf("UpdateAccount(local_bridge IMAP + pin) err = %v, want ErrInvalidAccount", err)
	}

	// Replacing Account A's pin with cert2 causes saved connection to fake1 to fail.
	updatedA, err := svc.UpdateAccount(t.Context(), workspaceID, userID, acctA.ID, mail.UpdateAccountParams{
		TLSPinnedCertPEM: &cert2PEM,
		IfMatch:          acctA.ETag,
	})
	if err != nil {
		t.Fatalf("UpdateAccount(cert2): %v", err)
	}
	if !updatedA.HasPinnedCert || updatedA.TLSPinnedCertSHA256 == cert1SHA {
		t.Fatalf("expected updated fingerprint, got %+v", updatedA)
	}
	if _, err := svc.TestSavedAccountConnection(t.Context(), workspaceID, userID, acctA.ID); !errors.Is(err, mail.ErrMailConnectionFailed) {
		t.Fatalf("TestSavedAccountConnection(A with cert2) err = %v, want ErrMailConnectionFailed", err)
	}

	// Clearing Account A's pin reverts to standard verified TLS (which refuses fake1).
	empty := ""
	clearedA, err := svc.UpdateAccount(t.Context(), workspaceID, userID, acctA.ID, mail.UpdateAccountParams{
		TLSPinnedCertPEM: &empty,
		IfMatch:          updatedA.ETag,
	})
	if err != nil {
		t.Fatalf("UpdateAccount(clear pin): %v", err)
	}
	if clearedA.HasPinnedCert || clearedA.TLSPinnedCertSHA256 != "" || clearedA.TLSPinnedCertSubject != "" {
		t.Fatalf("expected cleared pinned cert, got %+v", clearedA)
	}
	if _, err := svc.TestSavedAccountConnection(t.Context(), workspaceID, userID, acctA.ID); !errors.Is(err, mail.ErrMailConnectionFailed) {
		t.Fatalf("TestSavedAccountConnection(A cleared) err = %v, want ErrMailConnectionFailed", err)
	}
}

func TestPinnedCustomCACertVerifiesSignedLeafAndHostname(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "Homelab Root CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatal(err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "imap.homelab.test"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"imap.homelab.test"},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	leafCert, err := x509.ParseCertificate(leafDER)
	if err != nil {
		t.Fatal(err)
	}

	parsedCA, err := mail.ParsePinnedCertPEM(certToPEM(caDER))
	if err != nil {
		t.Fatalf("ParsePinnedCertPEM(CA): %v", err)
	}

	// Matching hostname signed by pinned CA is accepted.
	goodCfg := mail.PinnedTLSConfig("imap.homelab.test", parsedCA)
	if err := goodCfg.VerifyConnection(tls.ConnectionState{
		PeerCertificates: []*x509.Certificate{leafCert},
	}); err != nil {
		t.Fatalf("expected signed leaf for matching hostname to pass: %v", err)
	}

	// Wrong hostname signed by pinned CA is refused.
	wrongHostCfg := mail.PinnedTLSConfig("other.homelab.test", parsedCA)
	if err := wrongHostCfg.VerifyConnection(tls.ConnectionState{
		PeerCertificates: []*x509.Certificate{leafCert},
	}); err == nil {
		t.Fatal("expected signed leaf for mismatched hostname to be refused")
	}

	// Leaf signed by an unrelated CA is refused.
	otherFake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.homelab.test"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = otherFake.Close() })
	if err := goodCfg.VerifyConnection(tls.ConnectionState{
		PeerCertificates: []*x509.Certificate{otherFake.Certificate()},
	}); err == nil {
		t.Fatal("expected unrelated certificate to be refused by pinned CA")
	}
}
