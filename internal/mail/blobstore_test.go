package mail

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestBlobStorePutGetDedupeAndIntegrity(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	bs, err := NewBlobStore(dir)
	if err != nil {
		t.Fatalf("NewBlobStore: %v", err)
	}
	t.Cleanup(func() { _ = bs.Close() })

	payload := []byte(strings.Repeat("From: alice@example.test\r\nSubject: Hello\r\n\r\nRepeated body content.\r\n", 40))
	wantSum := sha256.Sum256(payload)
	wantHex := hex.EncodeToString(wantSum[:])

	meta1, err := bs.Put("ws_alpha", payload)
	if err != nil {
		t.Fatalf("Put 1: %v", err)
	}
	if meta1.SHA256 != wantHex {
		t.Fatalf("SHA256 = %q, want %q", meta1.SHA256, wantHex)
	}
	if meta1.RawBytes != int64(len(payload)) {
		t.Fatalf("RawBytes = %d, want %d", meta1.RawBytes, len(payload))
	}
	if meta1.CompressedBytes <= 0 || meta1.CompressedBytes >= meta1.RawBytes {
		t.Fatalf("expected zstd compression to shrink repetitive payload: raw=%d compressed=%d", meta1.RawBytes, meta1.CompressedBytes)
	}
	if !bs.Has("ws_alpha", wantHex) {
		t.Fatal("Has returned false after Put")
	}

	// Verify on-disk file starts with zstd magic bytes (28 B5 2F FD).
	diskPath, err := bs.Path("ws_alpha", wantHex)
	if err != nil {
		t.Fatalf("Path: %v", err)
	}
	onDisk, err := os.ReadFile(diskPath)
	if err != nil {
		t.Fatalf("ReadFile(%s): %v", diskPath, err)
	}
	zstdMagic := []byte{0x28, 0xb5, 0x2f, 0xfd}
	if !bytes.HasPrefix(onDisk, zstdMagic) {
		t.Fatalf("on-disk blob does not have zstd magic header: got %x", onDisk[:min(4, len(onDisk))])
	}

	// Deduplication: putting identical payload again returns same digest and compressed size.
	meta2, err := bs.Put("ws_alpha", payload)
	if err != nil {
		t.Fatalf("Put 2: %v", err)
	}
	if meta2 != meta1 {
		t.Fatalf("dedupe Put mismatch: %+v vs %+v", meta2, meta1)
	}

	// Round-trip Get returns exact original bytes.
	got, err := bs.Get("ws_alpha", wantHex)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatal("Get returned different bytes")
	}

	// Workspace isolation: ws_beta cannot read ws_alpha's blob.
	if bs.Has("ws_beta", wantHex) {
		t.Fatal("ws_beta should not see ws_alpha blob")
	}
	if _, err := bs.Get("ws_beta", wantHex); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Get across workspace = %v, want ErrBlobNotFound", err)
	}

	// Reject path traversal or invalid digests.
	if _, err := bs.Get("../escape", wantHex); err == nil {
		t.Fatal("expected error for invalid workspaceID")
	}
	if _, err := bs.Get("ws_alpha", "../../etc/passwd"); err == nil {
		t.Fatal("expected error for invalid sha256")
	}

	// Corrupt blob detection.
	corruptPayload := bs.enc.EncodeAll([]byte("tampered"), nil)
	if err := os.WriteFile(diskPath, corruptPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := bs.Get("ws_alpha", wantHex); !errors.Is(err, ErrBlobCorrupt) {
		t.Fatalf("Get on tampered blob = %v, want ErrBlobCorrupt", err)
	}

	// Delete removes the blob cleanly.
	if err := bs.Delete("ws_alpha", wantHex); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if bs.Has("ws_alpha", wantHex) {
		t.Fatal("blob still exists after Delete")
	}
}
