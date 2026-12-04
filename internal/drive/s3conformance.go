package drive

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

type s3WriteCheck struct {
	mu       sync.Mutex
	expires  time.Time
	verified atomic.Uint32
}

const (
	s3VerifiedWrite uint32 = 1 << iota
	s3VerifiedDelete
	// s3NoConditionalWrites records that the write check found a provider
	// that gets If-Match or If-None-Match wrong on a write (it answered 501
	// NotImplemented, refused a write that named the current version, or
	// carried out a write its condition should have refused) and that the
	// provider passed the check without them. Writes then use the locked
	// HeadObject compare (ADR-0006).
	s3NoConditionalWrites
	// s3NoMultipartConditions records that an upload found the provider
	// completing a multipart upload its condition should have refused. It
	// puts writes on the locked compare as s3NoConditionalWrites does. The
	// write check does not test multipart completion, so a later check keeps
	// this bit.
	s3NoMultipartConditions
)

// s3LockedCompare holds the bits that put writes on the locked compare.
const s3LockedCompare = s3NoConditionalWrites | s3NoMultipartConditions

// store saves a write check's result and returns what is now held. It keeps
// what an upload found. A check that did not verify writes says nothing about
// conditions, so it also keeps the locked compare an earlier check found: a
// write already under way must not go back to conditions the provider gets
// wrong.
func (c *s3WriteCheck) store(verified uint32) uint32 {
	keep := s3NoMultipartConditions
	if verified&s3VerifiedWrite == 0 {
		keep = s3LockedCompare
	}
	for {
		old := c.verified.Load()
		kept := verified | old&keep
		if c.verified.CompareAndSwap(old, kept) {
			return kept
		}
	}
}

func (s *Service) s3Writable(ctx context.Context, target s3WorkspaceTarget) bool {
	return s.s3VerifiedPermissions(ctx, target)&s3VerifiedWrite != 0
}

func (s *Service) s3WriteCheckFor(target s3WorkspaceTarget) *s3WriteCheck {
	value, _ := s.s3WriteChecks.LoadOrStore(target, &s3WriteCheck{})
	return value.(*s3WriteCheck)
}

// s3WriteClient returns a client for mutations. It follows the assignment's
// latest write check, so a re-check that finds a different provider mode
// applies to the next write.
func (s *Service) s3WriteClient(target s3WorkspaceTarget) *s3Client {
	client := s.newS3Client(target.cfg)
	client.mode = &s.s3WriteCheckFor(target).verified
	client.locks = &s.s3Locks
	return client
}

// Legacy assignments keep the original combined write and delete check.
func (s *Service) s3VerifiedPermissions(ctx context.Context, target s3WorkspaceTarget) uint32 {
	if target.permissions == s3Read {
		return 0
	}
	check := s.s3WriteCheckFor(target)
	check.mu.Lock()
	defer check.mu.Unlock()
	now := s.clock.Now()
	if now.Before(check.expires) {
		return check.verified.Load()
	}
	probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	noConditions, err := s.probeS3Writes(probeCtx, target)
	if ctx.Err() != nil {
		return 0
	}
	var verified uint32
	var failure *s3CheckFailure
	switch {
	case err == nil:
		verified = s3VerifiedWrite
		if target.permissions != s3Write {
			verified |= s3VerifiedDelete
		}
	case target.permissions == s3Delete && errors.As(err, &failure) && failure.step.delete:
		verified = s3VerifiedWrite
	}
	// A check that found a condition wrong and then failed still knows the
	// provider gets conditions wrong.
	if noConditions {
		verified |= s3NoConditionalWrites
	}
	verified = check.store(verified)
	check.expires = now.Add(time.Hour)
	if err != nil {
		check.expires = now.Add(5 * time.Minute)
	}
	return verified
}

func (s *Service) cachedS3Permissions(target s3WorkspaceTarget) uint32 {
	value, ok := s.s3WriteChecks.Load(target)
	if !ok {
		return 0
	}
	return value.(*s3WriteCheck).verified.Load()
}

func (s *Service) signalS3Capabilities(ctx context.Context, workspaceID string) {
	change, err := s.appendStorageChange(ctx, s.store.WriteQueries(), workspaceID)
	if err == nil {
		s.sync.NotifyChange(change)
	}
}

func (s *Service) s3Deletable(ctx context.Context, target s3WorkspaceTarget) bool {
	return s.s3VerifiedPermissions(ctx, target)&s3VerifiedDelete != 0
}

func (s *Service) verifyS3Assignment(ctx context.Context, target s3WorkspaceTarget) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	client := s.newS3Client(target.cfg)
	page, err := client.ListObjectsV2(ctx, target.listPrefix(), "", 1)
	if err != nil {
		return S3PermissionError("Read check failed. Grant s3:ListBucket for the effective prefix and verify the endpoint and credentials.")
	}
	key := target.objectKey(".outpost/read-" + uuid.NewString())
	empty := len(page.Objects) == 0
	if !empty {
		key = page.Objects[0].Key
	}
	// S3 authorizes HeadObject using the GetObject permission.
	_, err = client.HeadObject(ctx, key)
	if err != nil && (!empty || !errors.Is(err, ErrNotFound)) {
		return S3PermissionError("Read check failed. Grant s3:GetObject for objects under the effective prefix.")
	}
	if target.permissions == s3Read {
		return nil
	}
	check := s.s3WriteCheckFor(target)
	check.mu.Lock()
	defer check.mu.Unlock()
	noConditions, err := s.probeS3Writes(ctx, target)
	if err != nil {
		var failure *s3CheckFailure
		if errors.As(err, &failure) {
			return S3PermissionError(failure.adminMessage())
		}
		return err
	}
	check.expires = s.clock.Now().Add(time.Hour)
	verified := s3VerifiedWrite
	if target.permissions != s3Write {
		verified |= s3VerifiedDelete
	}
	if noConditions {
		verified |= s3NoConditionalWrites
	}
	check.store(verified)
	return nil
}

// probeS3Writes runs the write check with conditional requests. When the
// provider gets a condition wrong, it runs the same check again with the
// locked compare and reports noConditions.
func (s *Service) probeS3Writes(ctx context.Context, target s3WorkspaceTarget) (noConditions bool, err error) {
	deleteEnabled := target.permissions != s3Write
	key := target.objectKey(".outpost/conditional-write")
	if deleteEnabled {
		key = target.objectKey(".outpost/conditional-" + uuid.NewString())
	}
	client := s.newS3Client(target.cfg)
	client.locks = &s.s3Locks
	wrong, err := checkS3Writes(ctx, client, key, deleteEnabled)
	noConditions = wrong != nil
	attrs := []any{"endpoint", target.cfg.Endpoint, "bucket", target.cfg.Bucket, "prefix", target.prefix}
	if wrong != nil {
		attrs = append(attrs, "condition_step", wrong.step.name, "condition_problem", wrong.conditionProblem(),
			"condition_status", wrong.status, "condition_code", wrong.code)
	}
	var failure *s3CheckFailure
	switch {
	case errors.As(err, &failure):
		s.logger.WarnContext(ctx, "S3 write check failed", append(attrs,
			"check", failure.check(), "step", failure.step.name, "status", failure.status, "code", failure.code,
			"conditional_writes", !noConditions, "attempts", s3Attempts(failure.cause), "error", failure.cause)...)
	case err != nil:
		s.logger.WarnContext(ctx, "S3 write check failed", append(attrs, "attempts", s3Attempts(err), "error", err)...)
	case noConditions:
		s.logger.InfoContext(ctx, "S3 provider gets conditional writes wrong; using locked compare-and-write", attrs...)
	}
	return noConditions, err
}

// checkS3Writes runs the write check. When the provider gets a condition
// wrong, it runs the whole check again with the locked compare and returns
// the step that showed it, with that second run's result. A provider that
// handles conditions correctly returns nil and the first run's result.
func checkS3Writes(ctx context.Context, client *s3Client, key string, deleteEnabled bool) (*s3CheckFailure, error) {
	err := runS3WriteCheck(ctx, client, key, deleteEnabled)
	var failure *s3CheckFailure
	if !errors.As(err, &failure) || failure.conditionProblem() == "" || client.fallbackWrites() {
		return nil, err
	}
	fallback := *client
	fallback.mode = new(atomic.Uint32)
	fallback.mode.Store(s3NoConditionalWrites)
	return failure, runS3WriteCheck(ctx, &fallback, key, deleteEnabled)
}

type s3CheckStep struct {
	name        string
	doing       string // completes "when Outpost tried to ..."
	permission  string
	conditional bool // sends If-Match or If-None-Match in conditional mode
	delete      bool
	ignored     string // what the provider did when it ignored the condition
}

var (
	s3StepCreate      = s3CheckStep{name: "create", doing: "create an object", permission: "s3:PutObject", conditional: true}
	s3StepRead        = s3CheckStep{name: "read_back", doing: "read back an object it wrote", permission: "s3:GetObject"}
	s3StepCreateTaken = s3CheckStep{
		name: "refuse_create_over_existing", doing: "check that a create over an existing object is refused", permission: "s3:PutObject",
		conditional: true, ignored: "overwrote an existing object although the write required the key to be free",
	}
	s3StepReplaceStale = s3CheckStep{
		name: "refuse_stale_replace", doing: "check that a replace naming a stale version is refused", permission: "s3:PutObject",
		conditional: true, ignored: "replaced an object although the write named a stale version",
	}
	s3StepReplace      = s3CheckStep{name: "replace", doing: "replace an object", permission: "s3:PutObject", conditional: true}
	s3StepReadReplaced = s3CheckStep{name: "read_back_replaced", doing: "read back the object it replaced", permission: "s3:GetObject"}
	s3StepDeleteStale  = s3CheckStep{
		name: "refuse_stale_delete", doing: "check that a delete naming a stale version is refused", permission: "s3:DeleteObject",
		conditional: true, delete: true, ignored: "deleted an object although the delete named a stale version",
	}
	s3StepDelete = s3CheckStep{name: "delete", doing: "delete an object", permission: "s3:DeleteObject", conditional: true, delete: true}
)

type s3CheckProblem int

const (
	s3CheckFailed      s3CheckProblem = iota // another status, or the provider was unreachable
	s3CheckDenied                            // 401 or 403
	s3CheckUnsupported                       // 501 or NotImplemented
	s3CheckIgnored                           // the provider accepted a request its condition should have refused
	s3CheckMetadata                          // the object or its x-amz-meta header did not read back
	s3CheckRefused                           // the provider refused a request that named the object's current version
)

// s3CheckFailure names the write-check step that failed and why. Its Admin
// message tells a permissions problem apart from a provider limitation.
type s3CheckFailure struct {
	step    s3CheckStep
	problem s3CheckProblem
	status  int
	code    string
	cause   error
}

func (f *s3CheckFailure) Error() string { return f.adminMessage() }

func (f *s3CheckFailure) check() string {
	if f.step.delete {
		return "delete"
	}
	return "write"
}

// conditionProblem names how the provider got a conditional request wrong, the
// case the locked compare exists for. It is empty for every other failure.
func (f *s3CheckFailure) conditionProblem() string {
	if !f.step.conditional {
		return ""
	}
	switch f.problem {
	case s3CheckUnsupported:
		return "unsupported"
	case s3CheckIgnored:
		return "ignored"
	case s3CheckRefused:
		return "refused_current_version"
	}
	return ""
}

func (f *s3CheckFailure) adminMessage() string {
	prefix := "Write check failed"
	if f.step.delete {
		prefix = "Delete check failed"
	}
	switch f.problem {
	case s3CheckDenied:
		return fmt.Sprintf("%s: the provider denied access (%s) when Outpost tried to %s. Grant %s under the effective prefix.",
			prefix, f.httpStatus(), f.step.doing, f.step.permission)
	case s3CheckUnsupported:
		return fmt.Sprintf("%s: the provider does not support the request (%s) Outpost sent to %s. Use a provider that supports PutObject, HeadObject and DeleteObject with x-amz-meta headers.",
			prefix, f.httpStatus(), f.step.doing)
	case s3CheckIgnored:
		// An Admin sees this only from the run with the locked compare: Outpost
		// read the object before the write and the read missed it.
		return fmt.Sprintf("%s: the provider %s, and reading the object first did not show Outpost the version it holds. Use a provider that returns an object's current version right after a write.",
			prefix, f.step.ignored)
	case s3CheckRefused:
		return fmt.Sprintf("%s: the provider returned %s when Outpost tried to %s, although the request named the object's current version.",
			prefix, f.httpStatus(), f.step.doing)
	case s3CheckMetadata:
		return fmt.Sprintf("%s: the provider did not return the object or its x-amz-meta-outpost-mutation header when Outpost tried to %s. Use a provider that keeps user metadata on objects.",
			prefix, f.step.doing)
	}
	if f.status == 0 {
		return fmt.Sprintf("%s: Outpost could not reach the provider when it tried to %s. Check the endpoint and try again.", prefix, f.step.doing)
	}
	return fmt.Sprintf("%s: the provider returned %s when Outpost tried to %s. Check the endpoint and try again.", prefix, f.httpStatus(), f.step.doing)
}

func (f *s3CheckFailure) httpStatus() string {
	if f.code == "" {
		return fmt.Sprintf("HTTP %d", f.status)
	}
	return fmt.Sprintf("HTTP %d %s", f.status, f.code)
}

func s3CheckError(step s3CheckStep, err error) *s3CheckFailure {
	failure := &s3CheckFailure{step: step, cause: err}
	var status *s3StatusError
	switch {
	case errors.As(err, &status):
		failure.status, failure.code = status.StatusCode, status.Code
		switch {
		case status.StatusCode == http.StatusNotImplemented || status.Code == "NotImplemented":
			failure.problem = s3CheckUnsupported
		case status.StatusCode == http.StatusUnauthorized || status.StatusCode == http.StatusForbidden:
			failure.problem = s3CheckDenied
		}
	case errors.Is(err, errS3MutationMismatch), errors.Is(err, ErrNotFound):
		failure.problem = s3CheckMetadata
	case errors.Is(err, errS3Conflict):
		failure.status = http.StatusConflict
	case errors.Is(err, errS3Condition):
		failure.status, failure.code = http.StatusPreconditionFailed, "PreconditionFailed"
	}
	return failure
}

func s3CheckMismatch(step s3CheckStep, problem s3CheckProblem, cause string) error {
	return &s3CheckFailure{step: step, problem: problem, cause: errors.New(cause)}
}

// expectS3Refusal checks a request whose condition must fail. A success means
// the provider ignored the condition.
func expectS3Refusal(step s3CheckStep, err error) error {
	if errors.Is(err, errS3Condition) {
		return nil
	}
	if err == nil {
		failure := &s3CheckFailure{step: step, problem: s3CheckIgnored, status: http.StatusOK, cause: errors.New("request succeeded")}
		if step.delete {
			failure.status = http.StatusNoContent
		}
		return failure
	}
	return s3CheckError(step, err)
}

// s3CheckWriteError explains a failed write that named etag as the object's
// current version. A 412 is the provider's mistake when the key still serves
// that version, and another writer's change when it does not. A 409 names
// another operation on the key, which is no mistake. With the locked compare
// Outpost made the comparison itself, so a refusal is never the provider's.
func s3CheckWriteError(ctx context.Context, client *s3Client, step s3CheckStep, key, etag string, err error) error {
	failure := s3CheckError(step, err)
	if !errors.Is(err, errS3Condition) || errors.Is(err, errS3Conflict) || client.fallbackWrites() {
		return failure
	}
	if meta, headErr := client.HeadObject(ctx, key); headErr == nil && meta.ETag == etag {
		failure.problem = s3CheckRefused
	}
	return failure
}

func runS3WriteCheck(ctx context.Context, client *s3Client, key string, deleteEnabled bool) error {
	token := uuid.NewString()
	meta, err := client.HeadObject(ctx, key)
	if errors.Is(err, ErrNotFound) {
		if err := client.putObject(ctx, key, nil, 0, "", token, ""); err != nil {
			return s3CheckError(s3StepCreate, err)
		}
		meta, err = client.HeadObject(ctx, key)
		if err == nil && meta.Mutation != token {
			return s3CheckMismatch(s3StepRead, s3CheckMetadata, "mutation token did not read back")
		}
	}
	if err != nil {
		return s3CheckError(s3StepRead, err)
	}
	// An object left by an earlier check may carry no mutation token: a
	// provider that ignored a condition let a probe overwrite it. The replace
	// below writes a token and reads it back, so the ETag is enough here.
	if meta.ETag == "" {
		return s3CheckMismatch(s3StepRead, s3CheckMetadata, "ETag missing")
	}
	cleanupETag := meta.ETag
	if deleteEnabled {
		defer func() {
			if cleanupETag == "" {
				return
			}
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			_ = client.deleteObject(cleanup, key, cleanupETag)
		}()
	}
	wrong := "outpost-condition-probe-nonexistent"
	if err := expectS3Refusal(s3StepCreateTaken, client.putObject(ctx, key, nil, 0, "", "", "")); err != nil {
		return err
	}
	if err := expectS3Refusal(s3StepReplaceStale, client.putObject(ctx, key, nil, 0, wrong, "", "")); err != nil {
		return err
	}
	// The replacement carries its own token: a retried replace reads it back
	// to tell its own stored try from the object it replaces.
	replaced := uuid.NewString()
	if err := client.putObject(ctx, key, strings.NewReader(replaced), int64(len(replaced)), meta.ETag, replaced, ""); err != nil {
		return s3CheckWriteError(ctx, client, s3StepReplace, key, meta.ETag, err)
	}
	fresh, err := client.HeadObject(ctx, key)
	if err != nil {
		return s3CheckError(s3StepReadReplaced, err)
	}
	if fresh.ETag == "" || fresh.ETag == meta.ETag || fresh.Mutation != replaced {
		return s3CheckMismatch(s3StepReadReplaced, s3CheckMetadata, "replaced object did not read back")
	}
	cleanupETag = fresh.ETag
	if deleteEnabled {
		if err := expectS3Refusal(s3StepDeleteStale, client.deleteObject(ctx, key, wrong)); err != nil {
			return err
		}
		if err := client.deleteObject(ctx, key, fresh.ETag); err != nil {
			return s3CheckWriteError(ctx, client, s3StepDelete, key, fresh.ETag, err)
		}
		cleanupETag = ""
	}
	return nil
}
