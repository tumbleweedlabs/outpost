package drive

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var errS3Condition = errors.New("S3 object changed before the write")

// errS3Conflict is errS3Condition answered with 409 Conflict: the provider
// names another operation on the key, where 412 names the condition.
var errS3Conflict = fmt.Errorf("%w: the provider reported a conflicting operation", errS3Condition)

// errS3MutationMismatch is errS3Condition found after an unconditional write:
// the key no longer serves the version this write sent.
var errS3MutationMismatch = fmt.Errorf("%w: the object does not carry this write's mutation header", errS3Condition)

func (c *s3Client) putObject(ctx context.Context, key string, src io.ReaderAt, size int64, match, mutation, contentType string) error {
	headers := make(http.Header)
	if mutation != "" {
		headers.Set("X-Amz-Meta-Outpost-Mutation", mutation)
	}
	if contentType != "" {
		headers.Set("Content-Type", contentType)
	}
	if size > s3MaxPutSize {
		return c.putMultipart(ctx, key, src, size, match, headers)
	}
	_, hash, err := hashS3Upload(ctx, src, 0, size)
	if err != nil {
		return err
	}
	// Read the mode once: a write check finishing mid-request must not change
	// how this write is compared or confirmed.
	fallback := c.fallbackWrites()
	if fallback {
		unlock, err := c.lockKey(ctx, key)
		if err != nil {
			return err
		}
		defer unlock()
		if err := c.compareWriteState(ctx, key, match); err != nil {
			return err
		}
	} else {
		setS3WriteCondition(headers, match)
	}
	uncertain, err := c.doWrite(ctx, "put", func() (*http.Request, error) {
		return c.signRequest(ctx, http.MethodPut, key, nil, headers, s3UploadBody(src, 0, size), size, hash)
	}, http.StatusOK, c.recheckPut(ctx, key, match, mutation, fallback))
	if errors.Is(err, errS3WriteLanded) {
		return nil
	}
	if err != nil {
		if uncertain && (errors.Is(err, errS3Condition) || errors.Is(err, ErrNotFound)) {
			return c.settleUncertainWrite(ctx, key, mutation, err)
		}
		return err
	}
	if fallback {
		return c.confirmMutation(ctx, key, mutation)
	}
	return nil
}

// recheckPut runs before a put or a multipart completion is sent again. A
// resend must not overwrite a version stored while it waited, and a resend of
// a try that was stored would store the object twice. In fallback mode it
// repeats the locked compare; with conditional writes the provider compares,
// so only the mutation token needs reading.
func (c *s3Client) recheckPut(ctx context.Context, key, match, mutation string, fallback bool) func() error {
	if !fallback && mutation == "" {
		return nil
	}
	return func() error {
		meta, err := c.HeadObject(ctx, key)
		if err == nil && mutation != "" && meta.Mutation == mutation {
			return errS3WriteLanded
		}
		if fallback {
			return s3WriteStateMatches(meta, err, match)
		}
		if err != nil && !errors.Is(err, ErrNotFound) {
			return err
		}
		return nil
	}
}

// settleUncertainWrite decides a write whose later try was refused after an
// earlier try failed in a way that may have stored it: the refusal can
// describe that try's own object. The mutation token tells the two apart. A
// read-back that fails leaves the outcome unknown, which is reported as
// unavailable rather than as a conflict.
func (c *s3Client) settleUncertainWrite(ctx context.Context, key, mutation string, err error) error {
	if mutation == "" {
		return err
	}
	switch confirmErr := c.confirmMutation(ctx, key, mutation); {
	case confirmErr == nil:
		return nil
	case errors.Is(confirmErr, errS3MutationMismatch):
		return err
	default:
		return confirmErr
	}
}

func setS3WriteCondition(headers http.Header, match string) {
	if match == "" {
		headers.Set("If-None-Match", "*")
	} else {
		headers.Set("If-Match", quoteS3ETag(match))
	}
}

func (c *s3Client) signedUpload(ctx context.Context, method, key string, query url.Values, headers http.Header, src io.ReaderAt, offset, size int64) (*http.Request, error) {
	body, hash, err := hashS3Upload(ctx, src, offset, size)
	if err != nil {
		return nil, err
	}
	return c.signRequest(ctx, method, key, query, headers, body, size, hash)
}

// hashS3Upload reads the section once for the SigV4 payload hash and returns
// a fresh reader for the request body.
func hashS3Upload(ctx context.Context, src io.ReaderAt, offset, size int64) (io.Reader, string, error) {
	if size == 0 {
		return nil, emptyPayloadSHA256, nil
	}
	reader := io.NewSectionReader(src, offset, size)
	digest := sha256.New()
	if n, err := io.Copy(digest, cancelableCopy{ctx: ctx, input: reader}); err != nil || n != size {
		return nil, "", errors.Join(err, io.ErrUnexpectedEOF)
	}
	return s3UploadBody(src, offset, size), hex.EncodeToString(digest.Sum(nil)), nil
}

// s3UploadBody returns an unread request body for each try of an upload.
func s3UploadBody(src io.ReaderAt, offset, size int64) io.Reader {
	if size == 0 {
		return nil
	}
	return io.NewSectionReader(src, offset, size)
}

func (c *s3Client) deleteObject(ctx context.Context, key, match string) error {
	headers := make(http.Header)
	fallback := c.fallbackWrites()
	if fallback {
		unlock, err := c.lockKey(ctx, key)
		if err != nil {
			return err
		}
		defer unlock()
		if err := c.compareWriteState(ctx, key, match); err != nil {
			return err
		}
	} else {
		headers.Set("If-Match", quoteS3ETag(match))
	}
	uncertain, err := c.doWrite(ctx, "delete", func() (*http.Request, error) {
		return c.newSignedRequest(ctx, http.MethodDelete, key, nil, headers)
	}, http.StatusNoContent, func() error {
		// An earlier try may have deleted the object already, and in fallback
		// mode another writer may have replaced it while the delete waited.
		meta, err := c.HeadObject(ctx, key)
		if errors.Is(err, ErrNotFound) {
			return errS3WriteLanded
		}
		if fallback {
			return s3WriteStateMatches(meta, err, match)
		}
		return err
	})
	if errors.Is(err, errS3WriteLanded) {
		return nil
	}
	if err != nil && uncertain && (errors.Is(err, ErrNotFound) || errors.Is(err, errS3Condition)) {
		// An earlier try may have deleted the object already.
		_, headErr := c.HeadObject(ctx, key)
		switch {
		case errors.Is(headErr, ErrNotFound):
			return nil
		case headErr != nil:
			return headErr
		}
	}
	return err
}

// fallbackWrites reports whether the provider gets conditional writes wrong,
// as the assignment's last write check or an upload found, so writes use the
// locked compare.
func (c *s3Client) fallbackWrites() bool {
	return c.mode != nil && c.mode.Load()&s3LockedCompare != 0
}

func (c *s3Client) lockKey(ctx context.Context, key string) (func(), error) {
	if c.locks == nil {
		return nil, errors.New("S3 fallback writes need a key lock")
	}
	return c.locks.lock(ctx, config.S3BucketIdentity(c.cfg.Endpoint, c.cfg.Bucket)+"\x00"+key)
}

// compareWriteState stands in for If-None-Match and If-Match. The caller holds
// the key lock, so no other Outpost write can change the key before the write.
func (c *s3Client) compareWriteState(ctx context.Context, key, match string) error {
	meta, err := c.HeadObject(ctx, key)
	return s3WriteStateMatches(meta, err, match)
}

// s3WriteStateMatches compares a HEAD result with the version a write expects:
// none when match is empty, otherwise the object whose ETag is match.
func s3WriteStateMatches(meta s3ObjectMeta, err error, match string) error {
	if errors.Is(err, ErrNotFound) {
		if match == "" {
			return nil
		}
		return errS3Condition
	}
	if err != nil {
		return err
	}
	if match == "" || meta.ETag == "" || meta.ETag != normalizeS3ETag(match) {
		return errS3Condition
	}
	return nil
}

// confirmMutation checks that the write Outpost just sent is the version the
// key now serves. Another writer can land between an unconditional write and
// this read; callers treat that as a changed object.
func (c *s3Client) confirmMutation(ctx context.Context, key, mutation string) error {
	if mutation == "" {
		return nil
	}
	meta, err := c.HeadObject(ctx, key)
	if errors.Is(err, ErrNotFound) {
		return errS3MutationMismatch
	}
	if err != nil {
		return err
	}
	if meta.Mutation != mutation {
		return errS3MutationMismatch
	}
	return nil
}

// doWrite sends a write, retrying it as sendChecked does. uncertain reports that an
// earlier try may have been applied, so a refusal can describe that try.
func (c *s3Client) doWrite(ctx context.Context, op string, build func() (*http.Request, error), status int, recheck func() error) (uncertain bool, err error) {
	resp, uncertain, err := c.sendChecked(ctx, op, s3MaxAttempts, build, recheck)
	if err != nil {
		return uncertain, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == status {
		return uncertain, nil
	}
	switch resp.StatusCode {
	case http.StatusPreconditionFailed:
		return uncertain, errS3Condition
	case http.StatusConflict:
		return uncertain, errS3Conflict
	}
	return uncertain, parseS3Error(resp)
}

type s3Mutation struct {
	target      s3WorkspaceTarget
	client      *s3Client
	folderToken string
}

type s3Child struct {
	name   string
	folder bool
}

// List sibling names to enforce the same case-folded collision rule as local
// storage. The eventual PUT still checks the exact key atomically.
func (m *s3Mutation) children(ctx context.Context, parent string, visit func(s3Child) bool) (bool, error) {
	prefix := m.target.listPrefix()
	if parent != "." {
		prefix = m.target.objectKey(parent + "/")
	}
	var found bool
	err := m.client.walkObjects(ctx, prefix, "/", func(page s3ListPage) bool {
		for _, obj := range page.Objects {
			name, ok := strings.CutPrefix(obj.Key, prefix)
			if ok && name != "" && !strings.Contains(name, "/") && visit(s3Child{name: name}) {
				found = true
				return true
			}
		}
		for _, common := range page.CommonPrefixes {
			name, ok := strings.CutPrefix(common, prefix)
			name = strings.TrimSuffix(name, "/")
			if ok && name != "" && !strings.Contains(name, "/") && visit(s3Child{name: name, folder: true}) {
				found = true
				return true
			}
		}
		return false
	})
	return found, err
}

func (c *s3Client) walkObjects(ctx context.Context, prefix, delimiter string, visit func(s3ListPage) bool) error {
	var token string
	tokens := make(map[string]bool)
	for {
		page, err := c.listObjects(ctx, prefix, token, delimiter, 1000)
		if err != nil {
			return err
		}
		if visit(page) || !page.IsTruncated {
			return nil
		}
		token = page.NextContinuationToken
		if token == "" || tokens[token] {
			return ErrUnavailable
		}
		tokens[token] = true
	}
}

func (m *s3Mutation) equivalentChild(ctx context.Context, parent, name, except string) (s3Child, error) {
	var match s3Child
	_, err := m.children(ctx, parent, func(child s3Child) bool {
		if equivalentName(child.name) != equivalentName(name) || child.name == except {
			return false
		}
		// Prefer an exact match. Otherwise a different spelling also collides.
		if match.name == "" || child.name == name || child.name < match.name {
			match = child
		}
		return child.name == name && child.folder
	})
	return match, err
}

func (m *s3Mutation) requireFolder(ctx context.Context, rel string) error {
	if rel == "." {
		return nil
	}
	page, err := m.client.ListObjectsV2(ctx, m.target.objectKey(rel+"/"), "", 1)
	if err != nil {
		return err
	}
	if len(page.Objects) == 0 {
		return ErrNotFound
	}
	return nil
}

func s3FileObservation(rel, class string, meta s3ObjectMeta) foundItem {
	modified := meta.LastModified.Truncate(time.Second).UnixNano()
	return foundItem{
		relPath: rel, class: class, sizeBytes: meta.Size, modifiedNs: modified,
		etag: meta.ETag, contentHash: s3ETagHash(meta.ETag), remoteVersion: s3Version(meta.Size, modified, meta.ETag),
	}
}

func (m *storageMutation) createS3Folder(ctx context.Context, parentID, rawName string, reuse bool) (*foundItem, error) {
	name, err := normalizeName(rawName)
	if err != nil {
		return nil, err
	}
	parent, err := m.folderPath(ctx, parentID)
	if err != nil {
		return nil, err
	}
	if err := m.s3.requireFolder(ctx, parent); err != nil {
		return nil, err
	}
	existing, err := m.s3.equivalentChild(ctx, parent, name, "")
	if err != nil {
		return nil, err
	}
	if existing.name != "" {
		if reuse && existing.folder {
			return &foundItem{relPath: itemPath(parent, existing.name), isDir: true, class: s3Class(itemPath(parent, existing.name), true)}, nil
		}
		return nil, ErrNameTaken
	}
	rel := itemPath(parent, name)
	token := uuid.NewString()
	if err := m.s3.client.putObject(ctx, m.s3.target.objectKey(rel+"/"), nil, 0, "", token, ""); err != nil {
		if errors.Is(err, errS3Condition) {
			return nil, ErrNameTaken
		}
		return nil, err
	}
	m.s3.folderToken = token
	m.applied = append(m.applied, appliedMutation{entries: []foundItem{s3FolderObservation(rel)}})
	return nil, nil
}

func (m *s3Mutation) uploadConflict(ctx context.Context, parent, name string, stale bool) (*UploadConflict, s3ObjectMeta, error) {
	conflict := &UploadConflict{Stale: stale}
	existing, err := m.equivalentChild(ctx, parent, name, "")
	if err != nil || existing.name == "" {
		return conflict, s3ObjectMeta{}, err
	}
	conflict.Name = existing.name
	if existing.folder {
		return conflict, s3ObjectMeta{}, nil
	}
	meta, err := m.client.HeadObject(ctx, m.target.objectKey(itemPath(parent, existing.name)))
	if errors.Is(err, ErrNotFound) {
		return &UploadConflict{Stale: stale}, s3ObjectMeta{}, nil
	}
	if err != nil {
		return conflict, s3ObjectMeta{}, err
	}
	conflict.ETag = s3ContentETag(meta)
	conflict.ModifiedAt = meta.LastModified
	return conflict, meta, nil
}

func (m *storageMutation) commitS3File(ctx context.Context, staging *os.Root, stage, parent, name string, options FileCommitOptions) (string, error) {
	if err := m.s3.requireFolder(ctx, parent); err != nil {
		return "", err
	}
	file, err := staging.Open(stage)
	if err != nil {
		return "", err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return "", err
	}

	// The verified S3 publication uses these same staged bytes. Prepare its
	// projection before remote I/O, then publish it with the Drive row.
	var projection *noteProjection
	if rel := itemPath(parent, name); (m.noteProjections.search || m.noteProjections.links) && IsMarkdownName(name) && s3Class(rel, false) == visible {
		folders, err := m.queries.ListRegisteredNoteFolders(ctx, m.workspaceID)
		if err != nil {
			return "", err
		}
		if _, ok := owningNoteFolder(rel, folders); ok {
			parsed, err := readNoteMetadata(io.NewSectionReader(file, 0, info.Size()), info.Size(), m.noteProjections)
			if err != nil {
				return "", err
			}
			projection = &parsed
		}
	}

	target := name
	token := uuid.NewString()
	lookup := m.s3.uploadConflict
	if options.exactName {
		lookup = m.s3.exactFileConflict
	}
	for n := 2; ; n++ {
		replacing := options.IfMatch != ""
		conflict, current, err := lookup(ctx, parent, target, replacing)
		if err != nil {
			return "", err
		}
		if replacing {
			if current.ETag == "" || conflict.ETag != options.IfMatch {
				return "", conflict
			}
			target = conflict.Name
		} else if conflict.Name != "" {
			if !options.KeepBoth {
				return "", conflict
			}
			target = numberedUploadName(name, n)
			continue
		}

		rel := itemPath(parent, target)
		key := m.s3.target.objectKey(rel)
		err = m.s3.putFile(ctx, key, file, info.Size(), current.ETag, token, "")
		if errors.Is(err, errS3Condition) {
			if options.KeepBoth && !replacing {
				target = numberedUploadName(name, n)
				continue
			}
			latest, _, lookupErr := lookup(ctx, parent, target, replacing)
			if lookupErr != nil {
				return "", lookupErr
			}
			return "", latest
		}
		meta, err := m.s3.verifyWrite(ctx, key, token, info.Size(), err)
		if err != nil {
			m.needsScan = errors.Is(err, ErrPartialMutation)
			return "", err
		}
		found := s3FileObservation(rel, s3Class(rel, false), meta)
		found.noteMetadata = projection
		if replacing {
			row, err := m.queries.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: m.workspaceID, RelPath: rel})
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				m.needsScan = true
				return "", err
			}
			found.preserveIdentity = row.Kind == "file"
		}
		m.applied = append(m.applied, appliedMutation{entries: []foundItem{found}, uploaded: true})
		return s3ContentETag(meta), nil
	}
}

func (m *s3Mutation) exactFileConflict(ctx context.Context, parent, name string, stale bool) (*UploadConflict, s3ObjectMeta, error) {
	meta, err := m.liveFile(ctx, sqlcgen.DriveItem{RelPath: itemPath(parent, name)})
	if err != nil {
		return nil, s3ObjectMeta{}, err
	}
	return &UploadConflict{Stale: stale, Name: name, ETag: s3ContentETag(meta), ModifiedAt: meta.LastModified}, meta, nil
}

func (m *s3Mutation) putFile(ctx context.Context, key string, src io.ReaderAt, size int64, match, mutation, contentType string) error {
	client := m.client
	if size > s3MaxPutSize {
		var err error
		if client, err = m.largeUploadClient(ctx); err != nil {
			return err
		}
	}
	return client.putObject(ctx, key, src, size, match, mutation, contentType)
}

// largeUploadClient returns the client for an upload too large for one PUT.
// The write check covers PutObject and DeleteObject, and a provider can honor
// conditions there and ignore them on CompleteMultipartUpload (iDrive e2).
// So the first such upload tests multipart completion, and finding a condition
// ignored puts the assignment's writes on the locked compare.
//
// An upload that starts on the locked compare stays on it: the client returned
// for it no longer follows the assignment's write check, which could otherwise
// send this upload's completion with a condition nothing has tested.
func (m *s3Mutation) largeUploadClient(ctx context.Context) (*s3Client, error) {
	if !m.client.fallbackWrites() {
		cleanupEnabled := m.target.permissions != s3Write
		probe := m.target.objectKey(".outpost/multipart-write")
		if cleanupEnabled {
			probe = m.target.objectKey(".outpost/multipart-" + uuid.NewString())
		}
		err := m.client.verifyMultipartConditions(ctx, probe, cleanupEnabled)
		if err == nil {
			return m.client, nil
		}
		if !errors.Is(err, errS3ConditionIgnored) || m.client.mode == nil {
			return nil, err
		}
		m.client.mode.Or(s3NoMultipartConditions)
		if m.client.logger != nil {
			m.client.logger.InfoContext(ctx, "S3 provider ignores conditions on multipart completion; using locked compare-and-write",
				"endpoint", m.target.cfg.Endpoint, "bucket", m.target.cfg.Bucket, "prefix", m.target.prefix,
				"condition_step", "complete_multipart", "condition_problem", "ignored", "condition_status", http.StatusOK)
		}
	}
	locked := *m.client
	locked.mode = new(atomic.Uint32)
	locked.mode.Store(s3NoMultipartConditions)
	return &locked, nil
}

// A transport failure can arrive after S3 committed the body. Our write token
// lets us finish indexing that exact publication without replaying an overwrite.
func (m *s3Mutation) verifyWrite(ctx context.Context, key, token string, size int64, writeErr error) (s3ObjectMeta, error) {
	if writeErr != nil || ctx.Err() != nil {
		check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		ctx = check
	}
	meta, err := m.client.HeadObject(ctx, key)
	if err == nil && meta.Mutation == token && meta.ETag != "" && meta.Size == size {
		return meta, nil
	}
	if writeErr != nil {
		return s3ObjectMeta{}, writeErr
	}
	return s3ObjectMeta{}, errors.Join(ErrPartialMutation, err)
}

func (m *s3Mutation) rollbackFolder(ctx context.Context, rel string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	key := m.target.objectKey(rel + "/")
	meta, err := m.client.HeadObject(ctx, key)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if meta.Mutation != m.folderToken || meta.ETag == "" {
		return ErrDestinationChanged
	}
	return m.client.deleteObject(ctx, key, meta.ETag)
}

func (m *storageMutation) commitStagedAt(ctx context.Context, staging *os.Root, stage, sibling, parentPath, name string, options FileCommitOptions) (string, error) {
	if m.s3 != nil {
		return m.commitS3File(ctx, staging, stage, parentPath, name, options)
	}
	parent, err := m.openFolder(parentPath)
	if err != nil {
		return "", err
	}
	defer parent.Close()
	return m.commitFile(ctx, staging, parent, parentPath, stage, sibling, name, options)
}

func (m *s3Mutation) liveFile(ctx context.Context, row sqlcgen.DriveItem) (s3ObjectMeta, error) {
	meta, err := m.client.HeadObject(ctx, m.target.objectKey(row.RelPath))
	if err == nil && meta.ETag == "" {
		return s3ObjectMeta{}, ErrUnavailable
	}
	return meta, err
}

func s3Class(rel string, folder bool) string {
	class := visible
	parts := strings.Split(rel, "/")
	for i, part := range parts {
		class = classify(part, i < len(parts)-1 || folder, class)
	}
	return class
}

func s3FolderObservation(rel string) foundItem {
	return foundItem{relPath: rel, isDir: true, class: s3Class(rel, true)}
}

func (s *Service) queueS3Scan(workspaceID string) {
	s.scanMu.Lock()
	monitor := s.monitors[workspaceID]
	s.scanMu.Unlock()
	if monitor != nil {
		monitor.request(false)
	}
}
