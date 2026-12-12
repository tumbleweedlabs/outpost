package app_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/google/uuid"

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

	// 0. Provider presets endpoint wiring smoke check (full preset matrix is in internal/mail).
	if pResp, pBody := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/providers", nil, f.aliceCookie, nil); pResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/mail/providers = %d: %s", pResp.StatusCode, string(pBody))
	} else if presets := decodeIsolation[mail.ProviderPresetsResponse](t, pBody); len(presets.Items) == 0 {
		t.Fatalf("GET /api/v1/mail/providers returned empty list")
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

func TestMailAccountPinnedCertificateHTTP(t *testing.T) {
	t.Parallel()

	fake1, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start(1): %v", err)
	}
	t.Cleanup(func() { _ = fake1.Close() })
	acct1, err := fake1.AddAccount("alice@example.test", "self-signed-pw")
	if err != nil {
		t.Fatalf("fake1.AddAccount: %v", err)
	}
	if err := acct1.CreateMailbox("Archive"); err != nil {
		t.Fatalf("CreateMailbox: %v", err)
	}

	fake2, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start(2): %v", err)
	}
	t.Cleanup(func() { _ = fake2.Close() })

	cert1PEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: fake1.Certificate().Raw}))
	cert2PEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: fake2.Certificate().Raw}))
	cert1Sum := sha256.Sum256(fake1.Certificate().Raw)
	cert1SHA := hex.EncodeToString(cert1Sum[:])

	// trustCert=false simulates a self-signed mail server untrusted by system CAs.
	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake1.ProviderNetwork(false, "imap.example.test")))

	// 1. Live connection test with the matching pinned certificate succeeds over
	// both implicit TLS (993) and STARTTLS (143); a different certificate is refused.
	for _, tc := range []struct {
		name string
		port int
		sec  string
	}{
		{"implicit TLS", 993, "tls"},
		{"STARTTLS", 143, "starttls"},
	} {
		t.Run("test "+tc.name+" pinned cert", func(t *testing.T) {
			// Matching pinned cert succeeds.
			resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", map[string]any{
				"imap_host":           "imap.example.test",
				"imap_port":           tc.port,
				"imap_security":       tc.sec,
				"imap_username":       "alice@example.test",
				"imap_password":       "self-signed-pw",
				"tls_pinned_cert_pem": cert1PEM,
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusOK, "")
			got := decodeIsolation[mail.IMAPTestResult](t, body)
			if !got.OK || got.Mailboxes < 2 {
				t.Fatalf("pinned %s test result = %+v, want OK with >=2 mailboxes", tc.name, got)
			}

			// Different pinned cert is refused.
			resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", map[string]any{
				"imap_host":           "imap.example.test",
				"imap_port":           tc.port,
				"imap_security":       tc.sec,
				"imap_username":       "alice@example.test",
				"imap_password":       "self-signed-pw",
				"tls_pinned_cert_pem": cert2PEM,
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_connection_failed")
			if !strings.Contains(strings.ToLower(string(body)), "certificate") {
				t.Fatalf("expected certificate mismatch detail, got: %s", string(body))
			}
		})
	}

	// 2. Persist Account A (pinned TLS), Account A2 (pinned STARTTLS), and
	// Account B (unpinned TLS on the exact same server).
	pinnedTLS := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":                "Homelab TLS",
		"email":               "alice@example.test",
		"imap_host":           "imap.example.test",
		"imap_port":           993,
		"imap_security":       "tls",
		"imap_username":       "alice@example.test",
		"imap_password":       "self-signed-pw",
		"tls_pinned_cert_pem": cert1PEM,
	})
	if !pinnedTLS.HasPinnedCert || pinnedTLS.TLSPinnedCertSHA256 != cert1SHA || pinnedTLS.TLSPinnedCertSubject == "" || pinnedTLS.TLSPinnedCertNotAfter == "" {
		t.Fatalf("pinnedTLS metadata unexpected: %+v", pinnedTLS)
	}

	pinnedStartTLS := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":                "Homelab STARTTLS",
		"email":               "alice@example.test",
		"imap_host":           "imap.example.test",
		"imap_port":           143,
		"imap_security":       "starttls",
		"imap_username":       "alice@example.test",
		"imap_password":       "self-signed-pw",
		"tls_pinned_cert_pem": cert1PEM,
	})
	if !pinnedStartTLS.HasPinnedCert || pinnedStartTLS.TLSPinnedCertSHA256 != cert1SHA {
		t.Fatalf("pinnedStartTLS metadata unexpected: %+v", pinnedStartTLS)
	}

	unpinned := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Unpinned Same Server",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "self-signed-pw",
	})
	if unpinned.HasPinnedCert || unpinned.TLSPinnedCertSHA256 != "" {
		t.Fatalf("unpinned should not have a pinned cert: %+v", unpinned)
	}

	// 3. Saved-account connection tests prove the pin applies to the pinned
	// accounts only (both TLS and STARTTLS) and NOT to the unpinned account.
	for _, id := range []string{pinnedTLS.ID, pinnedStartTLS.ID} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+id+"/test", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		res := decodeIsolation[mail.IMAPTestResult](t, body)
		if !res.OK || res.Mailboxes < 2 {
			t.Fatalf("saved pinned test (%s) = %+v", id, res)
		}
	}

	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+unpinned.ID+"/test", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_connection_failed")

	// 4. Replacing the pinned certificate with a different cert (cert2) causes
	// the saved account to refuse fake1.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = pinnedTLS.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+pinnedTLS.ID, map[string]any{
		"tls_pinned_cert_pem": cert2PEM,
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	replaced := decodeIsolation[mail.MailAccountResource](t, body)
	if !replaced.HasPinnedCert || replaced.TLSPinnedCertSHA256 == cert1SHA {
		t.Fatalf("expected replaced cert fingerprint, got %+v", replaced)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+pinnedTLS.ID+"/test", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_connection_failed")

	// 5. Clearing the pinned certificate reverts to standard verified TLS.
	patchHeaders["If-Match"] = replaced.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+pinnedTLS.ID, map[string]any{
		"tls_pinned_cert_pem": "",
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cleared := decodeIsolation[mail.MailAccountResource](t, body)
	if cleared.HasPinnedCert || cleared.TLSPinnedCertSHA256 != "" || cleared.TLSPinnedCertSubject != "" {
		t.Fatalf("expected cleared pinned cert, got %+v", cleared)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+pinnedTLS.ID+"/test", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_connection_failed")

	// 6. Malformed PEM and pinning on Local bridge are rejected with 422 validation_failed.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", map[string]any{
		"imap_host":           "imap.example.test",
		"imap_port":           993,
		"imap_security":       "tls",
		"imap_username":       "alice@example.test",
		"imap_password":       "self-signed-pw",
		"tls_pinned_cert_pem": "not-a-valid-pem",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath, map[string]any{
		"name":                "Bad Pin Bridge",
		"email":               "alice@example.test",
		"imap_host":           "127.0.0.1",
		"imap_port":           1143,
		"imap_security":       "local_bridge",
		"imap_username":       "alice@example.test",
		"imap_password":       "self-signed-pw",
		"tls_pinned_cert_pem": cert1PEM,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
}

func TestMailAccountOrderHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserFixture(t)

	makeAccount := func(name, email string) mail.MailAccountResource {
		t.Helper()
		return createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
			"name":          name,
			"email":         email,
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": email,
			"imap_password": "order-test-password",
		})
	}

	first := makeAccount("First", "first@example.test")
	second := makeAccount("Second", "second@example.test")
	third := makeAccount("Third", "third@example.test")

	wantInitial := []string{first.ID, second.ID, third.ID}
	if got := listMailAccountIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, wantInitial) {
		t.Fatalf("initial order = %v, want %v", got, wantInitial)
	}

	// Invalid payloads are rejected without mutating account order.
	for _, tc := range []struct {
		name   string
		ids    []string
		status int
		code   string
	}{
		{"empty", []string{}, http.StatusUnprocessableEntity, ""},
		{"duplicate", []string{first.ID, first.ID, second.ID}, http.StatusUnprocessableEntity, "validation_failed"},
		{"partial", []string{first.ID, second.ID}, http.StatusUnprocessableEntity, "validation_failed"},
		{"unknown", []string{first.ID, second.ID, third.ID, id.MustNew(id.PrefixMailAccount)}, http.StatusNotFound, "not_found"},
		{"malformed", []string{first.ID, "not-an-account-id"}, http.StatusNotFound, "not_found"},
	} {
		t.Run("reject "+tc.name, func(t *testing.T) {
			resp, body := doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/order", map[string]any{
				"account_ids": tc.ids,
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, body, tc.status, tc.code)
		})
	}
	if got := listMailAccountIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, wantInitial) {
		t.Fatalf("order changed after invalid reorder requests: got %v, want %v", got, wantInitial)
	}

	// Reorder to [Third, First, Second] and confirm delta sync records changes.
	baseSeq := latestWorkspaceChange(t, f.ti, f.alice.WorkspaceID)
	wantReordered := []string{third.ID, first.ID, second.ID}
	resp, body := doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/order", map[string]any{
		"account_ids": wantReordered,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	reorderResp := decodeIsolation[mail.MailAccountOrderResponse](t, body)
	var respIDs []string
	for _, item := range reorderResp.Items {
		respIDs = append(respIDs, item.ID)
	}
	if !slices.Equal(respIDs, wantReordered) {
		t.Fatalf("reorder response IDs = %v, want %v", respIDs, wantReordered)
	}
	// Reorder leaves ETags untouched so an in-flight If-Match edit or Reconnect does not 412.
	if reorderResp.Items[0].ETag != third.ETag {
		t.Fatalf("reorder changed third account ETag from %q to %q", third.ETag, reorderResp.Items[0].ETag)
	}
	if got := listMailAccountIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, wantReordered) {
		t.Fatalf("listed order after reorder = %v, want %v", got, wantReordered)
	}

	// Delta sync emitted mail_account upserts for the reordered accounts.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?since="+strconv.FormatInt(baseSeq, 10), nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var changesResp struct {
		Items []struct {
			Pillar       string `json:"pillar"`
			ResourceType string `json:"resource_type"`
			ResourceID   string `json:"resource_id"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &changesResp); err != nil {
		t.Fatalf("decode sync changes: %v", err)
	}
	changedIDs := make(map[string]bool)
	for _, ch := range changesResp.Items {
		if ch.Pillar == "mail" && ch.ResourceType == "mail_account" {
			changedIDs[ch.ResourceID] = true
		}
	}
	for _, idVal := range wantReordered {
		if !changedIDs[idVal] {
			t.Fatalf("missing mail_account sync change for %s in %+v", idVal, changesResp.Items)
		}
	}

	// Identities listing follows the saved account order too.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/identities", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var identResp struct {
		Items []struct {
			AccountID string `json:"account_id"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &identResp); err != nil {
		t.Fatalf("decode identities: %v", err)
	}
	var identAccountIDs []string
	for _, item := range identResp.Items {
		identAccountIDs = append(identAccountIDs, item.AccountID)
	}
	if !slices.Equal(identAccountIDs, wantReordered) {
		t.Fatalf("identities account order = %v, want %v", identAccountIDs, wantReordered)
	}

	// Keyset pagination with limit=1 walks all 3 reordered accounts without skips or duplicates.
	var pagedIDs []string
	var after string
	for pageNum := 0; pageNum < 5; pageNum++ {
		path := mailAccountsPath + "?limit=1"
		if after != "" {
			path += "&after=" + after
		}
		resp, body = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		page := decodeIsolation[struct {
			Items      []mail.MailAccountResource `json:"items"`
			NextCursor *string                    `json:"next_cursor"`
			HasMore    bool                       `json:"has_more"`
		}](t, body)
		for _, item := range page.Items {
			pagedIDs = append(pagedIDs, item.ID)
		}
		if !page.HasMore {
			if page.NextCursor != nil {
				t.Fatalf("expected nil next_cursor on final page, got %q", *page.NextCursor)
			}
			break
		}
		if page.NextCursor == nil {
			t.Fatal("expected non-nil next_cursor when has_more=true")
		}
		after = *page.NextCursor
	}
	if !slices.Equal(pagedIDs, wantReordered) {
		t.Fatalf("paginated IDs = %v, want %v", pagedIDs, wantReordered)
	}

	// A newly added account is appended to the end of the saved order.
	fourth := makeAccount("Fourth", "fourth@example.test")
	wantWithFourth := []string{third.ID, first.ID, second.ID, fourth.ID}
	if got := listMailAccountIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, wantWithFourth) {
		t.Fatalf("order after adding fourth account = %v, want %v", got, wantWithFourth)
	}

	// Re-submitting the current order succeeds idempotently without bumping ETags.
	beforeETag := reorderResp.Items[0].ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/order", map[string]any{
		"account_ids": wantWithFourth,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	noopResp := decodeIsolation[mail.MailAccountOrderResponse](t, body)
	if noopResp.Items[0].ETag != beforeETag {
		t.Fatalf("no-op reorder changed ETag from %q to %q", beforeETag, noopResp.Items[0].ETag)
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
