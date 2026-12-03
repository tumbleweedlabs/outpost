package jobs

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const maxErrorSummaryRunes = 300

// QueueCounts summarizes how many jobs in one worker queue (pool) are in each
// lifecycle state.
type QueueCounts struct {
	Queue     Pool
	Queued    int64
	Running   int64
	Failed    int64
	Cancelled int64
	Succeeded int64
}

// AdminJobSummary is the privacy-safe metadata returned to Admins for one
// background job. It intentionally omits payload, Workspace ID, dedupe key,
// lease owner, and raw progress/error strings.
type AdminJobSummary struct {
	ID                string
	Kind              string
	Pool              Pool
	Status            Status
	Attempts          int64
	MaxAttempts       int64
	CancelRequestedAt *time.Time
	ErrorSummary      *string
	RunAt             time.Time
	CreatedAt         time.Time
	UpdatedAt         time.Time
	UpdatedAtRaw      string
}

// AdminListFilter selects a keyset page of AdminJobSummary entries.
type AdminListFilter struct {
	Status     Status
	Pool       Pool
	BeforeTime string
	BeforeID   string
	Limit      int64
}

// ValidStatus reports whether raw is a known job lifecycle status.
func ValidStatus(raw string) bool {
	switch Status(raw) {
	case StatusQueued, StatusRunning, StatusSucceeded, StatusFailed, StatusCancelled:
		return true
	default:
		return false
	}
}

// ValidPool reports whether raw is a registered worker pool name.
func ValidPool(raw string) bool {
	switch Pool(raw) {
	case PoolIO, PoolMaintenance:
		return true
	default:
		return false
	}
}

// AdminSummaryFromJob converts a Job into its privacy-safe AdminJobSummary
// with a redacted error summary.
func AdminSummaryFromJob(job Job) AdminJobSummary {
	var errSummary *string
	if job.LastError != nil && strings.TrimSpace(*job.LastError) != "" {
		redacted := RedactErrorSummary(*job.LastError)
		if redacted != "" {
			errSummary = &redacted
		}
	}
	return AdminJobSummary{
		ID:                job.ID,
		Kind:              job.Kind,
		Pool:              job.Pool,
		Status:            job.Status,
		Attempts:          job.Attempts,
		MaxAttempts:       job.MaxAttempts,
		CancelRequestedAt: job.CancelRequestedAt,
		ErrorSummary:      errSummary,
		RunAt:             job.RunAt.UTC(),
		CreatedAt:         job.CreatedAt.UTC(),
		UpdatedAt:         job.UpdatedAt.UTC(),
		UpdatedAtRaw:      db.FormatTime(job.UpdatedAt.UTC()),
	}
}

// QueueCounts returns per-queue job counts across all registered worker pools.
func (m *Manager) QueueCounts(ctx context.Context) ([]QueueCounts, error) {
	return m.QueueCountsTx(ctx, m.store.Queries())
}

// QueueCountsTx returns per-queue job counts using the supplied Queries handle
// (for consistent read snapshots alongside paginated job listings).
func (m *Manager) QueueCountsTx(ctx context.Context, q *sqlcgen.Queries) ([]QueueCounts, error) {
	rows, err := q.CountAdminJobsByPoolAndStatus(ctx)
	if err != nil {
		return nil, fmt.Errorf("jobs: count admin jobs: %w", err)
	}

	byPool := map[Pool]*QueueCounts{
		PoolIO:          {Queue: PoolIO},
		PoolMaintenance: {Queue: PoolMaintenance},
	}
	for _, r := range rows {
		p := Pool(r.Pool)
		entry, ok := byPool[p]
		if !ok {
			entry = &QueueCounts{Queue: p}
			byPool[p] = entry
		}
		switch Status(r.Status) {
		case StatusQueued:
			entry.Queued += r.JobCount
		case StatusRunning:
			entry.Running += r.JobCount
		case StatusFailed:
			entry.Failed += r.JobCount
		case StatusCancelled:
			entry.Cancelled += r.JobCount
		case StatusSucceeded:
			entry.Succeeded += r.JobCount
		}
	}

	order := make([]Pool, 0, len(byPool))
	for p := range byPool {
		order = append(order, p)
	}
	slices.SortFunc(order, func(a, b Pool) int {
		// Always show io and maintenance first in deterministic order.
		rank := func(p Pool) int {
			switch p {
			case PoolIO:
				return 0
			case PoolMaintenance:
				return 1
			default:
				return 2
			}
		}
		if ra, rb := rank(a), rank(b); ra != rb {
			return ra - rb
		}
		return strings.Compare(string(a), string(b))
	})

	out := make([]QueueCounts, 0, len(order))
	for _, p := range order {
		out = append(out, *byPool[p])
	}
	return out, nil
}

// ListAdminJobsTx returns up to filter.Limit privacy-safe job summaries ordered
// newest-updated first, using keyset pagination on (updated_at, id).
func (m *Manager) ListAdminJobsTx(ctx context.Context, q *sqlcgen.Queries, filter AdminListFilter) ([]AdminJobSummary, error) {
	beforeTime := filter.BeforeTime
	beforeID := filter.BeforeID
	if beforeTime == "" {
		beforeTime = "~"
		beforeID = "~"
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}

	switch {
	case filter.Pool != "" && filter.Status != "":
		rows, err := q.ListAdminJobsByPoolAndStatus(ctx, sqlcgen.ListAdminJobsByPoolAndStatusParams{
			Pool:       string(filter.Pool),
			Status:     string(filter.Status),
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs by pool and status: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	case filter.Pool != "":
		rows, err := q.ListAdminJobsByPool(ctx, sqlcgen.ListAdminJobsByPoolParams{
			Pool:       string(filter.Pool),
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs by pool: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	case filter.Status != "":
		rows, err := q.ListAdminJobsByStatus(ctx, sqlcgen.ListAdminJobsByStatusParams{
			Status:     string(filter.Status),
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs by status: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil

	default:
		rows, err := q.ListAdminJobs(ctx, sqlcgen.ListAdminJobsParams{
			BeforeTime: beforeTime,
			BeforeID:   beforeID,
			PageSize:   limit,
		})
		if err != nil {
			return nil, fmt.Errorf("jobs: list admin jobs: %w", err)
		}
		out := make([]AdminJobSummary, 0, len(rows))
		for _, r := range rows {
			item, err := adminSummaryFromCols(r.ID, r.Pool, r.Kind, r.Status, r.Attempts, r.MaxAttempts, r.RunAt, r.LastError, r.CancelRequestedAt, r.CreatedAt, r.UpdatedAt)
			if err != nil {
				return nil, err
			}
			out = append(out, item)
		}
		return out, nil
	}
}

func adminSummaryFromCols(
	jobID, pool, kind, status string,
	attempts, maxAttempts int64,
	runAtRaw string,
	lastErr, cancelReqRaw sql.NullString,
	createdAtRaw, updatedAtRaw string,
) (AdminJobSummary, error) {
	runAt, err := time.Parse(time.RFC3339Nano, runAtRaw)
	if err != nil {
		return AdminJobSummary{}, fmt.Errorf("jobs: parse run_at %q: %w", runAtRaw, err)
	}
	createdAt, err := time.Parse(time.RFC3339Nano, createdAtRaw)
	if err != nil {
		return AdminJobSummary{}, fmt.Errorf("jobs: parse created_at %q: %w", createdAtRaw, err)
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, updatedAtRaw)
	if err != nil {
		return AdminJobSummary{}, fmt.Errorf("jobs: parse updated_at %q: %w", updatedAtRaw, err)
	}
	var cancelReq *time.Time
	if cancelReqRaw.Valid && cancelReqRaw.String != "" {
		ts, err := time.Parse(time.RFC3339Nano, cancelReqRaw.String)
		if err != nil {
			return AdminJobSummary{}, fmt.Errorf("jobs: parse cancel_requested_at %q: %w", cancelReqRaw.String, err)
		}
		utc := ts.UTC()
		cancelReq = &utc
	}
	var errSummary *string
	if lastErr.Valid && strings.TrimSpace(lastErr.String) != "" {
		redacted := RedactErrorSummary(lastErr.String)
		if redacted != "" {
			errSummary = &redacted
		}
	}
	return AdminJobSummary{
		ID:                jobID,
		Kind:              kind,
		Pool:              Pool(pool),
		Status:            Status(status),
		Attempts:          attempts,
		MaxAttempts:       maxAttempts,
		CancelRequestedAt: cancelReq,
		ErrorSummary:      errSummary,
		RunAt:             runAt.UTC(),
		CreatedAt:         createdAt.UTC(),
		UpdatedAt:         updatedAt.UTC(),
		UpdatedAtRaw:      updatedAtRaw,
	}, nil
}

// RetryJobTx re-queues a failed job inside an existing Store.WriteTx. Workers
// and event subscribers are notified only after the transaction commits.
func (m *Manager) RetryJobTx(ctx context.Context, q *sqlcgen.Queries, jobID string) (Job, error) {
	if !id.IsValid(id.PrefixJob, jobID) {
		return Job{}, ErrJobNotFound
	}
	existing, err := q.GetJobByID(ctx, jobID)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobNotFound
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: get job for retry: %w", err)
	}
	if Status(existing.Status) != StatusFailed {
		return Job{}, ErrJobNotRetryable
	}
	// Jobs with an OnFailed hook settle their owning domain record when they
	// fail (for example mail_outbox entries for mail.send_message) and must be
	// retried through their domain workflow rather than a raw job requeue.
	if m.onFailedFor(existing.Kind) != nil {
		return Job{}, ErrJobNotRetryable
	}

	nowStr := db.FormatTime(m.clock.Now().UTC())
	row, err := q.AdminRetryFailedJob(ctx, sqlcgen.AdminRetryFailedJobParams{
		RunAt:     nowStr,
		UpdatedAt: nowStr,
		ID:        jobID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, ErrJobBusy
	}
	if err != nil {
		return Job{}, fmt.Errorf("jobs: retry failed job: %w", err)
	}
	retried, err := jobFromRow(row)
	if err != nil {
		return Job{}, err
	}
	db.AfterCommit(ctx, func() {
		m.wakePool(retried.Pool)
		m.notifyUpdated(retried)
	})
	return retried, nil
}

// CancelJobTx cancels a queued job immediately, or marks a running job to stop
// at its next cooperative checkpoint, inside an existing Store.WriteTx.
// Returns the updated job and its status prior to cancellation.
func (m *Manager) CancelJobTx(ctx context.Context, q *sqlcgen.Queries, jobID string) (Job, Status, error) {
	if !id.IsValid(id.PrefixJob, jobID) {
		return Job{}, "", ErrJobNotFound
	}
	existing, err := q.GetJobByID(ctx, jobID)
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, "", ErrJobNotFound
	}
	if err != nil {
		return Job{}, "", fmt.Errorf("jobs: get job for cancel: %w", err)
	}

	prevStatus := Status(existing.Status)
	nowStr := db.FormatTime(m.clock.Now().UTC())
	switch prevStatus {
	case StatusQueued:
		row, err := q.AdminCancelQueuedJob(ctx, sqlcgen.AdminCancelQueuedJobParams{
			UpdatedAt: nowStr,
			ID:        jobID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return Job{}, "", ErrJobNotCancellable
		}
		if err != nil {
			return Job{}, "", fmt.Errorf("jobs: cancel queued job: %w", err)
		}
		cancelled, err := jobFromRow(row)
		if err != nil {
			return Job{}, "", err
		}
		if onFail := m.onFailedFor(cancelled.Kind); onFail != nil {
			if hookErr := onFail(ctx, q, cancelled, ErrJobCancelled); hookErr != nil {
				if ctx.Err() != nil {
					return Job{}, "", fmt.Errorf("jobs: on-failed hook for cancelled job: %w", hookErr)
				}
				m.logger.Error("on-failed hook failed during queued job cancel", "job_id", cancelled.ID, "kind", cancelled.Kind, "error", hookErr)
			}
		}
		db.AfterCommit(ctx, func() {
			m.notifyUpdated(cancelled)
			m.reschedulePeriodicIfRegistered(cancelled)
		})
		return cancelled, prevStatus, nil

	case StatusRunning:
		row, err := q.AdminRequestCancelRunningJob(ctx, sqlcgen.AdminRequestCancelRunningJobParams{
			CancelRequestedAt: sql.NullString{String: nowStr, Valid: true},
			UpdatedAt:         nowStr,
			ID:                jobID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return Job{}, "", ErrJobNotCancellable
		}
		if err != nil {
			return Job{}, "", fmt.Errorf("jobs: request cancel running job: %w", err)
		}
		updated, err := jobFromRow(row)
		if err != nil {
			return Job{}, "", err
		}
		db.AfterCommit(ctx, func() {
			m.markRunningCancelRequested(updated.ID)
			m.notifyUpdated(updated)
		})
		return updated, prevStatus, nil

	default:
		return Job{}, "", ErrJobNotCancellable
	}
}

var (
	reHTTPStatusCode = regexp.MustCompile(`\b(?:http(?:\s+status)?|status(?:\s+code)?|failed:)\s*([45]\d{2})\b`)
	reSMTPStatusCode = regexp.MustCompile(`\b([45][0-5]\d)\b(?:\s+[45]\.\d+\.\d+)?`)
	reIMAPRespCode   = regexp.MustCompile(`\[(NONEXISTENT|AUTHENTICATIONFAILED|OVERQUOTA|TRYCREATE|UNAVAILABLE|CLOSED|CANNOT|EXPIRED|NOPERM|READ-ONLY|INUSE|LIMIT|SERVERBUG|CLIENTBUG|ALERT)\]`)
)

// RedactErrorSummary produces an allowlisted, privacy-safe summary of a raw job
// error. It never echoes arbitrary substrings from raw errors, ensuring that
// secrets, credentials, hostnames, email addresses, file paths, mail subjects,
// and bare folder/mailbox names can never reach Admin responses, streams, or logs.
func RedactErrorSummary(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)

	// 1. Exact/known internal job lifecycle errors (no user content).
	switch {
	case strings.Contains(lower, "job lease expired after max attempts"):
		return "job lease expired after max attempts"
	case strings.Contains(lower, "no registered handler for job kind"):
		return "no registered handler for job kind"
	case strings.Contains(lower, "job handler panicked"):
		return "job handler panicked (" + logging.RedactedValue + ")"
	case strings.Contains(lower, "jobs: cancelled"):
		return "job cancelled"
	case strings.Contains(lower, "owner not active") || strings.Contains(lower, "account suspended"):
		return "job skipped because account is not active"
	}

	// 2. Optional media tools.
	for _, tool := range []string{"poppler", "pdftoppm", "pdftotext", "ffmpeg", "libvips", "vips"} {
		if strings.Contains(lower, tool) && (strings.Contains(lower, "not found") || strings.Contains(lower, "executable file not found")) {
			return fmt.Sprintf("optional media tool (%s) not found on PATH", tool)
		}
	}

	// 3. Authentication / sign-in failures.
	switch {
	case strings.Contains(lower, "sign-in failed") || strings.Contains(lower, "authenticationfailed") ||
		strings.Contains(lower, "invalid credentials") || strings.Contains(lower, "auth failed") ||
		strings.Contains(lower, "unauthorized") || strings.Contains(lower, "401"):
		return "authentication failed; reconnect or check credentials (" + logging.RedactedValue + ")"
	}

	// 4. Determine optional protocol/subsystem prefix from allowlisted markers.
	prefix := ""
	switch {
	case strings.Contains(lower, "imap") || strings.Contains(lower, "uid search") ||
		strings.Contains(lower, "examine ") || strings.Contains(lower, "select ") ||
		strings.Contains(lower, "append draft") || strings.Contains(lower, "mailbox"):
		prefix = "IMAP error"
	case strings.Contains(lower, "smtp"):
		prefix = "SMTP error"
	case strings.Contains(lower, "pop3"):
		prefix = "POP3 error"
	case strings.Contains(lower, "caldav") || strings.Contains(lower, "carddav"):
		prefix = "DAV sync error"
	case strings.Contains(lower, "sqlite") || strings.Contains(lower, "database is locked"):
		prefix = "database error"
	case strings.Contains(lower, "s3://") || strings.Contains(lower, "s3 "):
		prefix = "S3 storage error"
	}

	// 5. Extract allowlisted failure causes (strictly fixed phrases or numeric/RFC codes).
	var causes []string
	addCause := func(c string) {
		if !slices.Contains(causes, c) {
			causes = append(causes, c)
		}
	}

	if m := reIMAPRespCode.FindStringSubmatch(strings.ToUpper(trimmed)); len(m) == 2 {
		if prefix == "" {
			prefix = "IMAP error"
		}
		addCause("[" + m[1] + "]")
	}

	if m := reHTTPStatusCode.FindStringSubmatch(lower); len(m) == 2 {
		if prefix == "" {
			prefix = "upstream HTTP error"
		}
		addCause("HTTP " + m[1])
	} else if prefix == "SMTP error" {
		if m := reSMTPStatusCode.FindStringSubmatch(trimmed); len(m) == 2 {
			addCause("SMTP " + m[1])
		}
	} else if m := reSMTPStatusCode.FindStringSubmatch(trimmed); len(m) == 2 &&
		(strings.Contains(lower, "recipient") || strings.Contains(lower, "relay") || strings.Contains(lower, "mailbox") || strings.Contains(lower, "rejected")) {
		if prefix == "" {
			prefix = "SMTP error"
		}
		addCause("SMTP " + m[1])
	}

	switch {
	case strings.Contains(lower, "no such host") || strings.Contains(lower, "lookup "):
		addCause("DNS lookup failed")
	case strings.Contains(lower, "connection refused"):
		addCause("connection refused")
	case strings.Contains(lower, "connection reset by peer"):
		addCause("connection reset by peer")
	case strings.Contains(lower, "i/o timeout") || strings.Contains(lower, "context deadline exceeded") || strings.Contains(lower, "timed out") || strings.Contains(lower, "timeout"):
		addCause("timed out")
	case strings.Contains(lower, "unexpected eof") || strings.HasSuffix(lower, ": eof") || lower == "eof":
		addCause("unexpected EOF")
	case strings.Contains(lower, "x509:") || strings.Contains(lower, "tls:") || strings.Contains(lower, "certificate"):
		addCause("TLS handshake or certificate error")
	case strings.Contains(lower, "network is unreachable") || strings.Contains(lower, "no route to host"):
		addCause("network unreachable")
	case strings.Contains(lower, "destination blocked") || strings.Contains(lower, "private address") || strings.Contains(lower, "loopback"):
		addCause("outbound address blocked by policy")
	}

	switch {
	case strings.Contains(lower, "permission denied"):
		addCause("permission denied")
	case strings.Contains(lower, "no such file or directory"):
		addCause("file not found")
	case strings.Contains(lower, "no space left on device"):
		addCause("no space left on device")
	case strings.Contains(lower, "database is locked") || strings.Contains(lower, "sqlite_busy"):
		addCause("database busy")
	case strings.Contains(lower, "context canceled"):
		addCause("operation cancelled")
	}

	var summary string
	switch {
	case prefix != "" && len(causes) > 0:
		summary = fmt.Sprintf("%s: %s (%s)", prefix, strings.Join(causes, ", "), logging.RedactedValue)
	case prefix != "":
		summary = fmt.Sprintf("%s (%s)", prefix, logging.RedactedValue)
	case len(causes) > 0:
		summary = fmt.Sprintf("%s (%s)", strings.Join(causes, ", "), logging.RedactedValue)
	default:
		summary = "job execution failed (" + logging.RedactedValue + ")"
	}
	if utf8.RuneCountInString(summary) > maxErrorSummaryRunes {
		runes := []rune(summary)
		summary = strings.TrimSpace(string(runes[:maxErrorSummaryRunes-1])) + "…"
	}
	return summary
}
