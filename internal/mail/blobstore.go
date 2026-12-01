package mail

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"
)

const (
	maxBlobDecompressedBytes = 64 << 20 // 64 MiB safety cap for a single cached RFC 5322 message
)

var (
	// ErrBlobNotFound indicates no cached blob exists for the given Workspace and digest.
	ErrBlobNotFound = errors.New("mail blob not found")
	// ErrBlobCorrupt indicates a cached blob failed zstd decoding or SHA-256 verification.
	ErrBlobCorrupt = errors.New("mail blob failed integrity check")
	// ErrInvalidBlobKey indicates a malformed Workspace ID or SHA-256 digest.
	ErrInvalidBlobKey = errors.New("invalid mail blob key")
)

// BlobMeta describes a raw message or part stored in BlobStore.
type BlobMeta struct {
	SHA256          string
	RawBytes        int64
	CompressedBytes int64
}

// BlobStore is a Workspace-partitioned, SHA-256 content-addressed, zstd-compressed
// store for raw RFC 5322 messages and extracted attachment blobs under
// <data_dir>/cache/mail/<workspace_id>/<sha256[:2]>/<sha256>.zst.
type BlobStore struct {
	root string
	enc  *zstd.Encoder
	dec  *zstd.Decoder
}

// NewBlobStore opens or creates a BlobStore rooted at dir.
func NewBlobStore(dir string) (*BlobStore, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("mail: blob store root directory is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("mail: create blob store root: %w", err)
	}
	// Decoded parts are removed when their response ends; any left here
	// are from a process that stopped mid-response.
	if err := os.RemoveAll(filepath.Join(dir, ".parts")); err != nil {
		return nil, fmt.Errorf("mail: clear part directory: %w", err)
	}
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))
	if err != nil {
		return nil, fmt.Errorf("mail: init zstd encoder: %w", err)
	}
	dec, err := zstd.NewReader(nil, zstd.WithDecoderMaxMemory(maxBlobDecompressedBytes))
	if err != nil {
		_ = enc.Close()
		return nil, fmt.Errorf("mail: init zstd decoder: %w", err)
	}
	return &BlobStore{root: dir, enc: enc, dec: dec}, nil
}

// Close releases zstd encoder and decoder resources.
func (b *BlobStore) Close() error {
	if b == nil {
		return nil
	}
	if b.dec != nil {
		b.dec.Close()
	}
	if b.enc != nil {
		return b.enc.Close()
	}
	return nil
}

// Path returns the validated on-disk path for (workspaceID, sha256Hex).
func (b *BlobStore) Path(workspaceID, sha256Hex string) (string, error) {
	if err := validateWorkspaceKey(workspaceID); err != nil {
		return "", err
	}
	if !isLowerHexSHA256(sha256Hex) {
		return "", fmt.Errorf("%w: invalid sha256 digest", ErrInvalidBlobKey)
	}
	return filepath.Join(b.root, workspaceID, sha256Hex[:2], sha256Hex+".zst"), nil
}

// Put stores raw bytes compressed with zstd under their SHA-256 digest.
// Identical content within the same Workspace is deduplicated automatically.
func (b *BlobStore) Put(workspaceID string, raw []byte) (BlobMeta, error) {
	if err := validateWorkspaceKey(workspaceID); err != nil {
		return BlobMeta{}, err
	}
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	target, err := b.Path(workspaceID, digest)
	if err != nil {
		return BlobMeta{}, err
	}

	if fi, err := os.Stat(target); err == nil && fi.Mode().IsRegular() {
		return BlobMeta{
			SHA256:          digest,
			RawBytes:        int64(len(raw)),
			CompressedBytes: fi.Size(),
		}, nil
	}

	shardDir := filepath.Dir(target)
	if err := os.MkdirAll(shardDir, 0o700); err != nil {
		return BlobMeta{}, fmt.Errorf("mail: create blob shard dir: %w", err)
	}

	compressed := b.enc.EncodeAll(raw, make([]byte, 0, len(raw)/2+64))

	tmp, err := os.CreateTemp(shardDir, digest+".*.tmp")
	if err != nil {
		return BlobMeta{}, fmt.Errorf("mail: create temp blob: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(compressed); err != nil {
		_ = tmp.Close()
		return BlobMeta{}, fmt.Errorf("mail: write temp blob: %w", err)
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return BlobMeta{}, fmt.Errorf("mail: chmod temp blob: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return BlobMeta{}, fmt.Errorf("mail: close temp blob: %w", err)
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return BlobMeta{}, fmt.Errorf("mail: commit blob: %w", err)
	}
	cleanup = false

	return BlobMeta{
		SHA256:          digest,
		RawBytes:        int64(len(raw)),
		CompressedBytes: int64(len(compressed)),
	}, nil
}

// Get reads, decompresses, and SHA-256 verifies a cached blob.
func (b *BlobStore) Get(workspaceID, sha256Hex string) ([]byte, error) {
	target, err := b.Path(workspaceID, sha256Hex)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(target)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrBlobNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("mail: open blob: %w", err)
	}
	defer func() { _ = f.Close() }()

	compressed, err := io.ReadAll(io.LimitReader(f, maxBlobDecompressedBytes+1))
	if err != nil {
		return nil, fmt.Errorf("mail: read blob: %w", err)
	}
	if len(compressed) > maxBlobDecompressedBytes {
		return nil, fmt.Errorf("%w: blob exceeds size limit", ErrBlobCorrupt)
	}

	raw, err := b.dec.DecodeAll(compressed, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrBlobCorrupt, err)
	}
	if len(raw) > maxBlobDecompressedBytes {
		return nil, fmt.Errorf("%w: decompressed blob exceeds size limit", ErrBlobCorrupt)
	}
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != sha256Hex {
		return nil, fmt.Errorf("%w: sha256 mismatch", ErrBlobCorrupt)
	}
	return raw, nil
}

// Has reports whether a blob exists on disk for (workspaceID, sha256Hex).
func (b *BlobStore) Has(workspaceID, sha256Hex string) bool {
	target, err := b.Path(workspaceID, sha256Hex)
	if err != nil {
		return false
	}
	fi, err := os.Stat(target)
	return err == nil && fi.Mode().IsRegular()
}

// Delete removes one cached blob if present.
func (b *BlobStore) Delete(workspaceID, sha256Hex string) error {
	target, err := b.Path(workspaceID, sha256Hex)
	if err != nil {
		return err
	}
	if err := os.Remove(target); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("mail: delete blob: %w", err)
	}
	return nil
}

// workspaceFiles lists a Workspace's blob files by digest, and the
// unfinished writes old enough to be abandoned.
type workspaceFiles struct {
	digests    []string
	staleTemps []string
}

// listWorkspaceFiles walks a Workspace's blob directory. A temporary file
// counts as abandoned once it is older than tempAge.
func (b *BlobStore) listWorkspaceFiles(workspaceID string, tempAge time.Duration) (workspaceFiles, error) {
	var out workspaceFiles
	if err := validateWorkspaceKey(workspaceID); err != nil {
		return out, err
	}
	shards, err := os.ReadDir(filepath.Join(b.root, workspaceID))
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	if err != nil {
		return out, fmt.Errorf("mail: list blob shards: %w", err)
	}
	for _, shard := range shards {
		if !shard.IsDir() {
			continue
		}
		dir := filepath.Join(b.root, workspaceID, shard.Name())
		entries, err := os.ReadDir(dir)
		if err != nil {
			return out, fmt.Errorf("mail: list blob files: %w", err)
		}
		for _, e := range entries {
			name := e.Name()
			switch {
			case strings.HasSuffix(name, ".tmp"):
				if info, err := e.Info(); err == nil && time.Since(info.ModTime()) > tempAge {
					out.staleTemps = append(out.staleTemps, filepath.Join(dir, name))
				}
			case strings.HasSuffix(name, ".zst"):
				sha := strings.TrimSuffix(name, ".zst")
				if isLowerHexSHA256(sha) && strings.HasPrefix(sha, shard.Name()) {
					out.digests = append(out.digests, sha)
				}
			}
		}
	}
	return out, nil
}

// removeFile removes one file the store listed, ignoring a missing one.
func (b *BlobStore) removeFile(path string) {
	_ = os.Remove(path)
}

// DeleteWorkspace removes the entire mail blob directory for workspaceID.
func (b *BlobStore) DeleteWorkspace(workspaceID string) error {
	if err := validateWorkspaceKey(workspaceID); err != nil {
		return err
	}
	if err := os.RemoveAll(filepath.Join(b.root, workspaceID)); err != nil {
		return fmt.Errorf("mail: delete workspace blobs: %w", err)
	}
	return nil
}

func validateWorkspaceKey(workspaceID string) error {
	if workspaceID == "" || len(workspaceID) > 128 {
		return fmt.Errorf("%w: invalid workspace id", ErrInvalidBlobKey)
	}
	for i := 0; i < len(workspaceID); i++ {
		c := workspaceID[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
		if !ok {
			return fmt.Errorf("%w: invalid workspace id", ErrInvalidBlobKey)
		}
	}
	return nil
}

func isLowerHexSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// blobDigest is the lowercase hex SHA-256 a blob of raw is stored under.
func blobDigest(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// Open streams a cached blob's decompressed bytes without holding the whole
// message in memory. The reader returns ErrBlobCorrupt at EOF when the bytes
// do not hash to sha256Hex, and stops with ErrBlobCorrupt past the size cap.
func (b *BlobStore) Open(workspaceID, sha256Hex string) (io.ReadCloser, error) {
	target, err := b.Path(workspaceID, sha256Hex)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(target)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrBlobNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("mail: open blob: %w", err)
	}
	dec, err := zstd.NewReader(f, zstd.WithDecoderMaxMemory(maxBlobDecompressedBytes), zstd.WithDecoderConcurrency(1))
	if err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("%w: %v", ErrBlobCorrupt, err)
	}
	return &verifiedBlobReader{file: f, dec: dec, hash: sha256.New(), want: sha256Hex}, nil
}

type verifiedBlobReader struct {
	file *os.File
	dec  *zstd.Decoder
	hash hash.Hash
	want string
	read int64
	err  error
}

func (r *verifiedBlobReader) Read(p []byte) (int, error) {
	if r.err != nil {
		return 0, r.err
	}
	n, err := r.dec.Read(p)
	r.read += int64(n)
	r.hash.Write(p[:n])
	if r.read > maxBlobDecompressedBytes {
		r.err = fmt.Errorf("%w: decompressed blob exceeds size limit", ErrBlobCorrupt)
		return n, r.err
	}
	if errors.Is(err, io.EOF) {
		if hex.EncodeToString(r.hash.Sum(nil)) != r.want {
			r.err = fmt.Errorf("%w: sha256 mismatch", ErrBlobCorrupt)
			return n, r.err
		}
		r.err = io.EOF
		return n, io.EOF
	}
	if err != nil {
		r.err = fmt.Errorf("%w: %v", ErrBlobCorrupt, err)
		return n, r.err
	}
	return n, nil
}

func (r *verifiedBlobReader) Close() error {
	r.dec.Close()
	return r.file.Close()
}
