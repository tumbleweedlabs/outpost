package backup

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

const (
	// maxManifestBytes bounds manifest.json reads against memory exhaustion.
	maxManifestBytes = 1 << 20 // 1 MiB
)

var (
	// ErrInvalidArchive indicates a malformed, truncated, or structurally invalid archive.
	ErrInvalidArchive = errors.New("invalid backup archive")
	// ErrUnsafeArchivePath indicates a tar entry that attempts path traversal or uses an unsafe path/type.
	ErrUnsafeArchivePath = errors.New("unsafe archive entry path")
	// ErrChecksumMismatch indicates the extracted snapshot SHA-256 does not match manifest.json.
	ErrChecksumMismatch = errors.New("backup checksum mismatch")
	// ErrIntegrityCheckFailed indicates SQLite PRAGMA integrity_check failed on the snapshot.
	ErrIntegrityCheckFailed = errors.New("sqlite integrity check failed")
	// ErrDestinationHasSidecars indicates destDBPath has sibling -wal or -shm files
	// that would be replayed onto the restored database if left in place.
	ErrDestinationHasSidecars = errors.New("destination database has existing WAL/SHM sidecar files")
)

// Verify validates archivePath without opening or touching any live database:
//  1. Opens and decompresses the single-member gzip stream (detecting corrupt gzip,
//     truncation, and trailing garbage).
//  2. Validates every tar header for path traversal, unsupported entry types,
//     duplicate entries, and unexpected files.
//  3. Parses and validates manifest.json.
//  4. Extracts the database snapshot into a private temporary directory while
//     verifying its byte size and SHA-256 checksum.
//  5. Opens the extracted snapshot strictly read-only and runs SQLite's
//     PRAGMA integrity_check and confirms its schema version matches manifest.json.
func Verify(ctx context.Context, archivePath string) (Manifest, error) {
	return verifyAndExtract(ctx, archivePath, "", "")
}

// ExtractVerified runs the full Verify pipeline on archivePath and, only after
// every check succeeds, atomically moves the verified SQLite snapshot to
// destDBPath with mode 0600. On any error destDBPath is left untouched.
//
// Callers replacing an existing SQLite database must first stop writers, move
// aside the old database, and remove any sibling <destDBPath>-wal and
// <destDBPath>-shm files; ExtractVerified refuses to run if either sidecar
// file is present so stale WAL frames can never replay onto the restored file.
func ExtractVerified(ctx context.Context, archivePath, destDBPath string) (Manifest, error) {
	if strings.TrimSpace(destDBPath) == "" {
		return Manifest{}, errors.New("backup: destination database path is required")
	}
	if err := checkNoDestinationSidecars(destDBPath); err != nil {
		return Manifest{}, err
	}
	return verifyAndExtract(ctx, archivePath, destDBPath, "")
}

func checkNoDestinationSidecars(destDBPath string) error {
	for _, suffix := range []string{"-wal", "-shm"} {
		sidecar := destDBPath + suffix
		if _, err := os.Lstat(sidecar); err == nil {
			return fmt.Errorf("%w: remove %s before extracting restored database", ErrDestinationHasSidecars, sidecar)
		} else if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("backup: check sidecar %s: %w", sidecar, err)
		}
	}
	return nil
}

// ReadManifest reads and validates only manifest.json from archivePath without
// extracting or verifying the full SQLite snapshot. It still rejects corrupt
// gzip, path traversal, and unsafe entry headers encountered before manifest.json.
func ReadManifest(archivePath string) (Manifest, error) {
	f, err := os.Open(archivePath)
	if err != nil {
		return Manifest{}, fmt.Errorf("backup: open archive: %w", err)
	}
	defer func() { _ = f.Close() }()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return Manifest{}, fmt.Errorf("%w: corrupt gzip stream: %w", ErrInvalidArchive, err)
	}
	defer func() { _ = gz.Close() }()
	gz.Multistream(false)

	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return Manifest{}, fmt.Errorf("%w: missing %s", ErrInvalidArchive, ArchiveManifestName)
		}
		if err != nil {
			return Manifest{}, fmt.Errorf("%w: read tar entry: %w", ErrInvalidArchive, err)
		}
		if err := validateTarHeader(hdr); err != nil {
			return Manifest{}, err
		}
		if hdr.Name == ArchiveManifestName {
			return readManifestEntry(tr, hdr.Size)
		}
	}
}

func verifyAndExtract(ctx context.Context, archivePath, destDBPath, tempParentOverride string) (Manifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	f, err := os.Open(archivePath)
	if err != nil {
		return Manifest{}, fmt.Errorf("backup: open archive: %w", err)
	}
	defer func() { _ = f.Close() }()

	br := bufio.NewReader(f)
	gz, err := gzip.NewReader(br)
	if err != nil {
		return Manifest{}, fmt.Errorf("%w: corrupt gzip stream: %w", ErrInvalidArchive, err)
	}
	gzClosed := false
	defer func() {
		if !gzClosed {
			_ = gz.Close()
		}
	}()
	gz.Multistream(false)

	tmpParent := tempParentOverride
	if destDBPath != "" {
		tmpParent = filepath.Dir(destDBPath)
		if err := os.MkdirAll(tmpParent, 0o750); err != nil {
			return Manifest{}, fmt.Errorf("backup: create extract directory: %w", err)
		}
	}
	tmpDir, err := os.MkdirTemp(tmpParent, ".outpost-backup-verify-*")
	if err != nil {
		return Manifest{}, fmt.Errorf("backup: create temporary verify directory: %w", err)
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()

	tr := tar.NewReader(gz)

	var (
		manifest          Manifest
		hasManifest       bool
		hasSnapshot       bool
		extractedPath     string
		extractedSize     int64
		extractedSHA256   string
	)

	for {
		if err := ctx.Err(); err != nil {
			return Manifest{}, err
		}
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return Manifest{}, fmt.Errorf("%w: truncated or corrupt tar stream: %w", ErrInvalidArchive, err)
		}
		if err := validateTarHeader(hdr); err != nil {
			return Manifest{}, err
		}

		switch hdr.Name {
		case ArchiveManifestName:
			if hasManifest {
				return Manifest{}, fmt.Errorf("%w: duplicate %s entry", ErrInvalidArchive, ArchiveManifestName)
			}
			m, err := readManifestEntry(tr, hdr.Size)
			if err != nil {
				return Manifest{}, err
			}
			manifest = m
			hasManifest = true

		case ArchiveSnapshotName:
			if hasSnapshot {
				return Manifest{}, fmt.Errorf("%w: duplicate %s entry", ErrInvalidArchive, ArchiveSnapshotName)
			}
			target := filepath.Join(tmpDir, ArchiveSnapshotName)
			size, sum, err := extractAndHashEntry(tr, target)
			if err != nil {
				return Manifest{}, err
			}
			if size != hdr.Size {
				return Manifest{}, fmt.Errorf("%w: truncated %s entry (got %d of %d bytes)", ErrInvalidArchive, ArchiveSnapshotName, size, hdr.Size)
			}
			extractedPath = target
			extractedSize = size
			extractedSHA256 = sum
			hasSnapshot = true

		default:
			return Manifest{}, fmt.Errorf("%w: unexpected archive entry %q", ErrInvalidArchive, hdr.Name)
		}
	}

	// Drain any remaining tar padding inside the gzip member so gzip verifies
	// its CRC32 and ISIZE trailer completely, bounded to prevent decompression bombs.
	const maxTarTrailerBytes = 64 << 10
	trailerBytes, err := io.Copy(io.Discard, io.LimitReader(gz, maxTarTrailerBytes+1))
	if err != nil {
		return Manifest{}, fmt.Errorf("%w: corrupt gzip trailer: %w", ErrInvalidArchive, err)
	}
	if trailerBytes > maxTarTrailerBytes {
		return Manifest{}, fmt.Errorf("%w: excessive trailing data inside gzip stream", ErrInvalidArchive)
	}
	gzClosed = true
	if err := gz.Close(); err != nil {
		return Manifest{}, fmt.Errorf("%w: corrupt gzip stream: %w", ErrInvalidArchive, err)
	}

	// Reject trailing bytes after the single gzip member.
	if _, err := br.ReadByte(); err == nil {
		return Manifest{}, fmt.Errorf("%w: unexpected trailing data after gzip stream", ErrInvalidArchive)
	} else if !errors.Is(err, io.EOF) {
		return Manifest{}, fmt.Errorf("%w: read archive tail: %w", ErrInvalidArchive, err)
	}

	if !hasManifest {
		return Manifest{}, fmt.Errorf("%w: missing %s", ErrInvalidArchive, ArchiveManifestName)
	}
	if !hasSnapshot {
		return Manifest{}, fmt.Errorf("%w: missing %s", ErrInvalidArchive, ArchiveSnapshotName)
	}

	if extractedSize != manifest.DatabaseSize {
		return Manifest{}, fmt.Errorf("%w: database size mismatch (manifest %d bytes, archive %d bytes)", ErrInvalidArchive, manifest.DatabaseSize, extractedSize)
	}
	wantSHA := strings.ToLower(manifest.DatabaseSHA256)
	if subtle.ConstantTimeCompare([]byte(extractedSHA256), []byte(wantSHA)) != 1 {
		return Manifest{}, fmt.Errorf("%w: expected sha256 %s, got %s", ErrChecksumMismatch, wantSHA, extractedSHA256)
	}

	if err := verifySQLiteIntegrity(ctx, extractedPath, manifest.SchemaVersion); err != nil {
		return Manifest{}, err
	}

	if destDBPath != "" {
		if err := checkNoDestinationSidecars(destDBPath); err != nil {
			return Manifest{}, err
		}
		if err := os.Chmod(extractedPath, 0o600); err != nil {
			return Manifest{}, fmt.Errorf("backup: chmod extracted database: %w", err)
		}
		if err := os.Rename(extractedPath, destDBPath); err != nil {
			return Manifest{}, fmt.Errorf("backup: place extracted database at %s: %w", destDBPath, err)
		}
		syncDirBestEffort(filepath.Dir(destDBPath))
	}

	return manifest, nil
}

func validateTarHeader(hdr *tar.Header) error {
	name := hdr.Name
	if name == "" {
		return fmt.Errorf("%w: empty entry name", ErrUnsafeArchivePath)
	}
	if strings.ContainsRune(name, '\x00') {
		return fmt.Errorf("%w: NUL byte in entry name %q", ErrUnsafeArchivePath, name)
	}
	if strings.HasPrefix(name, "/") || strings.HasPrefix(name, "\\") || filepath.IsAbs(name) {
		return fmt.Errorf("%w: absolute path %q escapes archive root", ErrUnsafeArchivePath, name)
	}
	if strings.Contains(name, "\\") {
		return fmt.Errorf("%w: backslash in path %q escapes archive root", ErrUnsafeArchivePath, name)
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == ".." {
			return fmt.Errorf("%w: path traversal segment in %q escapes archive root", ErrUnsafeArchivePath, name)
		}
	}
	cleaned := path.Clean(name)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return fmt.Errorf("%w: path %q escapes archive root", ErrUnsafeArchivePath, name)
	}

	switch hdr.Typeflag {
	case tar.TypeReg:
		// Allowed regular file.
	case tar.TypeSymlink, tar.TypeLink:
		return fmt.Errorf("%w: link entry %q -> %q is not allowed", ErrUnsafeArchivePath, name, hdr.Linkname)
	default:
		return fmt.Errorf("%w: unsupported tar entry type %q for %q", ErrInvalidArchive, string(hdr.Typeflag), name)
	}

	// Only top-level files are valid in an Outpost backup archive.
	if strings.Contains(name, "/") {
		return fmt.Errorf("%w: nested path %q is not allowed", ErrUnsafeArchivePath, name)
	}
	if hdr.Size < 0 {
		return fmt.Errorf("%w: negative size for entry %q", ErrInvalidArchive, name)
	}
	return nil
}

func readManifestEntry(r io.Reader, size int64) (Manifest, error) {
	if size > maxManifestBytes {
		return Manifest{}, fmt.Errorf("%w: %s exceeds maximum size (%d bytes)", ErrInvalidArchive, ArchiveManifestName, maxManifestBytes)
	}
	raw, err := io.ReadAll(io.LimitReader(r, maxManifestBytes+1))
	if err != nil {
		return Manifest{}, fmt.Errorf("%w: read %s: %w", ErrInvalidArchive, ArchiveManifestName, err)
	}
	if int64(len(raw)) > maxManifestBytes {
		return Manifest{}, fmt.Errorf("%w: %s exceeds maximum size (%d bytes)", ErrInvalidArchive, ArchiveManifestName, maxManifestBytes)
	}

	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return Manifest{}, fmt.Errorf("%w: parse %s: %w", ErrInvalidArchive, ArchiveManifestName, err)
	}
	if err := validateManifest(m); err != nil {
		return Manifest{}, err
	}
	return m, nil
}

func validateManifest(m Manifest) error {
	if m.FormatVersion != FormatVersion {
		return fmt.Errorf("%w: unsupported manifest format_version %d", ErrInvalidArchive, m.FormatVersion)
	}
	if strings.TrimSpace(m.OutpostVersion) == "" {
		return fmt.Errorf("%w: manifest missing outpost_version", ErrInvalidArchive)
	}
	if m.SchemaVersion < 0 {
		return fmt.Errorf("%w: manifest invalid schema_version %d", ErrInvalidArchive, m.SchemaVersion)
	}
	if m.CreatedAt.IsZero() {
		return fmt.Errorf("%w: manifest missing created_at", ErrInvalidArchive)
	}
	if m.DatabaseFile != ArchiveSnapshotName {
		return fmt.Errorf("%w: manifest database_file %q must be %q", ErrInvalidArchive, m.DatabaseFile, ArchiveSnapshotName)
	}
	if m.DatabaseSize <= 0 {
		return fmt.Errorf("%w: manifest database_size must be positive", ErrInvalidArchive)
	}
	if len(m.DatabaseSHA256) != sha256.Size*2 {
		return fmt.Errorf("%w: manifest database_sha256 has invalid length", ErrInvalidArchive)
	}
	if _, err := hex.DecodeString(m.DatabaseSHA256); err != nil {
		return fmt.Errorf("%w: manifest database_sha256 is not valid hex", ErrInvalidArchive)
	}
	return nil
}

func extractAndHashEntry(r io.Reader, dstPath string) (int64, string, error) {
	out, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return 0, "", fmt.Errorf("backup: create temporary snapshot file: %w", err)
	}
	h := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(out, h), r)
	closeErr := out.Close()
	if copyErr != nil {
		return 0, "", fmt.Errorf("%w: extract %s: %w", ErrInvalidArchive, ArchiveSnapshotName, copyErr)
	}
	if closeErr != nil {
		return 0, "", fmt.Errorf("backup: close temporary snapshot file: %w", closeErr)
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

func verifySQLiteIntegrity(ctx context.Context, snapshotPath string, expectedSchemaVersion int64) error {
	conn, err := sql.Open("sqlite", buildReadOnlySnapshotDSN(snapshotPath))
	if err != nil {
		return fmt.Errorf("%w: open snapshot read-only: %w", ErrIntegrityCheckFailed, err)
	}
	defer func() { _ = conn.Close() }()
	conn.SetMaxOpenConns(1)

	rows, err := conn.QueryContext(ctx, "PRAGMA integrity_check;")
	if err != nil {
		return fmt.Errorf("%w: %w", ErrIntegrityCheckFailed, err)
	}
	defer func() { _ = rows.Close() }()

	var problems []string
	var rowCount int
	for rows.Next() {
		var msg string
		if err := rows.Scan(&msg); err != nil {
			return fmt.Errorf("%w: scan integrity_check result: %w", ErrIntegrityCheckFailed, err)
		}
		rowCount++
		if msg != "ok" {
			problems = append(problems, msg)
		}
	}
	if err := rows.Err(); err != nil {
		return fmt.Errorf("%w: %w", ErrIntegrityCheckFailed, err)
	}
	if rowCount == 0 {
		return fmt.Errorf("%w: integrity_check returned no rows", ErrIntegrityCheckFailed)
	}
	if len(problems) > 0 {
		return fmt.Errorf("%w: %s", ErrIntegrityCheckFailed, strings.Join(problems, "; "))
	}

	actualSchema, err := querySchemaVersion(ctx, conn)
	if err != nil {
		return fmt.Errorf("%w: read schema version: %w", ErrIntegrityCheckFailed, err)
	}
	if actualSchema != expectedSchemaVersion {
		return fmt.Errorf("%w: schema version mismatch (manifest %d, snapshot %d)", ErrInvalidArchive, expectedSchemaVersion, actualSchema)
	}
	return nil
}
