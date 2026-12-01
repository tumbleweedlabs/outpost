package app_test

import (
	"bytes"
	"encoding/json"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestMailAccountsHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	aliceIMAPPass := "imap-super-secret-password-42"
	aliceSMTPPass := "smtp-super-secret-password-99"
	acct, err := fake.AddAccount("alice@example.test", aliceIMAPPass)
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	if err := acct.CreateMailbox("Archive"); err != nil {
		t.Fatalf("CreateMailbox: %v", err)
	}

	_, plainPortStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	plainPort, _ := strconv.Atoi(plainPortStr)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))

	// 1. Live IMAP connection tests succeed over implicit TLS (993), STARTTLS (143), and Local bridge (loopback).
	for _, tc := range []struct {
		name string
		host string
		port int
		sec  string
	}{
		{"implicit TLS", "imap.example.test", 993, "tls"},
		{"STARTTLS", "imap.example.test", 143, "starttls"},
		{"Local bridge", "127.0.0.1", plainPort, "local_bridge"},
	} {
		t.Run("test connection "+tc.name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", map[string]any{
				"imap_host":     tc.host,
				"imap_port":     tc.port,
				"imap_security": tc.sec,
				"imap_username": "alice@example.test",
				"imap_password": aliceIMAPPass,
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			if bytes.Contains(body, []byte(aliceIMAPPass)) {
				t.Fatalf("test response leaked password")
			}
			got := decodeIsolation[mail.IMAPTestResult](t, body)
			if !got.OK || got.Mailboxes < 2 {
				t.Fatalf("test result = %+v, want OK with >=2 mailboxes", got)
			}
		})
	}

	// 2. Wrong password returns 422 mail_auth_failed without leaking password.
	wrongPass := "definitely-wrong-secret-777"
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", map[string]any{
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": wrongPass,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_auth_failed")
	if bytes.Contains(body, []byte(wrongPass)) {
		t.Fatalf("auth error response leaked password")
	}

	// 3. Local bridge refuses any non-loopback address (both test and create).
	for _, host := range []string{"imap.example.test", "93.184.216.34", "192.168.1.50"} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", map[string]any{
			"imap_host":     host,
			"imap_port":     143,
			"imap_security": "local_bridge",
			"imap_username": "alice@example.test",
			"imap_password": aliceIMAPPass,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_destination_blocked")

		resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, map[string]any{
			"name":          "Bad Bridge",
			"email":         "alice@example.test",
			"imap_host":     host,
			"imap_port":     143,
			"imap_security": "local_bridge",
			"imap_username": "alice@example.test",
			"imap_password": aliceIMAPPass,
		}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_destination_blocked")
	}

	// 4. Create first Mail Account (IMAP + SMTP) with Idempotency-Key.
	idemKey := uuid.NewString()
	headers := sameOriginHeaders(f.ti)
	headers["Idempotency-Key"] = idemKey
	createPayload := map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": aliceIMAPPass,
		"smtp_host":     "imap.example.test",
		"smtp_port":     465,
		"smtp_security": "tls",
		"smtp_username": "alice-send@example.test",
		"smtp_password": aliceSMTPPass,
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, createPayload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	if bytes.Contains(body, []byte(aliceIMAPPass)) || bytes.Contains(body, []byte(aliceSMTPPass)) {
		t.Fatal("create response leaked a password")
	}
	first := decodeIsolation[mail.MailAccountResource](t, body)
	if !id.IsValid(id.PrefixMailAccount, first.ID) {
		t.Fatalf("account ID %q does not have mac_ prefix", first.ID)
	}
	if !first.HasSMTP || first.SMTPHost != "imap.example.test" || first.SMTPPort != 465 || first.SMTPUsername != "alice-send@example.test" {
		t.Fatalf("unexpected SMTP fields: %+v", first)
	}
	if resp.Header.Get("ETag") != first.ETag || first.ETag == "" {
		t.Fatalf("ETag header = %q, body etag = %q", resp.Header.Get("ETag"), first.ETag)
	}
	if gotLoc, wantLoc := resp.Header.Get("Location"), mailAccountsPath+"/"+first.ID; gotLoc != wantLoc {
		t.Fatalf("Location header = %q, want %q", gotLoc, wantLoc)
	}

	// Malformed Idempotency-Key returns 422 invalid_idempotency_key.
	badKeyHeaders := sameOriginHeaders(f.ti)
	badKeyHeaders["Idempotency-Key"] = "not-a-uuid"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, createPayload, f.aliceCookie, badKeyHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// Replaying the same Idempotency-Key returns the same account without duplicating.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, createPayload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	replayed := decodeIsolation[mail.MailAccountResource](t, body)
	if replayed.ID != first.ID {
		t.Fatalf("replayed ID = %q, want %q", replayed.ID, first.ID)
	}

	// Reusing the same Idempotency-Key with a different body fails with 422 idempotency_key_reused.
	differentPayload := map[string]any{
		"name":          "Different",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": aliceIMAPPass,
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, differentPayload, f.aliceCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// 5. Add a second Mail Account (Local bridge, receive-only without SMTP).
	second := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Bridge",
		"email":         "bridge@example.test",
		"color":         "#f59e0b",
		"imap_host":     "127.0.0.1",
		"imap_port":     plainPort,
		"imap_security": "local_bridge",
		"imap_username": "alice@example.test",
		"imap_password": aliceIMAPPass,
	})
	if second.HasSMTP || second.IMAPSecurity != "local_bridge" {
		t.Fatalf("unexpected second account: %+v", second)
	}

	// 6. List supports pagination and returns both accounts without secrets.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"?limit=1", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var page1 struct {
		Items      []mail.MailAccountResource `json:"items"`
		NextCursor *string                    `json:"next_cursor"`
		HasMore    bool                       `json:"has_more"`
	}
	if err := json.Unmarshal(body, &page1); err != nil {
		t.Fatal(err)
	}
	if len(page1.Items) != 1 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("page1 = %+v, want 1 item with next_cursor", page1)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"?limit=1&after="+*page1.NextCursor, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var page2 struct {
		Items   []mail.MailAccountResource `json:"items"`
		HasMore bool                       `json:"has_more"`
	}
	if err := json.Unmarshal(body, &page2); err != nil {
		t.Fatal(err)
	}
	if len(page2.Items) != 1 || page2.HasMore || page2.Items[0].ID == page1.Items[0].ID {
		t.Fatalf("page2 = %+v, want second distinct item with has_more=false", page2)
	}

	// 7. Rename and recolor with ETag / If-Match optimistic concurrency.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = first.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+first.ID, map[string]any{
		"name":  "Home Mail",
		"color": "#10b981",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	updated := decodeIsolation[mail.MailAccountResource](t, body)
	if updated.Name != "Home Mail" || updated.Color != "#10b981" || updated.ETag == first.ETag {
		t.Fatalf("updated account = %+v", updated)
	}

	// Stale If-Match returns 412 version_conflict with current_etag.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+first.ID, map[string]any{
		"name": "Stale Rename",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	var conflictProblem struct {
		CurrentETag string `json:"current_etag"`
	}
	if err := json.Unmarshal(body, &conflictProblem); err != nil {
		t.Fatalf("decode 412 problem: %v", err)
	}
	if conflictProblem.CurrentETag != updated.ETag {
		t.Fatalf("412 current_etag = %q, want %q", conflictProblem.CurrentETag, updated.ETag)
	}

	// 8. Change events contain the mail_account mutations and zero credentials.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?since=0&pillars=mail", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if !bytes.Contains(body, []byte(first.ID)) || !bytes.Contains(body, []byte(`"mail_account"`)) {
		t.Fatalf("sync changes missing mail_account event: %s", string(body))
	}
	if bytes.Contains(body, []byte(aliceIMAPPass)) || bytes.Contains(body, []byte(aliceSMTPPass)) {
		t.Fatal("sync changes leaked a credential")
	}

	// 9. Database ciphertext is encrypted and AAD-bound to (user_id, account_id, purpose).
	aliceWorkspaceID, aliceUserID := lookupWorkspaceForMailAccount(t, f, first.ID)
	var storedCipher string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT credential_cipher FROM mail_accounts WHERE id = ?`, first.ID,
	).Scan(&storedCipher); err != nil {
		t.Fatal(err)
	}
	if storedCipher == "" || strings.Contains(storedCipher, aliceIMAPPass) || strings.Contains(storedCipher, aliceSMTPPass) {
		t.Fatalf("credential_cipher did not protect passwords")
	}
	creds, err := f.ti.Instance.Mail().AccountCredentials(t.Context(), aliceWorkspaceID, aliceUserID, first.ID)
	if err != nil {
		t.Fatalf("AccountCredentials: %v", err)
	}
	if creds.IMAPPassword != aliceIMAPPass || creds.SMTPPassword != aliceSMTPPass {
		t.Fatalf("decrypted credentials mismatch")
	}
	// Transplanting ciphertext to the second account ID fails AEAD verification.
	if _, err := f.ti.Instance.Crypto().DecryptForUser(t.Context(), aliceUserID, second.ID, mail.CredentialPurpose, storedCipher); err == nil {
		t.Fatal("expected AAD mismatch when decrypting under another Mail Account ID")
	}
	// Transplanting ciphertext to Bob's User ID fails AEAD verification.
	bobUserID := lookupUserIDByEmail(t, f, "bob@example.test")
	if _, err := f.ti.Instance.Crypto().DecryptForUser(t.Context(), bobUserID, first.ID, mail.CredentialPurpose, storedCipher); err == nil {
		t.Fatal("expected AAD mismatch when decrypting under another User ID")
	}
}

func TestMailAccountUntrustedCertificateRejectedHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	if _, err := fake.AddAccount("alice@example.test", "pw"); err != nil {
		t.Fatal(err)
	}

	// trustCert=false simulates a self-signed / untrusted server certificate.
	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(false, "imap.example.test")))

	for _, tc := range []struct {
		name string
		port int
		sec  string
	}{
		{"implicit TLS", 993, "tls"},
		{"STARTTLS", 143, "starttls"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", map[string]any{
				"imap_host":     "imap.example.test",
				"imap_port":     tc.port,
				"imap_security": tc.sec,
				"imap_username": "alice@example.test",
				"imap_password": "pw",
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_connection_failed")
			if !strings.Contains(strings.ToLower(string(body)), "certificate") {
				t.Fatalf("expected certificate failure detail, got: %s", string(body))
			}
		})
	}
}

func TestMailAccountMasterKeyRecoveryClearsUnreadableCredentials(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "password-before-loss",
	})

	// Simulate Master Key loss by running ResetUnreadableOffline with a nil ring.
	if _, err := crypto.ResetUnreadableOffline(t.Context(), f.ti.DB, nil); err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}

	var row sqlcgen.MailAccount
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	row, err := f.ti.DB.Queries().GetMailAccount(t.Context(), sqlcgen.GetMailAccountParams{
		WorkspaceID: wsID, ID: acct.ID,
	})
	if err != nil {
		t.Fatalf("Mail Account should remain after Master Key recovery: %v", err)
	}
	if row.CredentialCipher != "" {
		t.Fatalf("expected credential_cipher to be cleared, got len=%d", len(row.CredentialCipher))
	}
	if row.State != "reauthorization_required" || row.LastError == "" {
		t.Fatalf("expected reauthorization_required with error, got state=%q last_error=%q", row.State, row.LastError)
	}
}

func lookupWorkspaceForMailAccount(t *testing.T, f isolationFixture, accountID string) (workspaceID, userID string) {
	t.Helper()
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT m.workspace_id, w.user_id FROM mail_accounts m JOIN workspaces w ON w.id = m.workspace_id WHERE m.id = ?`,
		accountID,
	).Scan(&workspaceID, &userID); err != nil {
		t.Fatalf("lookup workspace/user for mail account %s: %v", accountID, err)
	}
	return workspaceID, userID
}

func lookupUserIDByEmail(t *testing.T, f isolationFixture, email string) string {
	t.Helper()
	var userID string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM users WHERE email = ?`, email,
	).Scan(&userID); err != nil {
		t.Fatalf("lookup user %s: %v", email, err)
	}
	return userID
}
