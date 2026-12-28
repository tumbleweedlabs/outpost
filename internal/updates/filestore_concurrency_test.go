package updates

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
)

// TestFileStoreConcurrentGCDoesNotDeleteInFlightPublishBlob deterministically
// pauses an in-progress publish right after staging/pinning (via beforeCommitHook)
// while RunGC executes at T+31d on a previously retired blob referenced by the
// in-progress publish. Zero time.Sleep waits are used.
func TestFileStoreConcurrentGCDoesNotDeleteInFlightPublishBlob(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	nowFn := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clkMu.Lock()
		defer clkMu.Unlock()
		now = now.Add(d)
	}

	store, err := OpenFileStore(FileStoreConfig{
		DataDir: dataDir,
		Now:     nowFn,
	})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}

	ctx := context.Background()
	sharedContent := []byte("retired-then-republished-under-gc-race")
	sum := sha256.Sum256(sharedContent)
	sharedHex := hex.EncodeToString(sum[:])
	sharedB64 := base64.RawURLEncoding.EncodeToString(sum[:])

	makeAsset := func(dir string, content []byte) PublishAsset {
		s := sha256.Sum256(content)
		h := hex.EncodeToString(s[:])
		b := base64.RawURLEncoding.EncodeToString(s[:])
		_ = os.MkdirAll(dir, 0o700)
		p := filepath.Join(dir, h+".staged")
		if err := os.WriteFile(p, content, 0o600); err != nil {
			t.Fatalf("write staged: %v", err)
		}
		return PublishAsset{
			SHA256:        h,
			Base64URLHash: b,
			ContentType:   "application/javascript",
			Size:          int64(len(content)),
			StagedPath:    p,
			Open:          func() (io.ReadCloser, error) { return os.Open(p) },
		}
	}

	// Publish seq 1 with sharedContent, then seq 2..6 with other content so seq 1 is evicted
	// and sharedContent becomes retired.
	const sha1 = "0123456789abcdef0123456789abcdef01234567"
	for seq := int64(1); seq <= 6; seq++ {
		dir := filepath.Join(store.StagingDir(), fmt.Sprintf("init-%d", seq))
		content := sharedContent
		if seq > 1 {
			content = []byte(fmt.Sprintf("other-seq-%d", seq))
		}
		a := makeAsset(dir, content)
		_, err := store.PublishUpdate(ctx, PublishRequest{
			Platform:        PlatformIOS,
			RuntimeVersion:  "fp-1",
			UpdateID:        fmt.Sprintf("11111111-1111-4111-8111-%012d", seq),
			GitSHA:          sha1,
			PublishSequence: seq,
			Signature:       fmt.Sprintf(`sig="AAAA%04d", keyid="main", alg="rsa-v1_5-sha256"`, seq),
			ManifestBytes:   []byte(fmt.Sprintf(`{"id":"11111111-1111-4111-8111-%012d"}`, seq)),
			Assets:          []PublishAsset{a},
		})
		_ = os.RemoveAll(dir)
		if err != nil {
			t.Fatalf("init publish %d: %v", seq, err)
		}
	}

	// Advance 31 days so sharedContent is past the 30-day grace window and eligible for GC!
	advance(31 * 24 * time.Hour)

	inFlight := make(chan struct{})
	resumePublish := make(chan struct{})
	store.beforeCommitHook = func() {
		close(inFlight)
		<-resumePublish
	}

	// Start seq 7 publish re-referencing sharedContent; it will pin sharedHex and pause in beforeCommitHook.
	pubDone := make(chan error, 1)
	go func() {
		dir := filepath.Join(store.StagingDir(), "inflight-7")
		a := makeAsset(dir, sharedContent)
		defer func() { _ = os.RemoveAll(dir) }()
		_, err := store.PublishUpdate(ctx, PublishRequest{
			Platform:        PlatformIOS,
			RuntimeVersion:  "fp-1",
			UpdateID:        "11111111-1111-4111-8111-000000000007",
			GitSHA:          sha1,
			PublishSequence: 7,
			Signature:       `sig="AAAA0007", keyid="main", alg="rsa-v1_5-sha256"`,
			ManifestBytes:   []byte(`{"id":"11111111-1111-4111-8111-000000000007"}`),
			Assets:          []PublishAsset{a},
		})
		pubDone <- err
	}()

	// Wait until seq 7 has pinned sharedHex and paused before commit.
	<-inFlight

	// Run GC concurrently! It MUST detect the pin and NOT delete sharedHex!
	gcRes, err := store.RunGC(ctx)
	if err != nil {
		close(resumePublish)
		t.Fatalf("RunGC while publish in flight: %v", err)
	}
	if gcRes.DeletedAssets != 0 || gcRes.PinnedAssets != 1 {
		close(resumePublish)
		t.Fatalf("expected GC to skip 1 pinned asset and delete 0, got %+v", gcRes)
	}

	// Resume seq 7 commit and clear hook.
	store.beforeCommitHook = nil
	close(resumePublish)
	if err := <-pubDone; err != nil {
		t.Fatalf("in-flight publish failed: %v", err)
	}

	// Verify sharedContent is live, un-retired, and survives subsequent GC!
	gcAfter, err := store.RunGC(ctx)
	if err != nil {
		t.Fatalf("RunGC after commit: %v", err)
	}
	if gcAfter.DeletedAssets != 0 {
		t.Fatalf("expected 0 deleted assets after commit re-referenced blob, got %+v", gcAfter)
	}
	gotAsset, err := store.GetAsset(ctx, sharedHex)
	if err != nil {
		t.Fatalf("GetAsset after concurrent GC + publish: %v", err)
	}
	defer gotAsset.Body.Close()
	gotBytes, err := io.ReadAll(gotAsset.Body)
	if err != nil {
		t.Fatalf("read asset: %v", err)
	}
	if !bytes.Equal(gotBytes, sharedContent) || sharedB64 == "" {
		t.Fatalf("asset content mismatch: got %q", gotBytes)
	}
}

// TestFileStoreGCBeforePinInterleaving forces the exact GC-decided-before-pin
// interleaving: RunGC commits removal of expired blob X and pauses in
// beforeUnlinkHook (while assets/X is still on disk) while a concurrent
// PublishUpdate referencing X begins. Because PublishUpdate takes s.mu.RLock
// around pinning and re-verifies assets under s.mu.Lock, it waits for GC's
// unlink to finish, stages X fresh from StagedPath, and commits cleanly with X
// physically present on disk.
func TestFileStoreGCBeforePinInterleaving(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	var clkMu sync.Mutex
	nowFn := func() time.Time {
		clkMu.Lock()
		defer clkMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clkMu.Lock()
		defer clkMu.Unlock()
		now = now.Add(d)
	}

	store, err := OpenFileStore(FileStoreConfig{DataDir: dataDir, Now: nowFn})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}
	ctx := context.Background()

	sharedContent := []byte("gc-before-pin-interleaving-blob")
	sum := sha256.Sum256(sharedContent)
	sharedHex := hex.EncodeToString(sum[:])

	makeAsset := func(dir string, content []byte) PublishAsset {
		s := sha256.Sum256(content)
		h := hex.EncodeToString(s[:])
		b := base64.RawURLEncoding.EncodeToString(s[:])
		_ = os.MkdirAll(dir, 0o700)
		p := filepath.Join(dir, h+".staged")
		if err := os.WriteFile(p, content, 0o600); err != nil {
			t.Fatalf("write staged: %v", err)
		}
		return PublishAsset{
			SHA256:        h,
			Base64URLHash: b,
			ContentType:   "application/javascript",
			Size:          int64(len(content)),
			StagedPath:    p,
			Open:          func() (io.ReadCloser, error) { return os.Open(p) },
		}
	}

	const sha1 = "0123456789abcdef0123456789abcdef01234567"
	for seq := int64(1); seq <= 6; seq++ {
		dir := filepath.Join(store.StagingDir(), fmt.Sprintf("init-%d", seq))
		content := sharedContent
		if seq > 1 {
			content = []byte(fmt.Sprintf("other-seq-%d", seq))
		}
		a := makeAsset(dir, content)
		_, err := store.PublishUpdate(ctx, PublishRequest{
			Platform:        PlatformIOS,
			RuntimeVersion:  "fp-1",
			UpdateID:        fmt.Sprintf("22222222-2222-4222-8222-%012d", seq),
			GitSHA:          sha1,
			PublishSequence: seq,
			Signature:       fmt.Sprintf(`sig="BBBB%04d", keyid="main", alg="rsa-v1_5-sha256"`, seq),
			ManifestBytes:   []byte(fmt.Sprintf(`{"id":"22222222-2222-4222-8222-%012d"}`, seq)),
			Assets:          []PublishAsset{a},
		})
		_ = os.RemoveAll(dir)
		if err != nil {
			t.Fatalf("init publish %d: %v", seq, err)
		}
	}

	advance(31 * 24 * time.Hour)

	gcPaused := make(chan struct{})
	resumeGC := make(chan struct{})
	store.beforeUnlinkHook = func() {
		close(gcPaused)
		<-resumeGC
	}

	gcDone := make(chan error, 1)
	go func() {
		_, err := store.RunGC(ctx)
		gcDone <- err
	}()

	// Wait until GC has committed state.json removing sharedHex, BEFORE unlinking assets/sharedHex.
	<-gcPaused

	pubDone := make(chan error, 1)
	go func() {
		dir := filepath.Join(store.StagingDir(), "race-republish-7")
		a := makeAsset(dir, sharedContent)
		defer func() { _ = os.RemoveAll(dir) }()
		_, err := store.PublishUpdate(ctx, PublishRequest{
			Platform:        PlatformIOS,
			RuntimeVersion:  "fp-1",
			UpdateID:        "22222222-2222-4222-8222-000000000007",
			GitSHA:          sha1,
			PublishSequence: 7,
			Signature:       `sig="BBBB0007", keyid="main", alg="rsa-v1_5-sha256"`,
			ManifestBytes:   []byte(`{"id":"22222222-2222-4222-8222-000000000007"}`),
			Assets:          []PublishAsset{a},
		})
		pubDone <- err
	}()

	// Release GC so it unlinks assets/sharedHex and releases s.mu.Lock; PublishUpdate then proceeds.
	store.beforeUnlinkHook = nil
	close(resumeGC)

	if err := <-gcDone; err != nil {
		t.Fatalf("RunGC failed: %v", err)
	}
	if err := <-pubDone; err != nil {
		t.Fatalf("concurrent PublishUpdate failed: %v", err)
	}

	gotAsset, err := store.GetAsset(ctx, sharedHex)
	if err != nil {
		t.Fatalf("expected republished asset %s present on disk after GC race: %v", sharedHex, err)
	}
	defer gotAsset.Body.Close()
	gotBytes, err := io.ReadAll(gotAsset.Body)
	if err != nil {
		t.Fatalf("read asset: %v", err)
	}
	if !bytes.Equal(gotBytes, sharedContent) {
		t.Fatalf("asset bytes mismatch: got %q", gotBytes)
	}
}

// TestFileStorePostRenameSyncFailurePreservesCommittedState verifies that if
// parent-directory fsync fails AFTER state.json has already been atomically
// renamed, FileStore keeps its in-memory state aligned with disk, does NOT
// delete the committed manifest or assets, and reopens cleanly on restart.
func TestFileStorePostRenameSyncFailurePreservesCommittedState(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	now := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)
	store, err := OpenFileStore(FileStoreConfig{
		DataDir: dataDir,
		Now:     func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}

	syncErr := errors.New("injected parent dir fsync failure")
	store.syncDirFn = func(dir string) error {
		if dir == store.dataDir {
			return syncErr
		}
		return syncDir(dir)
	}

	content := []byte("post-rename-sync-failure-bundle")
	s := sha256.Sum256(content)
	shaHex := hex.EncodeToString(s[:])
	stageDir := filepath.Join(store.StagingDir(), "post-rename-1")
	_ = os.MkdirAll(stageDir, 0o700)
	p := filepath.Join(stageDir, shaHex+".staged")
	if err := os.WriteFile(p, content, 0o600); err != nil {
		t.Fatalf("write staged: %v", err)
	}
	defer func() { _ = os.RemoveAll(stageDir) }()

	manifestBytes := []byte(`{"id":"33333333-3333-4333-8333-000000000001"}`)
	_, err = store.PublishUpdate(context.Background(), PublishRequest{
		Platform:        PlatformIOS,
		RuntimeVersion:  "fp-sync",
		UpdateID:        "33333333-3333-4333-8333-000000000001",
		GitSHA:          "0123456789abcdef0123456789abcdef01234567",
		PublishSequence: 1,
		Signature:       `sig="CCCC0001", keyid="main", alg="rsa-v1_5-sha256"`,
		ManifestBytes:   manifestBytes,
		Assets: []PublishAsset{{
			SHA256:        shaHex,
			Base64URLHash: base64.RawURLEncoding.EncodeToString(s[:]),
			ContentType:   "application/javascript",
			Size:          int64(len(content)),
			StagedPath:    p,
			Open:          func() (io.ReadCloser, error) { return os.Open(p) },
		}},
	})
	if !errors.Is(err, syncErr) {
		t.Fatalf("expected injected syncErr, got %v", err)
	}

	// Both live in-memory store AND reopened store after restart must see the committed manifest & asset intact.
	for _, label := range []string{"in-memory", "reopened"} {
		st := store
		if label == "reopened" {
			reopened, err := OpenFileStore(FileStoreConfig{
				DataDir: dataDir,
				Now:     func() time.Time { return now },
			})
			if err != nil {
				t.Fatalf("reopen after post-rename sync failure: %v", err)
			}
			st = reopened
		}
		u, err := st.GetActiveUpdate(context.Background(), PlatformIOS, "fp-sync")
		if err != nil || !bytes.Equal(u.ManifestBytes, manifestBytes) {
			t.Fatalf("%s GetActiveUpdate: err=%v update=%+v", label, err, u)
		}
		a, err := st.GetAsset(context.Background(), shaHex)
		if err != nil {
			t.Fatalf("%s GetAsset: %v", label, err)
		}
		b, _ := io.ReadAll(a.Body)
		_ = a.Body.Close()
		if !bytes.Equal(b, content) {
			t.Fatalf("%s asset bytes mismatch", label)
		}
	}
}
