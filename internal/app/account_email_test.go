package app_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/quotedprintable"
	"net"
	"net/http"
	netmail "net/mail"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type inviteCreatedResp struct {
	auth.Invite
	ETag          string             `json:"etag"`
	URL           string             `json:"url"`
	EmailDelivery auth.EmailDelivery `json:"email_delivery"`
}

func configureAccountEmailSMTP(t *testing.T, f isolationFixture, host string, port int, security, username, password string) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":         host,
		"port":         port,
		"security":     security,
		"from_address": "outpost@example.test",
		"username":     username,
		"password":     password,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

func decodeSMTPBody(t *testing.T, raw []byte) (netmail.Header, string) {
	t.Helper()
	parsed, err := netmail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("parse SMTP message: %v\n%s", err, raw)
	}
	body, err := io.ReadAll(quotedprintable.NewReader(parsed.Body))
	if err != nil {
		t.Fatalf("decode quoted-printable body: %v", err)
	}
	return parsed.Header, string(body)
}

type accountEmailJobWatcher struct {
	ti      *testutil.TestInstance
	updates chan httpapi.AdminJobUpdatedEvent
	errCh   chan error
}

func newAccountEmailJobWatcher(t *testing.T, f isolationFixture) *accountEmailJobWatcher {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
	w := &accountEmailJobWatcher{
		ti:      f.ti,
		updates: make(chan httpapi.AdminJobUpdatedEvent, 128),
		errCh:   make(chan error, 1),
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				select {
				case w.errCh <- err:
				default:
				}
				return
			}
			if ev.Event != adminstream.EventJobUpdated {
				continue
			}
			var payload httpapi.AdminJobUpdatedEvent
			if json.Unmarshal([]byte(ev.Data), &payload) != nil {
				continue
			}
			select {
			case w.updates <- payload:
			case <-ctx.Done():
				return
			}
		}
	}()
	t.Cleanup(func() {
		cancel()
		_ = resp.Body.Close()
		<-done
	})
	return w
}

func (w *accountEmailJobWatcher) readJobRow(t *testing.T, jobID string) (status string, attempts int, payload string, lastError string) {
	t.Helper()
	var lastErrNull *string
	if err := w.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT status, attempts, payload_json, last_error FROM jobs WHERE id = ?",
		jobID,
	).Scan(&status, &attempts, &payload, &lastErrNull); err != nil {
		t.Fatalf("query job %s: %v", jobID, err)
	}
	if lastErrNull != nil {
		lastError = *lastErrNull
	}
	return status, attempts, payload, lastError
}

func (w *accountEmailJobWatcher) wait(t *testing.T, jobID, wantStatus string, minAttempts int) (status string, attempts int, payload string, lastError string) {
	t.Helper()
	status, attempts, payload, lastError = w.readJobRow(t, jobID)
	if status == wantStatus && attempts >= minAttempts {
		return status, attempts, payload, lastError
	}
	for {
		select {
		case ev := <-w.updates:
			if ev.Job.ID != jobID {
				continue
			}
			status, attempts, payload, lastError = w.readJobRow(t, jobID)
			if status == wantStatus && attempts >= minAttempts {
				return status, attempts, payload, lastError
			}
		case err := <-w.errCh:
			status, attempts, payload, lastError = w.readJobRow(t, jobID)
			if status == wantStatus && attempts >= minAttempts {
				return status, attempts, payload, lastError
			}
			t.Fatalf("admin SSE stream closed while waiting for job %s to reach status=%q attempts>=%d (got status=%q attempts=%d last_error=%q): %v",
				jobID, wantStatus, minAttempts, status, attempts, lastError, err)
		case <-t.Context().Done():
			status, attempts, payload, lastError = w.readJobRow(t, jobID)
			t.Fatalf("test context ended waiting for job %s to reach status=%q attempts>=%d (got status=%q attempts=%d last_error=%q): %v",
				jobID, wantStatus, minAttempts, status, attempts, lastError, t.Context().Err())
		}
	}
}

func latestAccountEmailJobID(t *testing.T, ti *testutil.TestInstance, kind string) string {
	t.Helper()
	var id string
	if err := ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT id FROM jobs WHERE kind = ? ORDER BY created_at DESC, id DESC LIMIT 1",
		kind,
	).Scan(&id); err != nil {
		t.Fatalf("query latest %s job: %v", kind, err)
	}
	return id
}

func countAccountEmailJobs(t *testing.T, ti *testutil.TestInstance, kind string) int {
	t.Helper()
	var n int
	if err := ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT COUNT(*) FROM jobs WHERE kind = ?",
		kind,
	).Scan(&n); err != nil {
		t.Fatalf("count %s jobs: %v", kind, err)
	}
	return n
}

func countAuditActionForTarget(t *testing.T, ti *testutil.TestInstance, action, targetType, targetID string) (int, string) {
	t.Helper()
	var n int
	if err := ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT COUNT(*) FROM audit_logs WHERE action = ? AND target_type = ? AND target_id = ?",
		action, targetType, targetID,
	).Scan(&n); err != nil {
		t.Fatalf("count audit %s for %s/%s: %v", action, targetType, targetID, err)
	}
	if n == 0 {
		return 0, ""
	}
	var meta string
	if err := ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT metadata_json FROM audit_logs WHERE action = ? AND target_type = ? AND target_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
		action, targetType, targetID,
	).Scan(&meta); err != nil {
		t.Fatalf("load audit metadata %s for %s/%s: %v", action, targetType, targetID, err)
	}
	return n, meta
}

func TestAccountEmailInviteRenewAndIdempotency(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"smtp.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	const (
		smtpUser = "relay@example.test"
		smtpPass = "account-email-secret-123"
	)
	if _, err := fake.AddAccount(smtpUser, smtpPass); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	f := newIsolationFixture(
		t,
		testutil.WithProviderNetwork(fake.ProviderNetwork(true, "smtp.example.test")),
		testutil.WithEnv(map[string]string{
			"OUTPOST_INSTANCE_NAME": "Northwind Outpost",
			"OUTPOST_PUBLIC_URL":    "https://outpost.example.test",
		}),
	)
	configureAccountEmailSMTP(t, f, "smtp.example.test", 587, "starttls", smtpUser, smtpPass)
	watcher := newAccountEmailJobWatcher(t, f)

	headers := sameOriginHeaders(f.ti)

	// 1. Create invite with Idempotency-Key (send_email omitted -> defaults to queued).
	headers["Idempotency-Key"] = "11111111-1111-4111-8111-111111111111"
	resp, firstRaw := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath, map[string]any{
		"email": "invitee1@example.test",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, firstRaw, http.StatusCreated, "")
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", resp.Header.Get("Cache-Control"))
	}
	first := decodeIsolation[inviteCreatedResp](t, firstRaw)
	if first.EmailDelivery.Status != auth.EmailDeliveryQueued || first.URL == "" {
		t.Fatalf("unexpected first invite response: %+v", first)
	}

	// Replaying the same Idempotency-Key returns the cached response and never double-enqueues.
	resp, replayRaw := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath, map[string]any{
		"email": "invitee1@example.test",
	}, f.adminCookie, headers)
	if resp.StatusCode != http.StatusCreated || !bytes.Equal(firstRaw, replayRaw) {
		t.Fatalf("idempotency replay status=%d equal=%v", resp.StatusCode, bytes.Equal(firstRaw, replayRaw))
	}
	if got := countAccountEmailJobs(t, f.ti, app.JobKindSendInviteEmail); got != 1 {
		t.Fatalf("expected 1 invite email job after replay, got %d", got)
	}

	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if !msgs[0].TLS || !slices.Equal(msgs[0].To, []string{"invitee1@example.test"}) {
		t.Fatalf("unexpected invite SMTP envelope: %+v", msgs[0])
	}
	hdr, body := decodeSMTPBody(t, msgs[0].Data)
	if hdr.Get("Auto-Submitted") != "auto-generated" || !strings.Contains(hdr.Get("Subject"), "Northwind Outpost") {
		t.Fatalf("unexpected invite headers: %+v", hdr)
	}
	if !strings.Contains(body, first.URL) || !strings.Contains(body, "Northwind Outpost") || !strings.Contains(body, "UTC") {
		t.Fatalf("unexpected invite body:\n%s", body)
	}
	job1ID := latestAccountEmailJobID(t, f.ti, app.JobKindSendInviteEmail)
	_, _, job1Payload, _ := watcher.wait(t, job1ID, "succeeded", 1)
	if job1Payload != "{}" {
		t.Fatalf("expected succeeded invite job payload to be cleared, got %q", job1Payload)
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.invite_email_sent", "invite", first.ID); n != 1 {
		t.Fatalf("expected 1 admin.invite_email_sent audit entry for %s, got %d", first.ID, n)
	}

	// 2. Create invite with send_email: false -> skipped, no email job queued.
	delete(headers, "Idempotency-Key")
	resp, skippedRaw := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath, map[string]any{
		"email":      "skipped@example.test",
		"send_email": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, skippedRaw, http.StatusCreated, "")
	skipped := decodeIsolation[inviteCreatedResp](t, skippedRaw)
	if skipped.EmailDelivery.Status != auth.EmailDeliverySkipped || skipped.URL == "" {
		t.Fatalf("unexpected skipped invite response: %+v", skipped)
	}
	if got := countAccountEmailJobs(t, f.ti, app.JobKindSendInviteEmail); got != 1 {
		t.Fatalf("expected no new invite email job when send_email=false, got %d", got)
	}

	// 3. Renew pending invite with Idempotency-Key -> revokes old row, creates fresh 72h invite, queues 1 email.
	headers["Idempotency-Key"] = "22222222-2222-4222-8222-222222222222"
	renewPath := adminInvitePath + "/" + first.ID + "/renew"
	resp, renewedRaw := doJSONReq(t, f.ti, http.MethodPost, renewPath, map[string]any{}, f.adminCookie, headers)
	assertAccountStatus(t, resp, renewedRaw, http.StatusCreated, "")
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("renew Cache-Control = %q, want no-store", resp.Header.Get("Cache-Control"))
	}
	renewed := decodeIsolation[inviteCreatedResp](t, renewedRaw)
	if renewed.ID == first.ID || renewed.URL == first.URL || renewed.Email != first.Email ||
		renewed.EmailDelivery.Status != auth.EmailDeliveryQueued {
		t.Fatalf("unexpected renewed invite: %+v (old=%+v)", renewed, first)
	}

	// Idempotency replay on renew returns identical response and never double-sends.
	resp, renewReplayRaw := doJSONReq(t, f.ti, http.MethodPost, renewPath, map[string]any{}, f.adminCookie, headers)
	if resp.StatusCode != http.StatusCreated || !bytes.Equal(renewedRaw, renewReplayRaw) {
		t.Fatalf("renew replay status=%d equal=%v", resp.StatusCode, bytes.Equal(renewedRaw, renewReplayRaw))
	}
	if got := countAccountEmailJobs(t, f.ti, app.JobKindSendInviteEmail); got != 2 {
		t.Fatalf("expected 2 total invite email jobs after renew replay, got %d", got)
	}

	// Old pending invite was revoked and can no longer be redeemed or renewed again.
	oldToken := linkToken(t, firstRaw, "https://outpost.example.test/invite")
	resp, regOld := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/register", map[string]string{
		"invite_token": oldToken,
		"username":     "invitee1old",
		"password":     "a long invite password",
	}, nil, nil)
	assertAccountStatus(t, resp, regOld, http.StatusUnprocessableEntity, "invalid_account_link")

	delete(headers, "Idempotency-Key")
	resp, revokedRenew := doJSONReq(t, f.ti, http.MethodPost, renewPath, map[string]any{}, f.adminCookie, headers)
	assertAccountStatus(t, resp, revokedRenew, http.StatusConflict, "invite_not_renewable")

	msgs, err = fake.WaitSMTPMessages(t.Context(), 2)
	if err != nil {
		t.Fatal(err)
	}
	_, renewedBody := decodeSMTPBody(t, msgs[1].Data)
	if !strings.Contains(renewedBody, renewed.URL) {
		t.Fatalf("renewed email body missing new URL %q:\n%s", renewed.URL, renewedBody)
	}
	job2ID := latestAccountEmailJobID(t, f.ti, app.JobKindSendInviteEmail)
	watcher.wait(t, job2ID, "succeeded", 1)
	if n, meta := countAuditActionForTarget(t, f.ti, "admin.invite_renewed", "invite", renewed.ID); n != 1 || !strings.Contains(meta, first.ID) {
		t.Fatalf("unexpected admin.invite_renewed audit entry: count=%d meta=%s", n, meta)
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.invite_email_sent", "invite", renewed.ID); n != 1 {
		t.Fatalf("expected admin.invite_email_sent for renewed invite %s, got %d", renewed.ID, n)
	}

	// 4. Redeem renewed invite, then renewing the used invite returns 409.
	newToken := linkToken(t, renewedRaw, "https://outpost.example.test/invite")
	resp, regNew := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/register", map[string]string{
		"invite_token": newToken,
		"username":     "invitee1",
		"password":     "a long invite password",
	}, nil, nil)
	assertAccountStatus(t, resp, regNew, http.StatusCreated, "")

	resp, usedRenew := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath+"/"+renewed.ID+"/renew", map[string]any{}, f.adminCookie, headers)
	assertAccountStatus(t, resp, usedRenew, http.StatusConflict, "invite_not_renewable")

	// 5. Renew an expired invite -> creates fresh 72h invite, leaves expired row unrevoked as history,
	//    and refuses a second renew while the replacement pending invite is active.
	f.ti.Clock.Advance(72*time.Hour + time.Minute)
	resp, expRenewRaw := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath+"/"+skipped.ID+"/renew", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, expRenewRaw, http.StatusCreated, "")
	expRenew := decodeIsolation[inviteCreatedResp](t, expRenewRaw)
	if expRenew.Email != skipped.Email || expRenew.EmailDelivery.Status != auth.EmailDeliveryQueued {
		t.Fatalf("unexpected expired-invite renewal: %+v", expRenew)
	}
	resp, dupExpRenew := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath+"/"+skipped.ID+"/renew", nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, dupExpRenew, http.StatusConflict, "invite_not_renewable")

	var oldRevokedAt *string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), "SELECT revoked_at FROM invites WHERE id = ?", skipped.ID).Scan(&oldRevokedAt); err != nil {
		t.Fatal(err)
	}
	if oldRevokedAt != nil {
		t.Fatalf("expected expired invite %s to remain unrevoked history, got revoked_at=%q", skipped.ID, *oldRevokedAt)
	}
	msgs, err = fake.WaitSMTPMessages(t.Context(), 3)
	if err != nil {
		t.Fatal(err)
	}
	_, expBody := decodeSMTPBody(t, msgs[2].Data)
	if !strings.Contains(expBody, expRenew.URL) {
		t.Fatalf("expired-renewal email missing URL %q:\n%s", expRenew.URL, expBody)
	}
	expToken := linkToken(t, expRenewRaw, "https://outpost.example.test/invite")
	resp, regExp := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/register", map[string]string{
		"invite_token": expToken,
		"username":     "skippeduser",
		"password":     "a long invite password",
	}, nil, nil)
	assertAccountStatus(t, resp, regExp, http.StatusCreated, "")
}

func TestAccountEmailPasswordAndTOTPResetLinks(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"smtp.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	const (
		smtpUser = "relay@example.test"
		smtpPass = "reset-email-secret-456"
	)
	if _, err := fake.AddAccount(smtpUser, smtpPass); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	f := newIsolationFixture(
		t,
		testutil.WithProviderNetwork(fake.ProviderNetwork(true, "smtp.example.test")),
		testutil.WithEnv(map[string]string{
			"OUTPOST_INSTANCE_NAME": "Northwind Outpost",
			"OUTPOST_PUBLIC_URL":    "https://outpost.example.test",
		}),
	)
	configureAccountEmailSMTP(t, f, "smtp.example.test", 587, "starttls", smtpUser, smtpPass)
	watcher := newAccountEmailJobWatcher(t, f)
	headers := sameOriginHeaders(f.ti)
	resetPath := adminUserPath + "/" + f.alice.ID + "/reset-links"

	// 1. Password reset link with send_email omitted -> defaults to queued.
	resp, pwRaw := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "password"}, f.adminCookie, headers)
	assertAccountStatus(t, resp, pwRaw, http.StatusCreated, "")
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", resp.Header.Get("Cache-Control"))
	}
	pwLink := decodeIsolation[auth.ResetLink](t, pwRaw)
	if pwLink.EmailDelivery.Status != auth.EmailDeliveryQueued || pwLink.URL == "" {
		t.Fatalf("unexpected password reset response: %+v", pwLink)
	}

	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if !msgs[0].TLS || !slices.Equal(msgs[0].To, []string{f.alice.Email}) {
		t.Fatalf("unexpected password reset envelope: %+v", msgs[0])
	}
	hdr, body := decodeSMTPBody(t, msgs[0].Data)
	if hdr.Get("Auto-Submitted") != "auto-generated" || !strings.Contains(hdr.Get("Subject"), "password") {
		t.Fatalf("unexpected password reset headers: %+v", hdr)
	}
	if !strings.Contains(body, pwLink.URL) || !strings.Contains(body, "Northwind Outpost") || !strings.Contains(body, "UTC") {
		t.Fatalf("unexpected password reset body:\n%s", body)
	}
	pwJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendPasswordResetEmail)
	_, _, pwPayload, _ := watcher.wait(t, pwJobID, "succeeded", 1)
	if pwPayload != "{}" {
		t.Fatalf("expected succeeded password reset job payload to be cleared, got %q", pwPayload)
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.password_reset_email_sent", "user", f.alice.ID); n != 1 {
		t.Fatalf("expected 1 admin.password_reset_email_sent audit entry, got %d", n)
	}

	// 2. Password reset link with send_email: false -> skipped, no job queued.
	resp, skipRaw := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "password", "send_email": false}, f.adminCookie, headers)
	assertAccountStatus(t, resp, skipRaw, http.StatusCreated, "")
	skipLink := decodeIsolation[auth.ResetLink](t, skipRaw)
	if skipLink.EmailDelivery.Status != auth.EmailDeliverySkipped {
		t.Fatalf("expected skipped delivery, got %+v", skipLink)
	}
	if got := countAccountEmailJobs(t, f.ti, app.JobKindSendPasswordResetEmail); got != 1 {
		t.Fatalf("expected 1 password reset job after skipped link, got %d", got)
	}

	// 3. TOTP reset link with send_email: true -> queued and delivered.
	resp, totpRaw := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "totp", "send_email": true}, f.adminCookie, headers)
	assertAccountStatus(t, resp, totpRaw, http.StatusCreated, "")
	totpLink := decodeIsolation[auth.ResetLink](t, totpRaw)
	if totpLink.EmailDelivery.Status != auth.EmailDeliveryQueued || totpLink.URL == "" {
		t.Fatalf("unexpected totp reset response: %+v", totpLink)
	}

	msgs, err = fake.WaitSMTPMessages(t.Context(), 2)
	if err != nil {
		t.Fatal(err)
	}
	hdr, body = decodeSMTPBody(t, msgs[1].Data)
	if !strings.Contains(hdr.Get("Subject"), "two-step verification") || !strings.Contains(body, totpLink.URL) {
		t.Fatalf("unexpected totp reset email: hdr=%+v\nbody=%s", hdr, body)
	}
	totpJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendTOTPResetEmail)
	watcher.wait(t, totpJobID, "succeeded", 1)
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.totp_reset_email_sent", "user", f.alice.ID); n != 1 {
		t.Fatalf("expected 1 admin.totp_reset_email_sent audit entry, got %d", n)
	}
}

func TestAccountEmailPayloadEncryptedAndPreSendSkipsStaleLinks(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	f := newIsolationFixture(
		t,
		testutil.WithJobBaseBackoff(time.Second),
		testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
		}),
	)
	configureAccountEmailSMTP(t, f, plainHost, plainPort, "local_bridge", "", "")
	watcher := newAccountEmailJobWatcher(t, f)
	headers := sameOriginHeaders(f.ti)

	// 1. Revoked invite skipped by worker + raw token/email never stored in plaintext in jobs.payload_json.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "try again later"})
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath, map[string]any{
		"email": "revoked-before-send@example.test",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	revokedInvite := decodeIsolation[inviteCreatedResp](t, raw)
	revokedToken := linkToken(t, raw, "https://outpost.example.test/invite")

	jobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendInviteEmail)
	_, _, storedPayload, _ := watcher.wait(t, jobID, "queued", 1)
	for _, secret := range []string{revokedToken, revokedInvite.URL, revokedInvite.Email} {
		if strings.Contains(storedPayload, secret) {
			t.Fatalf("jobs.payload_json leaked %q in plaintext: %s", secret, storedPayload)
		}
	}

	resp, delBody := doJSONReq(t, f.ti, http.MethodDelete, adminInvitePath+"/"+revokedInvite.ID, nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, delBody, http.StatusNoContent, "")

	f.ti.Clock.Advance(time.Minute)
	_, _, clearedPayload, _ := watcher.wait(t, jobID, "succeeded", 2)
	if clearedPayload != "{}" {
		t.Fatalf("expected skipped no-op job to clear payload_json, got %q", clearedPayload)
	}
	if len(fake.SMTPMessages()) != 0 {
		t.Fatalf("expected 0 SMTP messages for revoked invite, got %d", len(fake.SMTPMessages()))
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.invite_email_sent", "invite", revokedInvite.ID); n != 0 {
		t.Fatalf("expected 0 sent audits for revoked invite, got %d", n)
	}

	// 2. Expired invite skipped by worker when clock passes 72h before next attempt.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "try again later"})
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, adminInvitePath, map[string]any{
		"email": "expired-before-send@example.test",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	expInvite := decodeIsolation[inviteCreatedResp](t, raw)
	expJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendInviteEmail)
	watcher.wait(t, expJobID, "queued", 1)

	f.ti.Clock.Advance(73 * time.Hour)
	watcher.wait(t, expJobID, "succeeded", 2)
	if len(fake.SMTPMessages()) != 0 {
		t.Fatalf("expected 0 SMTP messages for expired invite, got %d", len(fake.SMTPMessages()))
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.invite_email_sent", "invite", expInvite.ID); n != 0 {
		t.Fatalf("expected 0 sent audits for expired invite, got %d", n)
	}

	// 3. Replaced password reset link (id mismatch) skipped by worker + payload encrypted.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resetPath := adminUserPath + "/" + f.alice.ID + "/reset-links"
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "try again later"})
	resp, pwRaw := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "password"}, f.adminCookie, headers)
	assertAccountStatus(t, resp, pwRaw, http.StatusCreated, "")
	pwLink := decodeIsolation[auth.ResetLink](t, pwRaw)
	pwToken := linkToken(t, pwRaw, "https://outpost.example.test/reset/password")

	pwJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendPasswordResetEmail)
	_, _, pwStoredPayload, _ := watcher.wait(t, pwJobID, "queued", 1)
	for _, secret := range []string{pwToken, pwLink.URL, f.alice.Email} {
		if strings.Contains(pwStoredPayload, secret) {
			t.Fatalf("reset job payload_json leaked %q in plaintext: %s", secret, pwStoredPayload)
		}
	}

	// Replace the reset link with a newer one (skipping email on the replacement).
	resp, pwRaw2 := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "password", "send_email": false}, f.adminCookie, headers)
	assertAccountStatus(t, resp, pwRaw2, http.StatusCreated, "")

	f.ti.Clock.Advance(time.Minute)
	watcher.wait(t, pwJobID, "succeeded", 2)
	if len(fake.SMTPMessages()) != 0 {
		t.Fatalf("expected 0 SMTP messages for replaced password reset link, got %d", len(fake.SMTPMessages()))
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.password_reset_email_sent", "user", f.alice.ID); n != 0 {
		t.Fatalf("expected 0 sent audits for replaced reset link, got %d", n)
	}

	// 4. Expired TOTP reset link skipped by worker when clock passes 1h.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "try again later"})
	resp, totpRaw := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "totp"}, f.adminCookie, headers)
	assertAccountStatus(t, resp, totpRaw, http.StatusCreated, "")
	totpJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendTOTPResetEmail)
	watcher.wait(t, totpJobID, "queued", 1)

	f.ti.Clock.Advance(61 * time.Minute)
	watcher.wait(t, totpJobID, "succeeded", 2)
	if len(fake.SMTPMessages()) != 0 {
		t.Fatalf("expected 0 SMTP messages for expired TOTP reset link, got %d", len(fake.SMTPMessages()))
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.totp_reset_email_sent", "user", f.alice.ID); n != 0 {
		t.Fatalf("expected 0 sent audits for expired TOTP reset link, got %d", n)
	}

	// 5. SMTP turned off after job was queued -> worker succeeds as a no-op with no email sent.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "try again later"})
	resp, smtpOffRaw := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath, map[string]any{
		"email": "smtp-off-before-send@example.test",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, smtpOffRaw, http.StatusCreated, "")
	smtpOffInvite := decodeIsolation[inviteCreatedResp](t, smtpOffRaw)
	smtpOffJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendInviteEmail)
	watcher.wait(t, smtpOffJobID, "queued", 1)

	resp, clearSMTPBody := doJSONReq(t, f.ti, http.MethodPatch, adminSMTPPath, map[string]any{
		"host":         "",
		"from_address": "",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, clearSMTPBody, http.StatusOK, "")

	f.ti.Clock.Advance(time.Minute)
	_, _, clearedSMTPPayload, _ := watcher.wait(t, smtpOffJobID, "succeeded", 2)
	if clearedSMTPPayload != "{}" {
		t.Fatalf("expected smtp-off no-op job to clear payload_json, got %q", clearedSMTPPayload)
	}
	if len(fake.SMTPMessages()) != 0 {
		t.Fatalf("expected 0 SMTP messages when SMTP was turned off before retry, got %d", len(fake.SMTPMessages()))
	}
	if n, _ := countAuditActionForTarget(t, f.ti, "admin.invite_email_sent", "invite", smtpOffInvite.ID); n != 0 {
		t.Fatalf("expected 0 sent audits when SMTP was turned off, got %d", n)
	}
}

func TestAccountEmailFailureAuditsAndCopyableURLStillWorks(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	f := newIsolationFixture(
		t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
		}),
	)
	configureAccountEmailSMTP(t, f, plainHost, plainPort, "local_bridge", "", "")
	watcher := newAccountEmailJobWatcher(t, f)
	headers := sameOriginHeaders(f.ti)

	// 1. Invite email fails with permanent 550 -> admin.invite_email_failed recorded, payload cleared, copyable URL still works.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "mailbox unavailable"})
	resp, invRaw := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath, map[string]any{
		"email": "bounced-invite@example.test",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, invRaw, http.StatusCreated, "")
	inv := decodeIsolation[inviteCreatedResp](t, invRaw)
	invToken := linkToken(t, invRaw, "https://outpost.example.test/invite")

	invJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendInviteEmail)
	_, attempts, failedPayload, lastErr := watcher.wait(t, invJobID, "failed", 1)
	if attempts != 1 || !strings.Contains(lastErr, "550") {
		t.Fatalf("expected permanent 550 failure on attempt 1, got attempts=%d last_error=%q", attempts, lastErr)
	}
	if failedPayload != "{}" {
		t.Fatalf("expected failed invite job payload to be cleared, got %q", failedPayload)
	}
	n, meta := countAuditActionForTarget(t, f.ti, "admin.invite_email_failed", "invite", inv.ID)
	if n != 1 || strings.Contains(meta, invToken) || strings.Contains(meta, inv.URL) {
		t.Fatalf("unexpected invite failure audit: count=%d meta=%s", n, meta)
	}

	// Copyable invite URL still registers the user cleanly.
	resp, regRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/register", map[string]string{
		"invite_token": invToken,
		"username":     "bounceduser",
		"password":     "initial long password",
	}, nil, nil)
	assertAccountStatus(t, resp, regRaw, http.StatusCreated, "")
	var createdUser auth.User
	if err := json.Unmarshal(regRaw, &createdUser); err != nil {
		t.Fatal(err)
	}

	// 2. Password reset email fails with permanent 550 -> admin.password_reset_email_failed recorded, copyable URL still works.
	resetPath := adminUserPath + "/" + createdUser.ID + "/reset-links"
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "mailbox unavailable"})
	resp, pwRaw := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "password"}, f.adminCookie, headers)
	assertAccountStatus(t, resp, pwRaw, http.StatusCreated, "")
	pwToken := linkToken(t, pwRaw, "https://outpost.example.test/reset/password")

	pwJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendPasswordResetEmail)
	_, _, pwFailedPayload, _ := watcher.wait(t, pwJobID, "failed", 1)
	if pwFailedPayload != "{}" {
		t.Fatalf("expected failed password reset job payload to be cleared, got %q", pwFailedPayload)
	}
	n, meta = countAuditActionForTarget(t, f.ti, "admin.password_reset_email_failed", "user", createdUser.ID)
	if n != 1 || strings.Contains(meta, pwToken) {
		t.Fatalf("unexpected password reset failure audit: count=%d meta=%s", n, meta)
	}

	resp, redeemRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    pwToken,
		"password": "replacement long password",
	}, nil, nil)
	assertAccountStatus(t, resp, redeemRaw, http.StatusNoContent, "")

	// 3. TOTP reset email fails with permanent 550 -> admin.totp_reset_email_failed recorded, copyable URL still works.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "mailbox unavailable"})
	resp, totpRaw := doJSONReq(t, f.ti, http.MethodPost, resetPath, map[string]any{"kind": "totp"}, f.adminCookie, headers)
	assertAccountStatus(t, resp, totpRaw, http.StatusCreated, "")
	totpToken := linkToken(t, totpRaw, "https://outpost.example.test/reset/totp")

	totpJobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendTOTPResetEmail)
	_, _, totpFailedPayload, _ := watcher.wait(t, totpJobID, "failed", 1)
	if totpFailedPayload != "{}" {
		t.Fatalf("expected failed totp reset job payload to be cleared, got %q", totpFailedPayload)
	}
	n, meta = countAuditActionForTarget(t, f.ti, "admin.totp_reset_email_failed", "user", createdUser.ID)
	if n != 1 || strings.Contains(meta, totpToken) {
		t.Fatalf("unexpected totp reset failure audit: count=%d meta=%s", n, meta)
	}

	resp, redeemTOTPRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/totp", map[string]string{
		"token": totpToken,
	}, nil, nil)
	assertAccountStatus(t, resp, redeemTOTPRaw, http.StatusNoContent, "")

	// 4. Deleting the user cleans up their Workspace-scoped failed reset-link email jobs.
	resp, delUserRaw := doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+createdUser.ID, nil, f.adminCookie, headers)
	assertAccountStatus(t, resp, delUserRaw, http.StatusNoContent, "")
	var remaining int
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT COUNT(*) FROM jobs WHERE id IN (?, ?)",
		pwJobID, totpJobID,
	).Scan(&remaining); err != nil {
		t.Fatal(err)
	}
	if remaining != 0 {
		t.Fatalf("expected deleted user's reset-link email jobs to be removed, found %d", remaining)
	}
}

const passwordResetRequestPath = "/api/v1/auth/password-reset/request"

func extractResetTokenFromEmailBody(t *testing.T, body, linkPrefix string) string {
	t.Helper()
	prefix := linkPrefix + "#token="
	_, rest, ok := strings.Cut(body, prefix)
	if !ok {
		t.Fatalf("reset email body missing link prefix %q:\n%s", prefix, body)
	}
	token := strings.Fields(rest)[0]
	if token == "" {
		t.Fatalf("reset email body had empty token after %q:\n%s", prefix, body)
	}
	return token
}

func TestAccountEmailForgotPasswordCapabilityAndUniformResponse(t *testing.T) {
	t.Parallel()

	// 1. Uninitialized Instance: forgot_password_enabled is false and request returns 403.
	uninit := testutil.NewTestInstance(t)
	resp, metaRaw := doJSONReq(t, uninit, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, resp, metaRaw, http.StatusOK, "")
	var meta httpapi.MetaResponseBody
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		t.Fatalf("decode uninit meta: %v", err)
	}
	if meta.ForgotPasswordEnabled {
		t.Fatalf("expected forgot_password_enabled=false on uninitialized instance, got true")
	}
	resp, body := doJSONReq(t, uninit, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": "someone@example.test",
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "password_reset_disabled")

	// 2. Initialized Instance without SMTP: forgot_password_enabled is false and request returns 403.
	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	f := newIsolationFixture(
		t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_INSTANCE_NAME": "Northwind Outpost",
			"OUTPOST_PUBLIC_URL":    "https://outpost.example.test",
		}),
	)

	resp, metaRaw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, resp, metaRaw, http.StatusOK, "")
	meta = httpapi.MetaResponseBody{}
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		t.Fatalf("decode meta before smtp: %v", err)
	}
	if meta.ForgotPasswordEnabled {
		t.Fatalf("expected forgot_password_enabled=false when SMTP is unconfigured")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": f.alice.Email,
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "password_reset_disabled")

	// 3. Configure SMTP -> forgot_password_enabled becomes true without exposing raw SMTP config.
	configureAccountEmailSMTP(t, f, plainHost, plainPort, "local_bridge", "", "")
	resp, metaRaw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, resp, metaRaw, http.StatusOK, "")
	meta = httpapi.MetaResponseBody{}
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		t.Fatalf("decode meta after smtp: %v", err)
	}
	if !meta.ForgotPasswordEnabled {
		t.Fatalf("expected forgot_password_enabled=true when built-in login and SMTP are enabled")
	}
	for _, secret := range []string{"outpost@example.test", "local_bridge", plainHost, strconv.Itoa(plainPort)} {
		if strings.Contains(string(metaRaw), secret) {
			t.Fatalf("GET /api/v1/meta exposed raw SMTP detail %q: %s", secret, metaRaw)
		}
	}

	// 4. Built-in login disabled (oidc_only) -> forgot_password_enabled becomes false and request returns 403.
	if err := f.ti.DB.SetOperationalSetting(t.Context(), "auth.oidc_issuer", "https://idp.example.test"); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.DB.SetOperationalSetting(t.Context(), "auth.oidc_client_id", "outpost-client"); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.DB.SetOperationalSetting(t.Context(), "auth.oidc_client_secret", "outpost-secret"); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.DB.SetOperationalSetting(t.Context(), "auth.login_mode", "oidc_only"); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.Instance.ReloadConfig(t.Context()); err != nil {
		t.Fatalf("ReloadConfig(oidc_only): %v", err)
	}
	resp, metaRaw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, resp, metaRaw, http.StatusOK, "")
	meta = httpapi.MetaResponseBody{}
	if err := json.Unmarshal(metaRaw, &meta); err != nil {
		t.Fatalf("decode meta oidc_only: %v", err)
	}
	if meta.ForgotPasswordEnabled {
		t.Fatalf("expected forgot_password_enabled=false under oidc_only")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": f.alice.Email,
	}, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusForbidden, "password_reset_disabled")

	// Restore built_in login mode.
	if err := f.ti.DB.SetOperationalSetting(t.Context(), "auth.login_mode", "built_in"); err != nil {
		t.Fatal(err)
	}
	if err := f.ti.Instance.ReloadConfig(t.Context()); err != nil {
		t.Fatalf("ReloadConfig(built_in): %v", err)
	}

	// 5. Uniform 202 Accepted response for unknown, suspended, OIDC-only, and active local-password accounts.
	watcher := newAccountEmailJobWatcher(t, f)
	headers := sameOriginHeaders(f.ti)

	suspendedUser := f.createUser(t, "suspended-reset")
	resp, suspRaw := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+suspendedUser.ID, map[string]any{
		"status": "suspended",
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, suspRaw, http.StatusOK, "")

	oidcOnlyUser := f.createUser(t, "oidc-only-reset")
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE users SET password_hash = NULL WHERE id = ?`, oidcOnlyUser.ID); err != nil {
		t.Fatalf("clear password_hash for OIDC-only user: %v", err)
	}

	wantBody := map[string]string{"message": auth.PasswordResetRequestMessage}
	for _, tc := range []struct {
		name  string
		email string
	}{
		{"unknown", "nobody@example.test"},
		{"suspended", suspendedUser.Email},
		{"oidc_only", oidcOnlyUser.Email},
	} {
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
			"email": tc.email,
		}, nil, nil)
		assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
		var got map[string]string
		if err := json.Unmarshal(raw, &got); err != nil {
			t.Fatalf("%s: decode 202 body: %v", tc.name, err)
		}
		if got["message"] != wantBody["message"] {
			t.Fatalf("%s: message = %q, want %q", tc.name, got["message"], wantBody["message"])
		}
	}
	if got := countAccountEmailJobs(t, f.ti, app.JobKindSendPasswordResetEmail); got != 0 {
		t.Fatalf("expected 0 password reset email jobs for non-eligible accounts, got %d", got)
	}
	if len(fake.SMTPMessages()) != 0 {
		t.Fatalf("expected 0 SMTP messages for non-eligible accounts, got %d", len(fake.SMTPMessages()))
	}

	// Active local-password user (case-insensitive email): 202, job queued, audit logged, email delivered & redeemable.
	resp, activeRaw := doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": strings.ToUpper(f.alice.Email),
	}, nil, nil)
	assertAccountStatus(t, resp, activeRaw, http.StatusAccepted, "")
	var activeResp map[string]string
	if err := json.Unmarshal(activeRaw, &activeResp); err != nil {
		t.Fatalf("decode active 202 body: %v", err)
	}
	if activeResp["message"] != wantBody["message"] {
		t.Fatalf("active message = %q, want %q", activeResp["message"], wantBody["message"])
	}
	if n, metaJSON := countAuditActionForTarget(t, f.ti, "auth.password_reset_requested", "user", f.alice.ID); n != 1 || !strings.Contains(metaJSON, `"self"`) {
		t.Fatalf("unexpected auth.password_reset_requested audit: count=%d meta=%s", n, metaJSON)
	}

	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(msgs[0].To, []string{f.alice.Email}) {
		t.Fatalf("unexpected SMTP recipient: %+v", msgs[0].To)
	}
	_, emailBody := decodeSMTPBody(t, msgs[0].Data)
	if !strings.Contains(emailBody, "Someone requested a password reset") || strings.Contains(strings.ToLower(emailBody), "administrator") {
		t.Fatalf("expected self-service forgot-password body without administrator attribution, got:\n%s", emailBody)
	}
	token := extractResetTokenFromEmailBody(t, emailBody, "https://outpost.example.test/reset/password")

	jobID := latestAccountEmailJobID(t, f.ti, app.JobKindSendPasswordResetEmail)
	_, _, jobPayload, _ := watcher.wait(t, jobID, "succeeded", 1)
	if jobPayload != "{}" {
		t.Fatalf("expected succeeded self-service reset job payload cleared, got %q", jobPayload)
	}

	// Redeem the emailed link and confirm the new password works while the old one fails.
	const newPassword = "new self-service password 123"
	resp, redeemRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    token,
		"password": newPassword,
	}, nil, nil)
	assertAccountStatus(t, resp, redeemRaw, http.StatusNoContent, "")

	resp, oldLoginRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"identifier": f.alice.Email,
		"password":   isolationPassword,
	}, nil, nil)
	assertAccountStatus(t, resp, oldLoginRaw, http.StatusUnauthorized, "invalid_credentials")

	resp, newLoginRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/login", map[string]string{
		"identifier": f.alice.Email,
		"password":   newPassword,
	}, nil, nil)
	assertAccountStatus(t, resp, newLoginRaw, http.StatusOK, "")
}

func TestAccountEmailForgotPasswordDoesNotOverwriteAdminResetLink(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	f := newIsolationFixture(
		t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
		}),
	)
	configureAccountEmailSMTP(t, f, plainHost, plainPort, "local_bridge", "", "")
	headers := sameOriginHeaders(f.ti)
	adminResetPath := adminUserPath + "/" + f.alice.ID + "/reset-links"

	// 1. Admin issues a password reset link (source='admin').
	resp, adminRaw := doJSONReq(t, f.ti, http.MethodPost, adminResetPath, map[string]any{
		"kind":       "password",
		"send_email": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, adminRaw, http.StatusCreated, "")
	adminToken := linkToken(t, adminRaw, "https://outpost.example.test/reset/password")

	// 2. Self-service forgot-password requests insert/replace source='self' without disturbing source='admin'.
	resp, reqRaw := doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": f.alice.Email,
	}, nil, nil)
	assertAccountStatus(t, resp, reqRaw, http.StatusAccepted, "")
	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	_, selfBody := decodeSMTPBody(t, msgs[0].Data)
	selfToken := extractResetTokenFromEmailBody(t, selfBody, "https://outpost.example.test/reset/password")
	if selfToken == adminToken {
		t.Fatalf("expected distinct self-service and admin reset tokens")
	}

	var sourceCount int
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		`SELECT COUNT(*) FROM user_reset_links WHERE user_id = ? AND kind = 'password'`,
		f.alice.ID,
	).Scan(&sourceCount); err != nil {
		t.Fatal(err)
	}
	if sourceCount != 2 {
		t.Fatalf("expected 2 isolated password reset links (admin + self), got %d", sourceCount)
	}

	// 3. Admin link still redeems cleanly and revokes BOTH links on redemption.
	resp, redeemAdminRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    adminToken,
		"password": "admin redeemed password 1",
	}, nil, nil)
	assertAccountStatus(t, resp, redeemAdminRaw, http.StatusNoContent, "")

	resp, redeemSelfAfterRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    selfToken,
		"password": "should fail after admin redeem",
	}, nil, nil)
	assertAccountStatus(t, resp, redeemSelfAfterRaw, http.StatusUnprocessableEntity, "invalid_account_link")

	// 4. Reverse direction: redeeming a self-service link also revokes any active Admin link.
	resp, adminRaw2 := doJSONReq(t, f.ti, http.MethodPost, adminResetPath, map[string]any{
		"kind":       "password",
		"send_email": false,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, adminRaw2, http.StatusCreated, "")
	adminToken2 := linkToken(t, adminRaw2, "https://outpost.example.test/reset/password")

	resp, reqRaw2 := doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": f.alice.Email,
	}, nil, nil)
	assertAccountStatus(t, resp, reqRaw2, http.StatusAccepted, "")
	msgs, err = fake.WaitSMTPMessages(t.Context(), 2)
	if err != nil {
		t.Fatal(err)
	}
	_, selfBody2 := decodeSMTPBody(t, msgs[1].Data)
	selfToken2 := extractResetTokenFromEmailBody(t, selfBody2, "https://outpost.example.test/reset/password")

	resp, redeemSelfRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    selfToken2,
		"password": "self redeemed password 2",
	}, nil, nil)
	assertAccountStatus(t, resp, redeemSelfRaw, http.StatusNoContent, "")

	resp, redeemAdminAfterRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    adminToken2,
		"password": "should fail after self redeem",
	}, nil, nil)
	assertAccountStatus(t, resp, redeemAdminAfterRaw, http.StatusUnprocessableEntity, "invalid_account_link")
}

func TestAccountEmailPasswordResetRateLimits(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	f := newIsolationFixture(
		t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_PUBLIC_URL":      "https://outpost.example.test",
			"OUTPOST_TRUSTED_PROXIES": "127.0.0.1/32",
		}),
	)
	configureAccountEmailSMTP(t, f, plainHost, plainPort, "local_bridge", "", "")

	assertRateLimited := func(t *testing.T, resp *http.Response, body []byte) {
		t.Helper()
		assertAccountStatus(t, resp, body, http.StatusTooManyRequests, "rate_limited")
		retryAfter, convErr := strconv.Atoi(resp.Header.Get("Retry-After"))
		if convErr != nil || retryAfter < 1 {
			t.Fatalf("expected positive integer Retry-After header, got %q (err=%v)", resp.Header.Get("Retry-After"), convErr)
		}
	}

	// 1. Per-(clientIP, normalizedEmail): 3 / 15m allowed, 4th -> 429 + Retry-After.
	for i := 0; i < 3; i++ {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
			"email": "ratelimit-target@example.test",
		}, nil, map[string]string{"X-Forwarded-For": "198.51.100.1"})
		assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": "RATELIMIT-TARGET@example.test",
	}, nil, map[string]string{"X-Forwarded-For": "198.51.100.1"})
	assertRateLimited(t, resp, body)

	// 2. Per-normalizedEmail across IPs: 2 more from second IP reach 5 total; 6th from third IP -> 429.
	for i := 0; i < 2; i++ {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
			"email": "ratelimit-target@example.test",
		}, nil, map[string]string{"X-Forwarded-For": "198.51.100.2"})
		assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": "ratelimit-target@example.test",
	}, nil, map[string]string{"X-Forwarded-For": "198.51.100.3"})
	assertRateLimited(t, resp, body)

	// 3. Per-clientIP across distinct emails: 10 / 15m allowed, 11th -> 429.
	for i := 0; i < 10; i++ {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
			"email": "ip-burst-" + strconv.Itoa(i) + "@example.test",
		}, nil, map[string]string{"X-Forwarded-For": "198.51.100.10"})
		assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": "ip-burst-overflow@example.test",
	}, nil, map[string]string{"X-Forwarded-For": "198.51.100.10"})
	assertRateLimited(t, resp, body)

	// 4. POST /api/v1/auth/reset/{kind}: per-clientIP 10 / 15m allowed, 11th -> 429 + Retry-After.
	for i := 0; i < 10; i++ {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
			"token":    "invalid-token-" + strconv.Itoa(i),
			"password": "a valid new password",
		}, nil, map[string]string{"X-Forwarded-For": "198.51.100.20"})
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_account_link")
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    "invalid-token-11",
		"password": "a valid new password",
	}, nil, map[string]string{"X-Forwarded-For": "198.51.100.20"})
	assertRateLimited(t, resp, body)

	// Different IP is unaffected on /reset/{kind}.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/totp", map[string]string{
		"token": "invalid-totp-token",
	}, nil, map[string]string{"X-Forwarded-For": "198.51.100.21"})
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_account_link")

	// 5. Advancing the fake clock past the 15-minute window restores both endpoints.
	f.ti.Clock.Advance(15*time.Minute + time.Second)
	resp, body = doJSONReq(t, f.ti, http.MethodPost, passwordResetRequestPath, map[string]string{
		"email": "ratelimit-target@example.test",
	}, nil, map[string]string{"X-Forwarded-For": "198.51.100.1"})
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/reset/password", map[string]string{
		"token":    "invalid-token-after-window",
		"password": "a valid new password",
	}, nil, map[string]string{"X-Forwarded-For": "198.51.100.20"})
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_account_link")
}
