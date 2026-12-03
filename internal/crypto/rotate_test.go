package crypto_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
)

func TestNextGeneratedKeyID(t *testing.T) {
	t.Parallel()
	cases := []struct {
		existing []string
		want     string
	}{
		{nil, "k1"},
		{[]string{"default"}, "k1"},
		{[]string{"custom"}, "k1"},
		{[]string{"k1"}, "k2"},
		{[]string{"k1", "k2"}, "k3"},
		{[]string{"k1", "k9"}, "k10"},
		{[]string{"k1", "k3"}, "k4"},
		{[]string{"k01"}, "k1"},
	}
	for _, tc := range cases {
		if got := crypto.NextGeneratedKeyID(tc.existing); got != tc.want {
			t.Errorf("NextGeneratedKeyID(%v) = %q, want %q", tc.existing, got, tc.want)
		}
	}
}

func TestRotateMasterKeyOfflineRewrapsWithoutReencryptingData(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	fc := clock.NewFake(time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))

	oldKeyB64 := randomKeyBase64(t)
	newKeyB64 := randomKeyBase64(t)
	oldRing, err := crypto.ParseKeyRing("k1:" + oldKeyB64)
	if err != nil {
		t.Fatal(err)
	}
	defer oldRing.Zeroize()

	svcOld, err := crypto.NewService(store, oldRing, fc)
	if err != nil {
		t.Fatal(err)
	}
	const (
		userA = "usr_0195a7e2-0000-7000-8000-000000000101"
		userB = "usr_0195a7e2-0000-7000-8000-000000000102"
	)
	instCipher, err := svcOld.EncryptForInstance(ctx, "oidc", "oidc_client_secret", []byte("oidc-secret-value"))
	if err != nil {
		t.Fatal(err)
	}
	userACipher, err := svcOld.EncryptForUser(ctx, userA, "mac_1", "mail_password", []byte("user-a-secret"))
	if err != nil {
		t.Fatal(err)
	}
	userBCipher, err := svcOld.EncryptForUser(ctx, userB, "totp", "totp_secret", []byte("user-b-secret"))
	if err != nil {
		t.Fatal(err)
	}

	newRing, err := crypto.ParseKeyRing("k2:" + newKeyB64)
	if err != nil {
		t.Fatal(err)
	}
	defer newRing.Zeroize()

	res, err := crypto.RotateMasterKeyOffline(ctx, store, oldRing, newRing, fc)
	if err != nil {
		t.Fatalf("RotateMasterKeyOffline: %v", err)
	}
	if res.DEKsRewrapped != 3 || res.DEKsAlreadyCurrent != 0 || res.NewKeyID != "k2" {
		t.Fatalf("unexpected RotateResult: %+v", res)
	}
	if len(res.OldKeyIDs) != 1 || res.OldKeyIDs[0] != "k1" {
		t.Fatalf("OldKeyIDs = %v, want [k1]", res.OldKeyIDs)
	}

	// Old key stops working.
	if err := svcOld.VerifyStoredDEKs(ctx); !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("old key VerifyStoredDEKs = %v, want ErrMasterKeyMismatch", err)
	}

	// New key works and decrypts the untouched ciphertexts.
	svcNew, err := crypto.NewService(store, newRing, fc)
	if err != nil {
		t.Fatal(err)
	}
	defer svcNew.Close()
	if err := svcNew.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("new key VerifyStoredDEKs: %v", err)
	}
	if got, err := svcNew.DecryptForInstance(ctx, "oidc", "oidc_client_secret", instCipher); err != nil || string(got) != "oidc-secret-value" {
		t.Fatalf("DecryptForInstance = (%q, %v)", got, err)
	}
	if got, err := svcNew.DecryptForUser(ctx, userA, "mac_1", "mail_password", userACipher); err != nil || string(got) != "user-a-secret" {
		t.Fatalf("DecryptForUser(A) = (%q, %v)", got, err)
	}
	if got, err := svcNew.DecryptForUser(ctx, userB, "totp", "totp_secret", userBCipher); err != nil || string(got) != "user-b-secret" {
		t.Fatalf("DecryptForUser(B) = (%q, %v)", got, err)
	}

	// Audit log entry written with CLI as actor and redacted metadata.
	var actorType, actorID, action, targetType, metadata string
	err = store.Reader().QueryRowContext(ctx,
		`SELECT actor_type, actor_id, action, target_type, metadata_json FROM audit_logs WHERE action = ?`,
		crypto.RotateAuditAction,
	).Scan(&actorType, &actorID, &action, &targetType, &metadata)
	if err != nil {
		t.Fatalf("query audit log: %v", err)
	}
	if actorType != "cli" || actorID != "cli" || targetType != "instance" {
		t.Fatalf("audit row = (%q, %q, %q, %q)", actorType, actorID, action, targetType)
	}
	if strings.Contains(metadata, oldKeyB64) || strings.Contains(metadata, newKeyB64) {
		t.Fatalf("audit metadata leaked raw key material: %s", metadata)
	}
	var parsed crypto.RotateResult
	if err := json.Unmarshal([]byte(metadata), &parsed); err != nil {
		t.Fatalf("unmarshal audit metadata %q: %v", metadata, err)
	}
	if parsed.DEKsRewrapped != 3 || parsed.NewKeyID != "k2" {
		t.Fatalf("parsed audit metadata = %+v", parsed)
	}
}

func TestRotateMasterKeyOfflineAbortsAtomicallyOnSecondUpdateTrigger(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store := openTestDB(t)
	fc := clock.NewFake(time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))

	oldRing, err := crypto.ParseKeyRing("k1:" + randomKeyBase64(t))
	if err != nil {
		t.Fatal(err)
	}
	defer oldRing.Zeroize()

	svcOld, err := crypto.NewService(store, oldRing, fc)
	if err != nil {
		t.Fatal(err)
	}
	const (
		userA = "usr_0195a7e2-0000-7000-8000-000000000201"
		userB = "usr_0195a7e2-0000-7000-8000-000000000202"
	)
	instCipher, err := svcOld.EncryptForInstance(ctx, "oidc", "oidc_client_secret", []byte("oidc-keep"))
	if err != nil {
		t.Fatal(err)
	}
	userACipher, err := svcOld.EncryptForUser(ctx, userA, "mac_1", "mail_password", []byte("user-a-keep"))
	if err != nil {
		t.Fatal(err)
	}
	userBCipher, err := svcOld.EncryptForUser(ctx, userB, "totp", "totp_secret", []byte("user-b-keep"))
	if err != nil {
		t.Fatal(err)
	}

	beforeRows, err := store.Queries().ListEncryptionKeys(ctx)
	if err != nil || len(beforeRows) != 3 {
		t.Fatalf("ListEncryptionKeys before = (%d, %v), want 3", len(beforeRows), err)
	}

	installAbortSecondKeyUpdateTrigger(t, ctx, store)

	newRing, err := crypto.ParseKeyRing("k2:" + randomKeyBase64(t))
	if err != nil {
		t.Fatal(err)
	}
	defer newRing.Zeroize()

	_, err = crypto.RotateMasterKeyOffline(ctx, store, oldRing, newRing, fc)
	if err == nil || !strings.Contains(err.Error(), "abort second key update") {
		t.Fatalf("RotateMasterKeyOffline error = %v, want trigger abort", err)
	}

	dropAbortSecondKeyUpdateTrigger(t, ctx, store)

	// Every row in encryption_keys is unchanged.
	afterRows, err := store.Queries().ListEncryptionKeys(ctx)
	if err != nil || len(afterRows) != len(beforeRows) {
		t.Fatalf("ListEncryptionKeys after = (%d, %v)", len(afterRows), err)
	}
	for i := range beforeRows {
		if afterRows[i].OwnerID != beforeRows[i].OwnerID ||
			afterRows[i].KeyID != beforeRows[i].KeyID ||
			afterRows[i].WrappedDek != beforeRows[i].WrappedDek {
			t.Fatalf("row %d mutated after aborted rotation: got %+v, want %+v", i, afterRows[i], beforeRows[i])
		}
	}

	// No audit entry was committed.
	var auditCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM audit_logs WHERE action = ?`, crypto.RotateAuditAction).Scan(&auditCount); err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected 0 audit entries after rollback, got %d", auditCount)
	}

	// Old key still validates and decrypts everything; new key does not.
	svcCheckOld, err := crypto.NewService(store, oldRing, fc)
	if err != nil {
		t.Fatal(err)
	}
	if err := svcCheckOld.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("old key should still work after rollback: %v", err)
	}
	if got, err := svcCheckOld.DecryptForInstance(ctx, "oidc", "oidc_client_secret", instCipher); err != nil || string(got) != "oidc-keep" {
		t.Fatalf("DecryptForInstance after rollback = (%q, %v)", got, err)
	}
	if got, err := svcCheckOld.DecryptForUser(ctx, userA, "mac_1", "mail_password", userACipher); err != nil || string(got) != "user-a-keep" {
		t.Fatalf("DecryptForUser(A) after rollback = (%q, %v)", got, err)
	}
	if got, err := svcCheckOld.DecryptForUser(ctx, userB, "totp", "totp_secret", userBCipher); err != nil || string(got) != "user-b-keep" {
		t.Fatalf("DecryptForUser(B) after rollback = (%q, %v)", got, err)
	}

	svcCheckNew, err := crypto.NewService(store, newRing, fc)
	if err != nil {
		t.Fatal(err)
	}
	if err := svcCheckNew.VerifyStoredDEKs(ctx); !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("new key VerifyStoredDEKs after rollback = %v, want ErrMasterKeyMismatch", err)
	}
}

func TestRotateGeneratedKeyFileOfflineCrashSafetyAndRollback(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC))

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatal(err)
	}

	ring1, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatal(err)
	}
	keyPath := ring1.FilePath()
	origFileBytes, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}

	svc1, err := crypto.NewService(store, ring1, fc)
	if err != nil {
		t.Fatal(err)
	}
	const userID = "usr_0195a7e2-0000-7000-8000-000000000301"
	instCipher, err := svc1.EncryptForInstance(ctx, "smtp", "smtp_password", []byte("relay-secret"))
	if err != nil {
		t.Fatal(err)
	}
	userCipher, err := svc1.EncryptForUser(ctx, userID, "mac_1", "mail_password", []byte("imap-secret"))
	if err != nil {
		t.Fatal(err)
	}

	// 1. Trigger aborts the 2nd key update -> DB rolls back and master.key is restored verbatim.
	installAbortSecondKeyUpdateTrigger(t, ctx, store)
	if _, err := crypto.RotateGeneratedKeyFileOffline(ctx, store, ring1, nil, keyPath, fc); err == nil || !strings.Contains(err.Error(), "abort second key update") {
		t.Fatalf("expected trigger failure, got %v", err)
	}
	dropAbortSecondKeyUpdateTrigger(t, ctx, store)

	afterRollbackBytes, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(afterRollbackBytes, origFileBytes) {
		t.Fatalf("master.key was not restored verbatim after DB rollback")
	}
	assertKeyFilePermissionsAndNoTempFiles(t, dataDir, keyPath)

	// 2. Normal auto-generated rotation replaces master.key with k2, cleans up any
	// stale temp file left by a prior crash, and keeps GeneratedBackupAvailable.
	staleTmp := filepath.Join(dataDir, ".master.key.tmp-leftover")
	if err := os.WriteFile(staleTmp, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	res, err := crypto.RotateGeneratedKeyFileOffline(ctx, store, ring1, nil, keyPath, fc)
	if err != nil {
		t.Fatalf("RotateGeneratedKeyFileOffline: %v", err)
	}
	if res.NewKeyID != "k2" || res.DEKsRewrapped != 2 {
		t.Fatalf("unexpected result: %+v", res)
	}
	assertKeyFilePermissionsAndNoTempFiles(t, dataDir, keyPath)

	ring2, err := crypto.LoadKeyRingWithAutoGenerate("", "", dataDir, false)
	if err != nil {
		t.Fatalf("reload rotated master.key: %v", err)
	}
	defer ring2.Zeroize()
	if ring2.PrimaryKeyID() != "k2" || len(ring2.KeyIDs()) != 1 {
		t.Fatalf("reloaded ring = %v, want single key k2", ring2.KeyIDs())
	}
	if !ring2.GeneratedBackupAvailable() {
		t.Fatal("expected GeneratedBackupAvailable() = true after rotating generated master.key to k2")
	}
	if backup := ring2.GeneratedBackup(); !strings.HasPrefix(string(backup), "k2:") {
		t.Fatalf("GeneratedBackup() prefix mismatch: got %d bytes", len(backup))
	}

	// Old key stops working; new key works.
	if err := svc1.VerifyStoredDEKs(ctx); !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("old key should fail after rotation, got %v", err)
	}
	svc2, err := crypto.NewService(store, ring2, fc)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc2.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("new key VerifyStoredDEKs: %v", err)
	}
	if got, err := svc2.DecryptForInstance(ctx, "smtp", "smtp_password", instCipher); err != nil || string(got) != "relay-secret" {
		t.Fatalf("DecryptForInstance after rotation = (%q, %v)", got, err)
	}
	if got, err := svc2.DecryptForUser(ctx, userID, "mac_1", "mail_password", userCipher); err != nil || string(got) != "imap-secret" {
		t.Fatalf("DecryptForUser after rotation = (%q, %v)", got, err)
	}

	// 3. Simulate crash between Step 1 (staged {k3, k2}) and Step 2 (DB still on k2):
	// Instance can boot immediately AND re-running rotation finishes cleanly to k3.
	k3Ring, err := crypto.GenerateMasterKey("k3")
	if err != nil {
		t.Fatal(err)
	}
	defer k3Ring.Zeroize()
	staged := append(k3Ring.FormatPrimaryEntry(), ring2.FormatAllEntries()...)
	defer clear(staged)
	if err := crypto.ReplaceKeyFileAtomic(keyPath, staged); err != nil {
		t.Fatal(err)
	}

	interruptedBeforeCommit, err := crypto.LoadKeyRingWithAutoGenerate("", "", dataDir, false)
	if err != nil {
		t.Fatal(err)
	}
	defer interruptedBeforeCommit.Zeroize()
	svcInterrupted, err := crypto.NewService(store, interruptedBeforeCommit, fc)
	if err != nil {
		t.Fatal(err)
	}
	if err := svcInterrupted.VerifyStoredDEKs(ctx); err != nil {
		t.Fatalf("staged {k3, k2} must still unlock k2 DB: %v", err)
	}

	res3, err := crypto.RotateGeneratedKeyFileOffline(ctx, store, interruptedBeforeCommit, nil, keyPath, fc)
	if err != nil {
		t.Fatalf("resume rotation from staged {k3, k2}: %v", err)
	}
	if res3.NewKeyID != "k3" || res3.DEKsRewrapped != 2 {
		t.Fatalf("resumed rotation result = %+v", res3)
	}

	// 4. Simulate crash between Step 2 (DB already on k3) and Step 3 (master.key still {k3, k2}):
	// Re-running trims master.key to k3 without writing a duplicate audit row.
	if err := crypto.ReplaceKeyFileAtomic(keyPath, staged); err != nil {
		t.Fatal(err)
	}
	interruptedAfterCommit, err := crypto.LoadKeyRingWithAutoGenerate("", "", dataDir, false)
	if err != nil {
		t.Fatal(err)
	}
	defer interruptedAfterCommit.Zeroize()
	resTrim, err := crypto.RotateGeneratedKeyFileOffline(ctx, store, interruptedAfterCommit, nil, keyPath, fc)
	if err != nil {
		t.Fatalf("trim rotation from {k3, k2}: %v", err)
	}
	if resTrim.NewKeyID != "k3" || resTrim.DEKsRewrapped != 0 || resTrim.DEKsAlreadyCurrent != 2 {
		t.Fatalf("trim result = %+v", resTrim)
	}
	ring3, err := crypto.LoadKeyRingWithAutoGenerate("", "", dataDir, false)
	if err != nil {
		t.Fatal(err)
	}
	defer ring3.Zeroize()
	if got := ring3.KeyIDs(); len(got) != 1 || got[0] != "k3" {
		t.Fatalf("after trim ring keys = %v, want [k3]", got)
	}
	var auditCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM audit_logs WHERE action = ?`, crypto.RotateAuditAction).Scan(&auditCount); err != nil {
		t.Fatal(err)
	}
	if auditCount != 2 { // k1->k2 and k2->k3; the trim pass must not duplicate.
		t.Fatalf("audit count = %d, want 2", auditCount)
	}
}

func TestRotateMasterKeyOfflineValidationErrors(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatal(err)
	}

	k1 := randomKeyBase64(t)
	k2 := randomKeyBase64(t)
	ring1, err := crypto.ParseKeyRing("k1:" + k1)
	if err != nil {
		t.Fatal(err)
	}
	defer ring1.Zeroize()
	svc, err := crypto.NewService(store, ring1, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatal(err)
	}

	// Same key bytes under a new ID must be rejected.
	sameBytesRing, err := crypto.ParseKeyRing("k2:" + k1)
	if err != nil {
		t.Fatal(err)
	}
	defer sameBytesRing.Zeroize()
	if _, err := crypto.RotateMasterKeyOffline(ctx, store, ring1, sameBytesRing, nil); !errors.Is(err, crypto.ErrInvalidMasterKey) {
		t.Fatalf("same key bytes = %v, want ErrInvalidMasterKey", err)
	}

	// Reused key ID with different bytes must be rejected across all modes.
	reusedIDRing, err := crypto.ParseKeyRing("k1:" + k2)
	if err != nil {
		t.Fatal(err)
	}
	defer reusedIDRing.Zeroize()
	if _, err := crypto.RotateMasterKeyOffline(ctx, store, ring1, reusedIDRing, nil); !errors.Is(err, crypto.ErrInvalidMasterKey) || !strings.Contains(err.Error(), "fresh key ID") {
		t.Fatalf("reused key ID = %v, want ErrInvalidMasterKey mentioning fresh key ID", err)
	}

	// Multi-key targetRing must be rejected.
	multiTarget, err := crypto.ParseKeyRing("k2:" + k2 + ",k3:" + randomKeyBase64(t))
	if err != nil {
		t.Fatal(err)
	}
	defer multiTarget.Zeroize()
	if _, err := crypto.RotateMasterKeyOffline(ctx, store, ring1, multiTarget, nil); !errors.Is(err, crypto.ErrInvalidMasterKey) {
		t.Fatalf("multi-key target = %v, want ErrInvalidMasterKey", err)
	}

	// Single-key currentRing with nil targetRing must be rejected.
	if _, err := crypto.RotateMasterKeyOffline(ctx, store, ring1, nil, nil); !errors.Is(err, crypto.ErrInvalidMasterKey) {
		t.Fatalf("single-key nil target = %v, want ErrInvalidMasterKey", err)
	}

	// Multi-key currentRing whose primary matches secondary bytes must be rejected.
	dupBytesRing, err := crypto.ParseKeyRing("k2:" + k1 + ",k1:" + k1)
	if err != nil {
		t.Fatal(err)
	}
	defer dupBytesRing.Zeroize()
	if _, err := crypto.RotateMasterKeyOffline(ctx, store, dupBytesRing, nil, nil); !errors.Is(err, crypto.ErrInvalidMasterKey) {
		t.Fatalf("duplicate key bytes in ring = %v, want ErrInvalidMasterKey", err)
	}

	// Wrong currentRing fails with ErrMasterKeyMismatch.
	wrongRing, err := crypto.ParseKeyRing("k1:" + k2)
	if err != nil {
		t.Fatal(err)
	}
	defer wrongRing.Zeroize()
	freshTarget, err := crypto.ParseKeyRing("k2:" + randomKeyBase64(t))
	if err != nil {
		t.Fatal(err)
	}
	defer freshTarget.Zeroize()
	if _, err := crypto.RotateMasterKeyOffline(ctx, store, wrongRing, freshTarget, nil); !errors.Is(err, crypto.ErrMasterKeyMismatch) {
		t.Fatalf("wrong current ring = %v, want ErrMasterKeyMismatch", err)
	}

	// Generated key file rotation rejects colliding key ID without touching disk.
	keyPath := filepath.Join(dataDir, crypto.AutoGeneratedKeyFileName)
	origBytes := []byte("k1:" + k1 + "\n")
	if err := os.WriteFile(keyPath, origBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	collidingTarget, err := crypto.ParseKeyRing("k1:" + k2)
	if err != nil {
		t.Fatal(err)
	}
	defer collidingTarget.Zeroize()
	if _, err := crypto.RotateGeneratedKeyFileOffline(ctx, store, ring1, collidingTarget, keyPath, nil); !errors.Is(err, crypto.ErrInvalidMasterKey) {
		t.Fatalf("colliding key ID in generated file = %v, want ErrInvalidMasterKey", err)
	}
	after, err := os.ReadFile(keyPath)
	if err != nil || !bytes.Equal(after, origBytes) {
		t.Fatalf("colliding key ID mutated master.key")
	}
}

func TestReplaceKeyFileAtomicPreservesSymlinkAndEmptyDBAudit(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	// ReplaceKeyFileAtomic updates the symlink target while keeping the symlink intact.
	targetDir := t.TempDir()
	linkDir := t.TempDir()
	targetPath := filepath.Join(targetDir, "real-master.key")
	linkPath := filepath.Join(linkDir, "master.key")
	if err := os.WriteFile(targetPath, []byte("k1:"+randomKeyBase64(t)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(targetPath, linkPath); err != nil {
		t.Fatal(err)
	}
	replacement := []byte("k2:" + randomKeyBase64(t) + "\n")
	if err := crypto.ReplaceKeyFileAtomic(linkPath, replacement); err != nil {
		t.Fatalf("ReplaceKeyFileAtomic(symlink): %v", err)
	}
	linkInfo, err := os.Lstat(linkPath)
	if err != nil || linkInfo.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected %s to remain a symlink, mode=%v err=%v", linkPath, linkInfo.Mode(), err)
	}
	gotTarget, err := os.ReadFile(targetPath)
	if err != nil || !bytes.Equal(gotTarget, replacement) {
		t.Fatalf("symlink target was not updated: err=%v", err)
	}
	assertKeyFilePermissionsAndNoTempFiles(t, targetDir, targetPath)

	// Empty DB records an audit entry consistently in multi-key mode too.
	store := openTestDB(t)
	multiRing, err := crypto.ParseKeyRing("k2:" + randomKeyBase64(t) + ",k1:" + randomKeyBase64(t))
	if err != nil {
		t.Fatal(err)
	}
	defer multiRing.Zeroize()
	res, err := crypto.RotateMasterKeyOffline(ctx, store, multiRing, nil, nil)
	if err != nil {
		t.Fatalf("RotateMasterKeyOffline(empty multi-key): %v", err)
	}
	if res.DEKsRewrapped != 0 || res.NewKeyID != "k2" {
		t.Fatalf("unexpected empty DB result: %+v", res)
	}
	var auditCount int
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM audit_logs WHERE action = ?`, crypto.RotateAuditAction).Scan(&auditCount); err != nil {
		t.Fatal(err)
	}
	if auditCount != 1 {
		t.Fatalf("expected 1 audit entry on empty-DB multi-key rotation, got %d", auditCount)
	}
}

func installAbortSecondKeyUpdateTrigger(t *testing.T, ctx context.Context, store *db.Store) {
	t.Helper()
	_, err := store.Writer().ExecContext(ctx, `
		CREATE TABLE test_key_update_counter (n INTEGER NOT NULL);
		INSERT INTO test_key_update_counter (n) VALUES (0);
		CREATE TRIGGER test_abort_second_key_update
		BEFORE UPDATE ON encryption_keys
		BEGIN
			UPDATE test_key_update_counter SET n = n + 1;
			SELECT CASE
				WHEN (SELECT n FROM test_key_update_counter) >= 2
				THEN RAISE(ABORT, 'abort second key update')
			END;
		END;
	`)
	if err != nil {
		t.Fatalf("install trigger: %v", err)
	}
}

func dropAbortSecondKeyUpdateTrigger(t *testing.T, ctx context.Context, store *db.Store) {
	t.Helper()
	_, err := store.Writer().ExecContext(ctx, `
		DROP TRIGGER IF EXISTS test_abort_second_key_update;
		DROP TABLE IF EXISTS test_key_update_counter;
	`)
	if err != nil {
		t.Fatalf("drop trigger: %v", err)
	}
}

func assertKeyFilePermissionsAndNoTempFiles(t *testing.T, dataDir, keyPath string) {
	t.Helper()
	info, err := os.Stat(keyPath)
	if err != nil {
		t.Fatalf("stat %s: %v", keyPath, err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Fatalf("%s permissions = %#o, want 0600", keyPath, mode)
	}
	entries, err := os.ReadDir(dataDir)
	if err != nil {
		t.Fatalf("readdir %s: %v", dataDir, err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".master.key.tmp-") {
			t.Fatalf("stray temp key file left behind: %s", e.Name())
		}
	}
}
