package app_test

import (
	"context"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const adminSMTPPath = "/api/v1/admin/settings/smtp"

func init() {
	registerAdminContentCheck("admin_smtp_settings", func(t *testing.T, f adminContentFixture) []byte {
		return f.getAdmin(t, adminSMTPPath)
	})
}

func TestAdminSMTPSettingsStepUpEncryptionAuditAndTestEmail(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:       []string{"smtp.example.test"},
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	const (
		smtpUser     = "relay@example.test"
		smtpPassword = "super-secret-smtp-password-987"
	)
	if _, err := fake.AddAccount(smtpUser, smtpPassword); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	netOpt := testutil.WithProviderNetwork(fake.ProviderNetwork(true, "smtp.example.test"))
	f := newIsolationFixture(t, netOpt)
	headers := sameOriginHeaders(f.ti)
	if f.ti.Instance.Mailer() == nil {
		t.Fatal("expected shared Instance Mailer to be initialized")
	}

	// 1. Default state: unconfigured, unlocked, password never exposed.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSMTPPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	view := decodeIsolation[settings.SMTPSettingsView](t, body)
	if view.Configured || view.Host != "" || view.Port != 587 || view.Security != config.SMTPSecurityStartTLS ||
		view.PasswordSet || len(view.ManagedFields) != 0 {
		t.Fatalf("unexpected initial SMTP view: %+v", view)
	}

	// Sending a test email while unconfigured returns 422 smtp_not_configured.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSMTPPath+"/test", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "smtp_not_configured")

	// 2. Step-up Re-authentication is required to change SMTP settings.
	f.ti.Clock.Advance(auth.StepUpWindow + time.Minute)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":         "smtp.example.test",
		"port":         587,
		"security":     "starttls",
		"from_address": "outpost@example.test",
		"username":     smtpUser,
		"password":     smtpPassword,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "step_up_required")

	// Re-authenticate, then save STARTTLS settings.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":         "smtp.example.test",
		"port":         587,
		"security":     "starttls",
		"from_address": "outpost@example.test",
		"username":     smtpUser,
		"password":     smtpPassword,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), smtpPassword) {
		t.Fatal("PATCH SMTP response leaked password")
	}
	view = decodeIsolation[settings.SMTPSettingsView](t, body)
	if !view.Configured || !view.PasswordSet || view.Host != "smtp.example.test" || view.Port != 587 ||
		view.Security != config.SMTPSecurityStartTLS || view.Username != smtpUser || view.FromAddress != "outpost@example.test" {
		t.Fatalf("unexpected saved SMTP view: %+v", view)
	}

	// GET never returns the password either.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSMTPPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), smtpPassword) || strings.Contains(string(body), `"password"`) {
		t.Fatalf("GET SMTP response leaked password field or value: %s", body)
	}

	// Verify SQLite stores ciphertext (not plaintext) and logs never contain the password.
	var storedCipher string
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT value FROM instance_settings WHERE key = ?",
		config.SMTPPasswordKey,
	).Scan(&storedCipher); err != nil {
		t.Fatalf("read stored smtp.password: %v", err)
	}
	if storedCipher == "" || strings.Contains(storedCipher, smtpPassword) {
		t.Fatalf("stored smtp.password must be encrypted ciphertext, got %q", storedCipher)
	}
	if strings.Contains(f.ti.Logs.String(), smtpPassword) {
		t.Fatal("SMTP password appeared in structured logs")
	}

	// Verify an audit entry was written with host, port, and changed_fields, without leaking the password.
	var auditActorID, auditTargetType, auditMetadata string
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT actor_id, target_type, metadata_json FROM audit_logs WHERE action = 'admin.smtp_settings_updated' ORDER BY created_at DESC, id DESC LIMIT 1",
	).Scan(&auditActorID, &auditTargetType, &auditMetadata); err != nil {
		t.Fatalf("query smtp audit log: %v", err)
	}
	if auditActorID != f.admin.ID || auditTargetType != "instance" ||
		strings.Contains(auditMetadata, smtpPassword) ||
		!strings.Contains(auditMetadata, `"host":"smtp.example.test"`) ||
		!strings.Contains(auditMetadata, `"port":587`) ||
		!strings.Contains(auditMetadata, `"changed_fields"`) {
		t.Fatalf("unexpected audit entry: actor=%q target=%q meta=%s", auditActorID, auditTargetType, auditMetadata)
	}

	// 3. Send test email over STARTTLS and read what the fake server received.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSMTPPath+"/test", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes := decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if !testRes.OK || testRes.Recipient != f.admin.Email || !strings.HasPrefix(testRes.ServerResponse, "250") {
		t.Fatalf("unexpected STARTTLS test email result: %+v", testRes)
	}
	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	got := msgs[0]
	if !got.TLS || got.Username != smtpUser || got.From != "outpost@example.test" ||
		!slices.Equal(got.To, []string{f.admin.Email}) || !strings.Contains(string(got.Data), "outbound SMTP test email") {
		t.Fatalf("unexpected STARTTLS received message: %+v", got)
	}

	// 4. Switch to implicit TLS (port 465) and verify delivery.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"security": "tls",
		"port":     465,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSMTPPath+"/test", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes = decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if !testRes.OK || !strings.HasPrefix(testRes.ServerResponse, "250") {
		t.Fatalf("unexpected implicit TLS test email result: %+v", testRes)
	}
	msgs, err = fake.WaitSMTPMessages(t.Context(), 2)
	if err != nil {
		t.Fatal(err)
	}
	if !msgs[1].TLS || msgs[1].Username != smtpUser {
		t.Fatalf("expected implicit TLS message with auth, got %+v", msgs[1])
	}

	// 5. Mail server refusal (550) is reported back to the Admin.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "mailbox unavailable"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSMTPPath+"/test", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes = decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if testRes.OK || testRes.Recipient != f.admin.Email ||
		!strings.HasPrefix(testRes.ServerResponse, "550 ") ||
		!strings.Contains(testRes.ServerResponse, "mailbox unavailable") ||
		testRes.Error == "" {
		t.Fatalf("expected 550 refusal reported in test result, got %+v", testRes)
	}

	// 6. Changing or clearing SMTP host without explicitly replacing or clearing
	// a stored DB password is rejected (blocks both direct and two-step swaps).
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host": "other.example.test",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host": "",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// A 3,500-byte password (whose encrypted ciphertext exceeds 4,096 bytes) saves cleanly.
	longPass := strings.Repeat("p", 3500)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"password": longPass,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Reject non-loopback host for local_bridge and loopback IP for starttls.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"security": "local_bridge",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":     "127.0.0.1",
		"security": "starttls",
		"password": "",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// 7. Wrong password reports 535 refusal without leaking the password.
	const badPass = "wrong-smtp-pass-xyz"
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"password": badPass,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSMTPPath+"/test", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes = decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if testRes.OK || !strings.HasPrefix(testRes.ServerResponse, "535") || strings.Contains(string(body), badPass) {
		t.Fatalf("unexpected auth refusal response: %+v", testRes)
	}

	// Restore valid password and verify persistence across restart with the same DataDir.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"password": smtpPassword,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	if err := f.ti.Instance.Close(); err != nil {
		t.Fatalf("close instance before restart: %v", err)
	}
	restarted := testutil.NewTestInstance(t, netOpt, testutil.WithDataDir(f.ti.DataDir))
	adminCookie := loginAccount(t, restarted, f.admin.Email, isolationPassword)
	restartHeaders := sameOriginHeaders(restarted)

	resp, body = doJSONReq(t, restarted, http.MethodPost, adminSMTPPath+"/test", nil, adminCookie, restartHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes = decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if !testRes.OK || !strings.HasPrefix(testRes.ServerResponse, "250") {
		t.Fatalf("test email after restart failed: %+v", testRes)
	}
	if _, err := fake.WaitSMTPMessages(t.Context(), 3); err != nil {
		t.Fatal(err)
	}

	// 8. Switch to loopback-only plain mode with no username and cleared password.
	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatalf("split plain addr: %v", err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	resp, body = doJSONReq(t, restarted, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":     plainHost,
		"port":     plainPort,
		"security": "local_bridge",
		"username": "",
		"password": "",
	}, adminCookie, restartHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	view = decodeIsolation[settings.SMTPSettingsView](t, body)
	if !view.Configured || view.PasswordSet || view.Username != "" || view.Security != config.SMTPSecurityLocalBridge {
		t.Fatalf("unexpected local_bridge view: %+v", view)
	}

	resp, body = doJSONReq(t, restarted, http.MethodPost, adminSMTPPath+"/test", nil, adminCookie, restartHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes = decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if !testRes.OK || !strings.HasPrefix(testRes.ServerResponse, "250") {
		t.Fatalf("local_bridge no-auth test email failed: %+v", testRes)
	}
	msgs, err = fake.WaitSMTPMessages(t.Context(), 4)
	if err != nil {
		t.Fatal(err)
	}
	noAuthMsg := msgs[3]
	if noAuthMsg.TLS || noAuthMsg.Username != "" || noAuthMsg.From != "outpost@example.test" ||
		!slices.Equal(noAuthMsg.To, []string{f.admin.Email}) {
		t.Fatalf("unexpected unauthenticated local_bridge message: %+v", noAuthMsg)
	}

	// 9. ResetUnreadableOffline removes an unreadable stored SMTP password.
	resp, body = doJSONReq(t, restarted, http.MethodPatch, adminSMTPPath, map[string]any{
		"username": smtpUser,
		"password": smtpPassword,
	}, adminCookie, restartHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	recResult, err := crypto.ResetUnreadableOffline(t.Context(), restarted.DB, nil)
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}
	if !recResult.SMTPPassword {
		t.Fatalf("expected SMTPPassword=true in RecoveryResult, got %+v", recResult)
	}
	var remaining int
	if err := restarted.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT COUNT(*) FROM instance_settings WHERE key = ?",
		config.SMTPPasswordKey,
	).Scan(&remaining); err != nil {
		t.Fatalf("count smtp.password after reset: %v", err)
	}
	if remaining != 0 {
		t.Fatalf("expected smtp.password to be removed by ResetUnreadableOffline, found %d rows", remaining)
	}
}

func TestAdminSMTPManagedByConfigOverridesAndLocks(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"smtp.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	const (
		smtpUser = "config-user@example.test"
		smtpPass = "env-managed-secret-456"
	)
	if _, err := fake.AddAccount(smtpUser, smtpPass); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	f := newIsolationFixture(
		t,
		testutil.WithProviderNetwork(fake.ProviderNetwork(true, "smtp.example.test")),
		testutil.WithEnv(map[string]string{
			"OUTPOST_SMTP_HOST":     "smtp.example.test",
			"OUTPOST_SMTP_SECURITY": "starttls",
			"OUTPOST_SMTP_PASSWORD": smtpPass,
		}),
		testutil.WithTOMLBytes([]byte(`
[smtp]
port = 587
`)),
	)
	headers := sameOriginHeaders(f.ti)

	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSMTPPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), smtpPass) {
		t.Fatal("GET SMTP response leaked env password")
	}
	view := decodeIsolation[settings.SMTPSettingsView](t, body)
	if view.Configured || !view.PasswordSet || view.Host != "smtp.example.test" || view.FromAddress != "" {
		t.Fatalf("unexpected managed SMTP view: %+v", view)
	}
	for _, field := range []string{"host", "port", "security", "password"} {
		if !slices.Contains(view.ManagedFields, field) {
			t.Fatalf("expected %q in managed_fields %v", field, view.ManagedFields)
		}
	}
	if slices.Contains(view.ManagedFields, "username") || slices.Contains(view.ManagedFields, "from_address") {
		t.Fatalf("username and from_address should remain unlocked, got managed_fields %v", view.ManagedFields)
	}

	// Locked env fields refuse live edits with 409 managed_by_config.
	for _, patch := range []map[string]any{
		{"host": "other.example.test"},
		{"port": 465},
		{"security": "tls"},
		{"password": "override"},
	} {
		resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, patch, f.adminCookie, headers)
		assertAccountStatus(t, resp, body, http.StatusConflict, "managed_by_config")
	}

	// Updating an unrelated unlocked field (from_address) succeeds even while
	// env-managed password has no username yet.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"from_address": "notices@example.test",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Unlocked username can then be updated in SQLite and combines with env values.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"username": smtpUser,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminSMTPPath+"/test", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes := decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if !testRes.OK || !strings.HasPrefix(testRes.ServerResponse, "250") {
		t.Fatalf("test email with config-managed settings failed: %+v", testRes)
	}
	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if !msgs[0].TLS || msgs[0].Username != smtpUser || msgs[0].From != "notices@example.test" {
		t.Fatalf("unexpected received message: %+v", msgs[0])
	}
}

func TestAdminSMTPOutboundPolicyBlocksPrivateHostAndUntrustedCert(t *testing.T) {
	t.Parallel()

	// 1. DNS name resolving to a private RFC 1918 IP is blocked by outbound.Policy.
	privateNet := outbound.Network{
		LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			if strings.EqualFold(strings.TrimSuffix(host, "."), "relay.internal.example") {
				return []netip.Addr{netip.MustParseAddr("10.0.0.25")}, nil
			}
			return nil, context.DeadlineExceeded
		},
		Dial: func(context.Context, string, string) (net.Conn, error) {
			t.Fatal("outbound.Policy dialed a blocked private IP")
			return nil, nil
		},
	}
	fPrivate := newIsolationFixture(t, testutil.WithProviderNetwork(privateNet))
	headers := sameOriginHeaders(fPrivate.ti)

	resp, body := doJSONReq(t, fPrivate.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":         "relay.internal.example",
		"port":         587,
		"security":     "starttls",
		"from_address": "outpost@example.test",
	}, fPrivate.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, fPrivate.ti, http.MethodPost, adminSMTPPath+"/test", nil, fPrivate.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes := decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if testRes.OK || !strings.Contains(testRes.Error, "outbound policy") {
		t.Fatalf("expected outbound policy block, got %+v", testRes)
	}

	// 2. Untrusted TLS certificate is rejected.
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"smtp.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fUntrusted := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(false, "smtp.example.test")))
	untrustedHeaders := sameOriginHeaders(fUntrusted.ti)
	resp, body = doJSONReq(t, fUntrusted.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":         "smtp.example.test",
		"port":         465,
		"security":     "tls",
		"from_address": "outpost@example.test",
	}, fUntrusted.adminCookie, untrustedHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	resp, body = doJSONReq(t, fUntrusted.ti, http.MethodPost, adminSMTPPath+"/test", nil, fUntrusted.adminCookie, untrustedHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	testRes = decodeIsolation[httpapi.SMTPTestEmailResult](t, body)
	if testRes.OK || !strings.Contains(testRes.Error, "TLS certificate") {
		t.Fatalf("expected TLS verification failure, got %+v", testRes)
	}
}
