package crypto_test

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestResetUnreadableKeepsDEKsWrappedBySurvivingKeys(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	lost := "lost:" + randomKeyBase64(t)
	surviving := "surviving:" + randomKeyBase64(t)
	old := newService(lost)
	const lostUser, survivingUser = "usr_lost", "usr_surviving"
	const record, purpose = "test-record", "test-credential"
	lostCiphertext, err := old.EncryptForUser(ctx, lostUser, record, purpose, []byte("lost example"))
	if err != nil {
		t.Fatal(err)
	}
	before := newService(surviving + "," + lost)
	survivingCiphertext, err := before.EncryptForUser(ctx, survivingUser, record, purpose, []byte("surviving example"))
	if err != nil {
		t.Fatal(err)
	}

	// Use a valid replacement that reuses the old key ID to exercise AEAD
	// detection of wrong key material, even though the ID is still present.
	recovered := newService(surviving + ",lost:" + randomKeyBase64(t))
	if err := recovered.VerifyStoredDEKs(ctx); !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("verify with wrong key before reset: %v", err)
	}
	result, err := crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil || result.DEKs != 1 {
		t.Fatalf("recovered %d DEKs: %v", result.DEKs, err)
	}
	if err := recovered.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("verify remaining DEKs: %v", err)
	}
	if _, err := recovered.DecryptForUser(ctx, lostUser, record, purpose, lostCiphertext); !errors.Is(err, crypto.ErrDEKNotFound) {
		t.Fatalf("decrypt after reset of lost DEK: %v", err)
	}
	plaintext, err := recovered.DecryptForUser(ctx, survivingUser, record, purpose, survivingCiphertext)
	if err != nil || string(plaintext) != "surviving example" {
		t.Fatalf("decrypt with surviving DEK: %v", err)
	}
	result, err = crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil || result != (crypto.RecoveryResult{}) {
		t.Fatalf("repeat recovery should be a no-op, got %+v, err %v", result, err)
	}
}

// TestResetUnreadableHoldsBackOIDCUntilTested: recovery deletes an OIDC client
// secret it can no longer read, so the sign-in button waits for the Admin's
// next passing test sign-in.
func TestResetUnreadableHoldsBackOIDCUntilTested(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	old := newService("lost:" + randomKeyBase64(t))
	secret, err := old.EncryptForInstance(ctx, "oidc_provider", "auth.oidc.client_secret", []byte("example secret"))
	if err != nil {
		t.Fatal(err)
	}
	now := db.FormatTime(time.Now())
	for key, value := range map[string]string{"auth.oidc.issuer": "https://id.example.test", "auth.oidc.client_secret": secret} {
		if err := store.WriteQueries().UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: key, Value: value, UpdatedAt: now}); err != nil {
			t.Fatal(err)
		}
	}
	recovered := newService("lost:" + randomKeyBase64(t))
	result, err := crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil || !result.OIDCClientSecret {
		t.Fatalf("recovery cleared the OIDC secret %v: %v", result.OIDCClientSecret, err)
	}
	awaiting, err := store.Queries().GetSetting(ctx, config.OIDCAwaitingTestKey)
	if err != nil || awaiting.Value != "true" {
		t.Fatalf("awaiting-test record after recovery: %+v, %v", awaiting, err)
	}
}

func TestResetUnreadablePurgesAccountEmailJobs(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	lock, err := db.LockDataDir(filepath.Dir(store.DBPath()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()

	newService := func(keyRing string) *crypto.Service {
		t.Helper()
		ring, err := crypto.ParseKeyRing(keyRing)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := crypto.NewService(store, ring, nil)
		if err != nil {
			ring.Zeroize()
			t.Fatal(err)
		}
		t.Cleanup(svc.Close)
		return svc
	}

	old := newService("lost:" + randomKeyBase64(t))
	enc, err := old.EncryptForInstance(ctx, "inv_1", "job.auth.send_invite_email", []byte(`{"link_url":"https://example.test/invite#token=abc"}`))
	if err != nil {
		t.Fatal(err)
	}
	now := db.FormatTime(time.Now().UTC())
	seedJob := func(id, kind, status, payload string) {
		t.Helper()
		if _, err := store.WriteQueries().InsertJob(ctx, sqlcgen.InsertJobParams{
			ID:          id,
			Pool:        "io",
			Kind:        kind,
			PayloadJson: payload,
			Status:      status,
			Attempts:    0,
			MaxAttempts: 3,
			RunAt:       now,
			CreatedAt:   now,
			UpdatedAt:   now,
		}); err != nil {
			t.Fatalf("insert job %s: %v", id, err)
		}
	}

	seedJob("job_invite_queued", "auth.send_invite_email", "queued", `{"record_id":"inv_1","envelope":"`+enc+`"}`)
	seedJob("job_pw_running", "auth.send_password_reset_email", "running", `{"record_id":"rst_1","envelope":"`+enc+`"}`)
	seedJob("job_totp_failed", "auth.send_totp_reset_email", "failed", `{"record_id":"rst_2","envelope":"`+enc+`"}`)
	seedJob("job_invite_cancelled", "auth.send_invite_email", "cancelled", `{"record_id":"inv_2","envelope":"`+enc+`"}`)
	seedJob("job_invite_done", "auth.send_invite_email", "succeeded", `{}`)
	seedJob("job_other_queued", "storage.send_warning_email", "queued", `{"workspace_id":"wsp_1"}`)

	recovered := newService("lost:" + randomKeyBase64(t))
	result, err := crypto.ResetUnreadableOffline(ctx, store, recovered.Ring())
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}
	if result.AccountEmailJobs != 4 {
		t.Fatalf("AccountEmailJobs purged = %d, want 4 (result=%+v)", result.AccountEmailJobs, result)
	}

	for _, id := range []string{"job_invite_queued", "job_pw_running", "job_totp_failed", "job_invite_cancelled"} {
		var count int
		if err := store.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM jobs WHERE id = ?", id).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 0 {
			t.Fatalf("expected unreadable account email job %s to be purged, found %d", id, count)
		}
	}
	for _, id := range []string{"job_invite_done", "job_other_queued"} {
		var count int
		if err := store.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM jobs WHERE id = ?", id).Scan(&count); err != nil {
			t.Fatal(err)
		}
		if count != 1 {
			t.Fatalf("expected job %s to remain after recovery, found %d", id, count)
		}
	}
}
