package updates_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/updates"
)

type testClock struct {
	mu  sync.Mutex
	now time.Time
}

func newTestClock(t time.Time) *testClock {
	return &testClock{now: t.UTC()}
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *testClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func makeStagedAsset(t *testing.T, dir string, content []byte, contentType string) updates.PublishAsset {
	t.Helper()
	sum := sha256.Sum256(content)
	shaHex := hex.EncodeToString(sum[:])
	b64URL := base64.RawURLEncoding.EncodeToString(sum[:])

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir staging: %v", err)
	}
	stagedPath := filepath.Join(dir, shaHex+".staged")
	if err := os.WriteFile(stagedPath, content, 0o600); err != nil {
		t.Fatalf("write staged asset: %v", err)
	}
	return updates.PublishAsset{
		SHA256:        shaHex,
		Base64URLHash: b64URL,
		ContentType:   contentType,
		Size:          int64(len(content)),
		StagedPath:    stagedPath,
		Open: func() (io.ReadCloser, error) {
			return os.Open(stagedPath)
		},
	}
}

func makeTestUUID(n int) string {
	return fmt.Sprintf("11111111-1111-4111-8111-%012d", n)
}

func publishDirect(t *testing.T, store *updates.FileStore, platform updates.Platform, runtimeVersion string, seq int64, gitSHA, idempKey string, contents ...[]byte) (string, []string) {
	t.Helper()
	stageDir := filepath.Join(store.StagingDir(), fmt.Sprintf("req-%s-%d-%d", platform, seq, len(contents)))
	defer func() { _ = os.RemoveAll(stageDir) }()

	assets := make([]updates.PublishAsset, 0, len(contents))
	shas := make([]string, 0, len(contents))
	for i, c := range contents {
		ct := "application/javascript"
		if i > 0 {
			ct = "image/png"
		}
		a := makeStagedAsset(t, stageDir, c, ct)
		assets = append(assets, a)
		shas = append(shas, a.SHA256)
	}
	uid := makeTestUUID(int(seq))
	manifestBytes := []byte(fmt.Sprintf(`{"id":%q,"runtimeVersion":%q,"seq":%d}`, uid, runtimeVersion, seq))
	res, err := store.PublishUpdate(context.Background(), updates.PublishRequest{
		Platform:        platform,
		RuntimeVersion:  runtimeVersion,
		UpdateID:        uid,
		GitSHA:          gitSHA,
		PublishSequence: seq,
		IdempotencyKey:  idempKey,
		Signature:       fmt.Sprintf(`sig="AAAA%04d", keyid="main", alg="rsa-v1_5-sha256"`, seq),
		ManifestBytes:   manifestBytes,
		Assets:          assets,
	})
	if err != nil {
		t.Fatalf("PublishUpdate(platform=%s rv=%s seq=%d): %v", platform, runtimeVersion, seq, err)
	}
	return res.Update.UpdateID, shas
}

func TestFileStorePublishAndRestartDurability(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC))

	store, err := updates.OpenFileStore(updates.FileStoreConfig{
		DataDir: dataDir,
		Now:     clk.Now,
	})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}

	reqStageDir := filepath.Join(store.StagingDir(), "req-1")
	bundleBytes := []byte("console.log('durable-bundle-v1');")
	asset := makeStagedAsset(t, reqStageDir, bundleBytes, "application/javascript")
	manifestBytes := []byte(`{"id":"11111111-1111-4111-8111-111111111111","runtimeVersion":"fp-1"}`)

	res, err := store.PublishUpdate(context.Background(), updates.PublishRequest{
		Platform:        updates.PlatformIOS,
		RuntimeVersion:  "fp-1",
		UpdateID:        "11111111-1111-4111-8111-111111111111",
		GitSHA:          testGitSHA1,
		PublishSequence: 1,
		IdempotencyKey:  "pub-key-1",
		Signature:       `sig="AAAA", keyid="main", alg="rsa-v1_5-sha256"`,
		ManifestBytes:   manifestBytes,
		Assets:          []updates.PublishAsset{asset},
	})
	if err != nil {
		t.Fatalf("PublishUpdate: %v", err)
	}
	if res.Deduplicated {
		t.Fatalf("expected Deduplicated=false on first publish")
	}
	if err := os.RemoveAll(reqStageDir); err != nil {
		t.Fatalf("remove reqStageDir: %v", err)
	}

	// Reopen against the same dataDir (simulating process restart).
	reopened, err := updates.OpenFileStore(updates.FileStoreConfig{
		DataDir: dataDir,
		Now:     clk.Now,
	})
	if err != nil {
		t.Fatalf("reopen OpenFileStore: %v", err)
	}

	gotUpdate, err := reopened.GetActiveUpdate(context.Background(), updates.PlatformIOS, "fp-1")
	if err != nil {
		t.Fatalf("GetActiveUpdate after restart: %v", err)
	}
	if !bytes.Equal(gotUpdate.ManifestBytes, manifestBytes) {
		t.Fatalf("manifest bytes mismatch after restart")
	}

	gotAsset, err := reopened.GetAsset(context.Background(), asset.SHA256)
	if err != nil {
		t.Fatalf("GetAsset after restart: %v", err)
	}
	defer gotAsset.Body.Close()
	gotBytes, err := io.ReadAll(gotAsset.Body)
	if err != nil {
		t.Fatalf("read asset: %v", err)
	}
	if !bytes.Equal(gotBytes, bundleBytes) {
		t.Fatalf("asset bytes = %q, want %q", gotBytes, bundleBytes)
	}

	// Verify delivery state was atomically committed and survived restart.
	ds, err := reopened.GetDeliveryState(context.Background(), updates.PlatformIOS)
	if err != nil {
		t.Fatalf("GetDeliveryState after restart: %v", err)
	}
	if ds.LastDeliveredGitSHA != testGitSHA1 || ds.LastDeliveredKind != updates.DeliveryKindOTA || ds.DeliverySequence != 1 {
		t.Fatalf("unexpected delivery state after publish: %+v", ds)
	}

	// Idempotent retry AFTER restart must still deduplicate.
	reqStageDir2 := filepath.Join(reopened.StagingDir(), "req-1-retry")
	asset2 := makeStagedAsset(t, reqStageDir2, bundleBytes, "application/javascript")
	retryRes, err := reopened.PublishUpdate(context.Background(), updates.PublishRequest{
		Platform:        updates.PlatformIOS,
		RuntimeVersion:  "fp-1",
		UpdateID:        "11111111-1111-4111-8111-111111111111",
		GitSHA:          testGitSHA1,
		PublishSequence: 1,
		IdempotencyKey:  "pub-key-1",
		Signature:       `sig="AAAA", keyid="main", alg="rsa-v1_5-sha256"`,
		ManifestBytes:   manifestBytes,
		Assets:          []updates.PublishAsset{asset2},
	})
	if err != nil {
		t.Fatalf("idempotent retry after restart: %v", err)
	}
	if !retryRes.Deduplicated {
		t.Fatalf("expected Deduplicated=true after restart retry")
	}

	// Reusing the same Idempotency-Key with a different payload must return ErrIdempotencyConflict.
	_, err = reopened.PublishUpdate(context.Background(), updates.PublishRequest{
		Platform:        updates.PlatformIOS,
		RuntimeVersion:  "fp-1",
		UpdateID:        "22222222-2222-4222-8222-222222222222",
		GitSHA:          testGitSHA2,
		PublishSequence: 2,
		IdempotencyKey:  "pub-key-1",
		Signature:       `sig="BBBB", keyid="main", alg="rsa-v1_5-sha256"`,
		ManifestBytes:   []byte(`{"id":"22222222-2222-4222-8222-222222222222"}`),
		Assets:          []updates.PublishAsset{asset2},
	})
	if !errors.Is(err, updates.ErrIdempotencyConflict) {
		t.Fatalf("expected ErrIdempotencyConflict, got %v", err)
	}
}

func TestFileStoreSequencesFingerprintsAndDeliveryState(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC))
	store, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}

	ctx := context.Background()
	t1 := clk.Now()

	// 1. Register initial iOS native fingerprint (seq 1, buildNumber 35000002).
	fpRes, err := store.PutFingerprint(ctx, updates.PutFingerprintRequest{
		Platform:       updates.PlatformIOS,
		Fingerprint:    "fp-native-1",
		BuildNumber:    35000002,
		NativeGitSHA:   testGitSHA1,
		NativeSequence: 1,
		IdempotencyKey: "fp-ios-1",
	})
	if err != nil {
		t.Fatalf("PutFingerprint seq 1: %v", err)
	}
	if fpRes.Deduplicated || fpRes.Fingerprint.UploadedAt != t1 {
		t.Fatalf("unexpected fingerprint result: %+v", fpRes)
	}
	if fpRes.DeliveryState.LastDeliveredKind != updates.DeliveryKindNative ||
		fpRes.DeliveryState.LastDeliveredGitSHA != testGitSHA1 ||
		fpRes.DeliveryState.DeliverySequence != 1 {
		t.Fatalf("unexpected atomic delivery state: %+v", fpRes.DeliveryState)
	}

	// Idempotent retry later (clock moved forward, uploadedAt omitted) must still deduplicate!
	clk.Advance(2 * time.Minute)
	fpRetry, err := store.PutFingerprint(ctx, updates.PutFingerprintRequest{
		Platform:       updates.PlatformIOS,
		Fingerprint:    "fp-native-1",
		BuildNumber:    35000002,
		NativeGitSHA:   testGitSHA1,
		NativeSequence: 1,
		IdempotencyKey: "fp-ios-1",
	})
	if err != nil || !fpRetry.Deduplicated || fpRetry.Fingerprint.UploadedAt != t1 {
		t.Fatalf("expected deduplicated retry preserving original uploadedAt, got res=%+v err=%v", fpRetry, err)
	}

	// 2. Reject regressing build number even with higher sequence.
	_, err = store.PutFingerprint(ctx, updates.PutFingerprintRequest{
		Platform:       updates.PlatformIOS,
		Fingerprint:    "fp-native-2",
		BuildNumber:    35000000, // lower than 35000002
		NativeGitSHA:   testGitSHA2,
		NativeSequence: 2,
	})
	if !errors.Is(err, updates.ErrRegressingBuildNumber) {
		t.Fatalf("expected ErrRegressingBuildNumber, got %v", err)
	}

	// 3. Publish OTA on same runtime (seq 2) -> delivery state switches to "ota".
	publishDirect(t, store, updates.PlatformIOS, "fp-native-1", 2, testGitSHA2, "", []byte("bundle-seq-2"))
	ds, err := store.GetDeliveryState(ctx, updates.PlatformIOS)
	if err != nil {
		t.Fatalf("GetDeliveryState: %v", err)
	}
	if ds.LastDeliveredKind != updates.DeliveryKindOTA || ds.LastDeliveredGitSHA != testGitSHA2 || ds.DeliverySequence != 2 {
		t.Fatalf("expected ota delivery state seq 2, got %+v", ds)
	}

	// 4. Forced repeat OTA publish on the EXACT SAME Git SHA with higher sequence (seq 3) succeeds!
	publishDirect(t, store, updates.PlatformIOS, "fp-native-1", 3, testGitSHA2, "", []byte("bundle-seq-3-forced"))
	ds, err = store.GetDeliveryState(ctx, updates.PlatformIOS)
	if err != nil {
		t.Fatalf("GetDeliveryState after forced repeat: %v", err)
	}
	if ds.DeliverySequence != 3 || ds.LastDeliveredGitSHA != testGitSHA2 {
		t.Fatalf("expected delivery seq 3 on same SHA, got %+v", ds)
	}

	// 5. Delayed native completion (nativeSequence 2 > lastNativeSequence 1) succeeds
	// even after intervening OTA publishes (publishSequence 2, 3), while a stale
	// native sequence (<= 2) is rejected.
	fp2Res, err := store.PutFingerprint(ctx, updates.PutFingerprintRequest{
		Platform:       updates.PlatformIOS,
		Fingerprint:    "fp-native-2",
		BuildNumber:    35000010,
		NativeGitSHA:   testGitSHA2,
		NativeSequence: 2,
	})
	if err != nil {
		t.Fatalf("delayed native completion with higher nativeSequence should succeed: %v", err)
	}
	if fp2Res.DeliveryState.LastDeliveredKind != updates.DeliveryKindNative || fp2Res.DeliveryState.DeliverySequence != 4 {
		t.Fatalf("expected atomic delivery state seq 4 on delayed native completion, got %+v", fp2Res.DeliveryState)
	}

	_, err = store.PutFingerprint(ctx, updates.PutFingerprintRequest{
		Platform:       updates.PlatformIOS,
		Fingerprint:    "fp-native-stale",
		BuildNumber:    35000020,
		NativeGitSHA:   testGitSHA1,
		NativeSequence: 2,
	})
	if !errors.Is(err, updates.ErrStaleSequence) {
		t.Fatalf("expected ErrStaleSequence for stale nativeSequence 2 <= 2, got %v", err)
	}

	// 6. Android sequence is independent of iOS (seq 1 works for Android).
	_, err = store.PutFingerprint(ctx, updates.PutFingerprintRequest{
		Platform:       updates.PlatformAndroid,
		Fingerprint:    "fp-android-1",
		BuildNumber:    35000004,
		NativeGitSHA:   testGitSHA1,
		NativeSequence: 1,
	})
	if err != nil {
		t.Fatalf("Android PutFingerprint seq 1 should succeed independently: %v", err)
	}

	// 7. Manual PutDeliveryState with a large sequence rejects stale delivery-state writes
	// but does NOT lock out subsequent OTA publishes or native registrations.
	dsRes, err := store.PutDeliveryState(ctx, updates.PutDeliveryStateRequest{
		Platform:            updates.PlatformIOS,
		LastDeliveredGitSHA: testGitSHA1,
		LastDeliveredKind:   updates.DeliveryKindOTA,
		DeliverySequence:    500,
		IdempotencyKey:      "ds-ios-500",
	})
	if err != nil || dsRes.Deduplicated || dsRes.DeliveryState.DeliverySequence != 500 {
		t.Fatalf("PutDeliveryState seq 500: res=%+v err=%v", dsRes, err)
	}
	_, err = store.PutDeliveryState(ctx, updates.PutDeliveryStateRequest{
		Platform:            updates.PlatformIOS,
		LastDeliveredGitSHA: testGitSHA2,
		LastDeliveredKind:   updates.DeliveryKindOTA,
		DeliverySequence:    500,
	})
	if !errors.Is(err, updates.ErrStaleSequence) {
		t.Fatalf("expected ErrStaleSequence on duplicate deliverySequence without matching key, got %v", err)
	}
	// Publish seq 4 (> lastPublishSequence 3) still succeeds despite deliverySequence 500.
	publishDirect(t, store, updates.PlatformIOS, "fp-native-2", 4, testGitSHA2, "", []byte("bundle-seq-4"))

	// Reopen and verify both platforms survived restart.
	reopened, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	fps, err := reopened.GetFingerprints(ctx)
	if err != nil {
		t.Fatalf("GetFingerprints: %v", err)
	}
	if len(fps) != 2 || fps[updates.PlatformIOS].BuildNumber != 35000010 || fps[updates.PlatformAndroid].BuildNumber != 35000004 {
		t.Fatalf("unexpected fingerprints after restart: %+v", fps)
	}
	dss, err := reopened.GetDeliveryStates(ctx)
	if err != nil {
		t.Fatalf("GetDeliveryStates: %v", err)
	}
	if len(dss) != 2 || dss[updates.PlatformIOS].DeliverySequence != 501 || dss[updates.PlatformAndroid].DeliverySequence != 1 {
		t.Fatalf("unexpected delivery states after restart: %+v", dss)
	}
}

func TestFileStoreRetention5x3And30DayGraceGC(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	clk := newTestClock(start)

	store, err := updates.OpenFileStore(updates.FileStoreConfig{
		DataDir: dataDir,
		Now:     clk.Now,
	})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}
	ctx := context.Background()

	// Publish 6 updates on iOS runtime rt-1 -> oldest (seq 1) must be evicted beyond 5 updates,
	// while seq 2..6 stay referenced.
	var rt1Assets []string
	sharedCrossPlatformBytes := []byte("shared-ios-and-android-asset")
	var sharedSHA string
	for seq := int64(1); seq <= 6; seq++ {
		clk.Advance(time.Hour)
		if seq == 1 {
			_, shas := publishDirect(t, store, updates.PlatformIOS, "rt-1", seq, testGitSHA1, "",
				[]byte(fmt.Sprintf("rt1-only-seq-%d", seq)), sharedCrossPlatformBytes)
			rt1Assets = append(rt1Assets, shas[0])
			sharedSHA = shas[1]
		} else {
			_, shas := publishDirect(t, store, updates.PlatformIOS, "rt-1", seq, testGitSHA1, "",
				[]byte(fmt.Sprintf("rt1-only-seq-%d", seq)))
			rt1Assets = append(rt1Assets, shas[0])
		}
	}

	// Also reference sharedCrossPlatformBytes from Android so iOS eviction must NOT retire it.
	publishDirect(t, store, updates.PlatformAndroid, "android-rt-1", 1, testGitSHA1, "", sharedCrossPlatformBytes)

	// seq 1's exclusive asset was retired at seq 6's publish time; seq 2..6's assets are still referenced.
	// Advance 29d 23h 59m 59s -> seq 1 asset MUST STILL BE SERVABLE!
	clk.Advance(30*24*time.Hour - time.Second)
	gcRes, err := store.RunGC(ctx)
	if err != nil {
		t.Fatalf("RunGC before 30d: %v", err)
	}
	if gcRes.DeletedAssets != 0 {
		t.Fatalf("expected 0 deleted assets before 30d boundary, got %+v", gcRes)
	}
	a1, err := store.GetAsset(ctx, rt1Assets[0])
	if err != nil {
		t.Fatalf("expected retired asset to remain servable at 30d-1s: %v", err)
	}
	_ = a1.Body.Close()

	// Advance 1 more second (exactly 30d) -> seq 1 asset MUST be deleted, while seq 2..6 and sharedSHA remain!
	clk.Advance(time.Second)
	gcRes, err = store.RunGC(ctx)
	if err != nil {
		t.Fatalf("RunGC at 30d: %v", err)
	}
	if gcRes.DeletedAssets != 1 {
		t.Fatalf("expected 1 deleted asset at 30d boundary, got %+v", gcRes)
	}
	if _, err := store.GetAsset(ctx, rt1Assets[0]); !errors.Is(err, updates.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for expired asset, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, "assets", rt1Assets[0])); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected expired asset file removed from disk, stat err=%v", err)
	}
	// seq 2 asset (5th retained update) and shared cross-platform asset must still exist!
	for _, keepSHA := range []string{rt1Assets[1], rt1Assets[5], sharedSHA} {
		a, err := store.GetAsset(ctx, keepSHA)
		if err != nil {
			t.Fatalf("expected asset %s to remain present: %v", keepSHA, err)
		}
		_ = a.Body.Close()
	}

	// Now publish 3 MORE runtimes on iOS (rt-2, rt-3, rt-4) -> rt-1 is the 4th oldest and must be evicted!
	_, rt2SHAs := publishDirect(t, store, updates.PlatformIOS, "rt-2", 7, testGitSHA1, "", []byte("rt2-bundle"))
	_, rt3SHAs := publishDirect(t, store, updates.PlatformIOS, "rt-3", 8, testGitSHA1, "", []byte("rt3-bundle"))
	_, rt4SHAs := publishDirect(t, store, updates.PlatformIOS, "rt-4", 9, testGitSHA1, "", []byte("rt4-bundle"))

	// rt-1 must no longer serve an active manifest, while rt-2, rt-3, rt-4 do!
	if _, err := store.GetActiveUpdate(ctx, updates.PlatformIOS, "rt-1"); !errors.Is(err, updates.ErrNotFound) {
		t.Fatalf("expected rt-1 evicted beyond 3 runtimes, got %v", err)
	}
	for _, rv := range []string{"rt-2", "rt-3", "rt-4"} {
		if _, err := store.GetActiveUpdate(ctx, updates.PlatformIOS, rv); err != nil {
			t.Fatalf("expected active runtime %s preserved: %v", rv, err)
		}
	}

	// Resurrection check: rt-1's seq 2 asset (rt1Assets[1]) is now retired.
	// Advance 15 days, then re-reference rt1Assets[1] in rt-4!
	clk.Advance(15 * 24 * time.Hour)
	publishDirect(t, store, updates.PlatformIOS, "rt-4", 10, testGitSHA2, "", []byte("rt1-only-seq-2"))

	// Advance another 20 days (35 days since rt-1 was evicted):
	// - rt1Assets[2..5] (never re-referenced) MUST be deleted!
	// - rt1Assets[1] (re-referenced by rt-4) MUST SURVIVE!
	// - rt2, rt3, rt4 assets and Android's sharedSHA MUST SURVIVE!
	clk.Advance(20 * 24 * time.Hour)
	gcRes, err = store.RunGC(ctx)
	if err != nil {
		t.Fatalf("RunGC after rt-1 eviction + 35d: %v", err)
	}
	if gcRes.DeletedAssets != 4 { // rt1Assets[2], [3], [4], [5]
		t.Fatalf("expected 4 deleted assets from evicted rt-1, got %+v", gcRes)
	}
	for _, gone := range rt1Assets[2:] {
		if _, err := store.GetAsset(ctx, gone); !errors.Is(err, updates.ErrNotFound) {
			t.Fatalf("expected evicted rt-1 asset %s deleted, got %v", gone, err)
		}
	}
	for _, alive := range []string{rt1Assets[1], rt2SHAs[0], rt3SHAs[0], rt4SHAs[0], sharedSHA} {
		a, err := store.GetAsset(ctx, alive)
		if err != nil {
			t.Fatalf("expected live/resurrected/shared asset %s to survive: %v", alive, err)
		}
		_ = a.Body.Close()
	}
}

func TestFileStoreInterruptedWriteRecoveryAndCorruptState(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC))
	store, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}

	_, shas := publishDirect(t, store, updates.PlatformIOS, "fp-1", 1, testGitSHA1, "", []byte("committed-bundle"))

	// Simulate crash leftovers: temp state file, orphaned asset, orphaned manifest, orphaned staging subdir.
	tmpState := filepath.Join(dataDir, ".tmp-interrupted-state")
	orphanAsset := filepath.Join(dataDir, "assets", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
	orphanManifest := filepath.Join(dataDir, "manifests", "ios-99-orphan.json")
	orphanStaging := filepath.Join(dataDir, "staging", "outpost-updates-publish-crashed")
	if err := os.WriteFile(tmpState, []byte("{partial"), 0o600); err != nil {
		t.Fatalf("write tmpState: %v", err)
	}
	if err := os.WriteFile(orphanAsset, []byte("orphan"), 0o600); err != nil {
		t.Fatalf("write orphanAsset: %v", err)
	}
	if err := os.WriteFile(orphanManifest, []byte("{}"), 0o600); err != nil {
		t.Fatalf("write orphanManifest: %v", err)
	}
	if err := os.MkdirAll(orphanStaging, 0o700); err != nil {
		t.Fatalf("mkdir orphanStaging: %v", err)
	}
	if err := os.WriteFile(filepath.Join(orphanStaging, "part"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write orphan staging file: %v", err)
	}

	reopened, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("reopen after crash leftovers: %v", err)
	}

	// Committed update and asset must survive intact.
	if _, err := reopened.GetActiveUpdate(context.Background(), updates.PlatformIOS, "fp-1"); err != nil {
		t.Fatalf("committed update lost: %v", err)
	}
	a, err := reopened.GetAsset(context.Background(), shas[0])
	if err != nil {
		t.Fatalf("committed asset lost: %v", err)
	}
	_ = a.Body.Close()

	// All crash leftovers must be cleaned up.
	for _, p := range []string{tmpState, orphanAsset, orphanManifest, orphanStaging} {
		if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected crash leftover %s cleaned up, stat err=%v", p, err)
		}
	}

	// Corrupt state.json must fail loudly rather than silently wiping state.
	corruptDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(corruptDir, "state.json"), []byte("{not-json"), 0o600); err != nil {
		t.Fatalf("write corrupt state: %v", err)
	}
	if _, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: corruptDir, Now: clk.Now}); err == nil {
		t.Fatalf("expected OpenFileStore to reject corrupt state.json")
	}
}

func TestFileStoreConcurrentPublishesAndIdempotentRace(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC))
	store, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}

	// Race 8 goroutines publishing the exact same Idempotency-Key + seq 1 concurrently.
	// Exactly 1 should commit (Deduplicated=false) and 7 should deduplicate (Deduplicated=true),
	// and the committed manifest + asset must remain intact afterwards!
	const workers = 8
	bundleBytes := []byte("concurrent-idempotent-bundle")
	manifestBytes := []byte(`{"id":"11111111-1111-4111-8111-000000000001","runtimeVersion":"fp-race"}`)

	startCh := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	dedups := make(chan bool, workers)

	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			stageDir := filepath.Join(store.StagingDir(), fmt.Sprintf("race-%d", idx))
			asset := makeStagedAsset(t, stageDir, bundleBytes, "application/javascript")
			defer func() { _ = os.RemoveAll(stageDir) }()

			<-startCh
			res, err := store.PublishUpdate(context.Background(), updates.PublishRequest{
				Platform:        updates.PlatformIOS,
				RuntimeVersion:  "fp-race",
				UpdateID:        "11111111-1111-4111-8111-000000000001",
				GitSHA:          testGitSHA1,
				PublishSequence: 1,
				IdempotencyKey:  "same-key-race",
				Signature:       `sig="AAAA", keyid="main", alg="rsa-v1_5-sha256"`,
				ManifestBytes:   manifestBytes,
				Assets:          []updates.PublishAsset{asset},
			})
			if err != nil {
				errs <- err
				return
			}
			dedups <- res.Deduplicated
		}(i)
	}
	close(startCh)
	wg.Wait()
	close(errs)
	close(dedups)

	for err := range errs {
		t.Fatalf("concurrent idempotent publish error: %v", err)
	}
	committedCount := 0
	dedupCount := 0
	for d := range dedups {
		if d {
			dedupCount++
		} else {
			committedCount++
		}
	}
	if committedCount != 1 || dedupCount != workers-1 {
		t.Fatalf("expected 1 commit and %d dedups, got commits=%d dedups=%d", workers-1, committedCount, dedupCount)
	}

	// Verify manifest and asset are intact and reopen cleanly.
	reopened, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("reopen after race: %v", err)
	}
	u, err := reopened.GetActiveUpdate(context.Background(), updates.PlatformIOS, "fp-race")
	if err != nil {
		t.Fatalf("GetActiveUpdate after race: %v", err)
	}
	if !bytes.Equal(u.ManifestBytes, manifestBytes) {
		t.Fatalf("manifest bytes mismatch after race")
	}
}

func TestFileStoreActiveNativeRuntimeNeverEvicted(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC))
	store, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}
	ctx := context.Background()

	// Register live native runtime fp-live and publish one OTA to it.
	if _, err := store.PutFingerprint(ctx, updates.PutFingerprintRequest{
		Platform:       updates.PlatformIOS,
		Fingerprint:    "fp-live",
		BuildNumber:    35000002,
		NativeGitSHA:   testGitSHA1,
		NativeSequence: 1,
	}); err != nil {
		t.Fatalf("PutFingerprint fp-live: %v", err)
	}
	publishDirect(t, store, updates.PlatformIOS, "fp-live", 1, testGitSHA1, "", []byte("fp-live-bundle"))

	// Publish OTAs to 3 unrelated/unregistered runtimes with higher publish sequences.
	publishDirect(t, store, updates.PlatformIOS, "stray-1", 2, testGitSHA1, "", []byte("stray-1-bundle"))
	publishDirect(t, store, updates.PlatformIOS, "stray-2", 3, testGitSHA1, "", []byte("stray-2-bundle"))
	publishDirect(t, store, updates.PlatformIOS, "stray-3", 4, testGitSHA1, "", []byte("stray-3-bundle"))

	// Active native runtime fp-live MUST still be retained; stray-1 (oldest non-native) is evicted.
	if _, err := store.GetActiveUpdate(ctx, updates.PlatformIOS, "fp-live"); err != nil {
		t.Fatalf("expected active registered native runtime fp-live to be retained, got %v", err)
	}
	if _, err := store.GetActiveUpdate(ctx, updates.PlatformIOS, "stray-1"); !errors.Is(err, updates.ErrNotFound) {
		t.Fatalf("expected oldest stray runtime stray-1 evicted, got %v", err)
	}
	for _, rv := range []string{"stray-2", "stray-3"} {
		if _, err := store.GetActiveUpdate(ctx, updates.PlatformIOS, rv); err != nil {
			t.Fatalf("expected remaining slot runtime %s retained, got %v", rv, err)
		}
	}
}

func TestFileStoreIdempotencyTTLExpirationAndCompactState(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC))
	store, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}
	ctx := context.Background()

	publishDirect(t, store, updates.PlatformIOS, "fp-1", 1, testGitSHA1, "ttl-key-1", []byte("ttl-bundle"))

	// state.json should be compact single-line JSON (not pretty-printed).
	rawState, err := os.ReadFile(filepath.Join(dataDir, "state.json"))
	if err != nil {
		t.Fatalf("read state.json: %v", err)
	}
	if bytes.Count(bytes.TrimRight(rawState, "\n"), []byte("\n")) != 0 {
		t.Fatalf("expected compact single-line state.json, got multiline:\n%s", string(rawState))
	}

	// Advance past 7-day Idempotency-Key TTL and run GC.
	clk.Advance(7*24*time.Hour + time.Minute)
	if _, err := store.RunGC(ctx); err != nil {
		t.Fatalf("RunGC after idempotency TTL: %v", err)
	}

	// Reusing the expired key on a new higher sequence should now commit (not conflict!).
	publishDirect(t, store, updates.PlatformIOS, "fp-1", 2, testGitSHA2, "ttl-key-1", []byte("ttl-bundle-2"))
}

func TestFileStoreMissingManifestQuarantinedOnRestart(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC))
	store, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}
	ctx := context.Background()

	uid1, _ := publishDirect(t, store, updates.PlatformIOS, "rt-broken", 1, testGitSHA1, "", []byte("broken-bundle"))
	publishDirect(t, store, updates.PlatformIOS, "rt-healthy", 2, testGitSHA2, "", []byte("healthy-bundle"))

	// Delete rt-broken's manifest file out from under the store.
	missingManifest := filepath.Join(dataDir, "manifests", fmt.Sprintf("ios-1-%s.json", uid1))
	if err := os.Remove(missingManifest); err != nil {
		t.Fatalf("remove manifest: %v", err)
	}

	// Reopening must NOT refuse to boot; it quarantines the broken record and serves rt-healthy.
	reopened, err := updates.OpenFileStore(updates.FileStoreConfig{DataDir: dataDir, Now: clk.Now})
	if err != nil {
		t.Fatalf("OpenFileStore should boot cleanly despite missing manifest: %v", err)
	}
	if _, err := reopened.GetActiveUpdate(ctx, updates.PlatformIOS, "rt-broken"); !errors.Is(err, updates.ErrNotFound) {
		t.Fatalf("expected quarantined rt-broken to return ErrNotFound, got %v", err)
	}
	if _, err := reopened.GetActiveUpdate(ctx, updates.PlatformIOS, "rt-healthy"); err != nil {
		t.Fatalf("expected healthy runtime preserved after quarantine: %v", err)
	}
}
