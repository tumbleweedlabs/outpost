package settings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// JobKindStorageWarningEmail is the PoolIO job kind that sends a storage
	// threshold crossing email to a Workspace owner and active Instance Admins.
	JobKindStorageWarningEmail = "storage.send_warning_email"

	storageWarningThreshold85  = config.StorageWarningPercent
	storageWarningThreshold100 = 100

	storageWarningCheckTimeout = 5 * time.Second
)

type storageWarningEmailPayload struct {
	WorkspaceID      string `json:"workspace_id"`
	ThresholdPercent int    `json:"threshold_percent"`
	TotalBytes       int64  `json:"total_bytes"`
	ThresholdBytes   int64  `json:"threshold_bytes"`
}

type storageWarningEmailProgress struct {
	Delivered []string `json:"delivered,omitempty"`
}

// RegisterStorageWarningJobs attaches the durable job manager used to deliver
// storage threshold warning emails asynchronously without blocking uploads.
func (s *Service) RegisterStorageWarningJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return errors.New("settings: jobs manager is required for storage warnings")
	}
	if err := mgr.Register(JobKindStorageWarningEmail, jobs.PoolIO, s.handleStorageWarningEmailJob); err != nil {
		return err
	}
	s.jobs.Store(mgr)
	return nil
}

// OnWorkspaceChange reacts to committed Drive and storage threshold mutations
// to keep per-Workspace storage warning records in sync and enqueue crossing
// emails when Outbound SMTP is configured.
func (s *Service) OnWorkspaceChange(ch wsync.Change) {
	if s == nil || ch.WorkspaceID == "" || ch.Pillar != "drive" {
		return
	}
	switch ch.ResourceType {
	case "item", "trash_item", "storage", "storage_usage":
	default:
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), storageWarningCheckTimeout)
	defer cancel()
	if err := s.CheckWorkspaceStorageWarnings(ctx, ch.WorkspaceID); err != nil && !isStorageWarningShutdownErr(err) {
		s.logger.WarnContext(ctx, "storage warning check failed",
			"workspace_id", ch.WorkspaceID,
			"error", err,
		)
	}
	// Always schedule coalesced storage.usage_changed delivery regardless of
	// whether warning flags changed in CheckWorkspaceStorageWarnings.
	s.scheduleStorageUsageChanged(ch.WorkspaceID, false)
}

// CheckAllStorageWarnings evaluates every Workspace against the active
// configuration, updating warning records and enqueueing crossing emails for
// any Workspace whose state changed (for example after an Admin updates the
// Instance default threshold or after startup with updated config).
func (s *Service) CheckAllStorageWarnings(ctx context.Context) {
	if s == nil {
		return
	}
	listCtx, cancel := context.WithTimeout(ctx, storageWarningCheckTimeout)
	rows, err := s.store.Queries().ListAllWorkspaceStorageWarningSnapshots(listCtx)
	cancel()
	if err != nil {
		if !isStorageWarningShutdownErr(err) {
			s.logger.WarnContext(ctx, "list workspace storage warnings failed", "error", err)
		}
		return
	}
	cfg := s.cfgFn()
	for _, row := range rows {
		threshold, _ := cfg.EffectiveStorageThreshold(row.StorageSlug, row.StorageThresholdBytes.Int64, row.StorageThresholdBytes.Valid)
		reached85, reached100 := storageThresholdsReached(row.TotalBytes, threshold)
		if (row.Warned85 != 0) == reached85 && (row.Warned100 != 0) == reached100 {
			continue
		}
		wsCtx, wsCancel := context.WithTimeout(ctx, storageWarningCheckTimeout)
		err := s.CheckWorkspaceStorageWarnings(wsCtx, row.WorkspaceID)
		wsCancel()
		if err != nil && !isStorageWarningShutdownErr(err) {
			s.logger.WarnContext(ctx, "storage warning check failed",
				"workspace_id", row.WorkspaceID,
				"error", err,
			)
		}
	}
}

// CheckWorkspaceStorageWarnings reconciles the stored 85%/100% warning flags
// for workspaceID against its current indexed usage and effective threshold.
// When usage stays in the same state, it exits after a single read without
// acquiring the SQLite write lock. On a new crossing, it records the warning
// and enqueues a PoolIO email job in the same transaction when SMTP is active.
// The warning row stays recorded even if the email job eventually fails so
// further uploads do not queue duplicate failing jobs; Admins can retry the
// failed job once SMTP recovers.
func (s *Service) CheckWorkspaceStorageWarnings(ctx context.Context, workspaceID string) error {
	if s == nil || workspaceID == "" {
		return nil
	}
	snap, err := s.store.Queries().GetWorkspaceStorageWarningSnapshot(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	threshold, _ := s.cfgFn().EffectiveStorageThreshold(snap.StorageSlug, snap.StorageThresholdBytes.Int64, snap.StorageThresholdBytes.Valid)
	reached85, reached100 := storageThresholdsReached(snap.TotalBytes, threshold)
	if (snap.Warned85 != 0) == reached85 && (snap.Warned100 != 0) == reached100 {
		return nil
	}

	var quotaEvent *QuotaWarningEvent
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		snap, err := q.GetWorkspaceStorageWarningSnapshot(ctx, workspaceID)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		threshold, _ := s.cfgFn().EffectiveStorageThreshold(snap.StorageSlug, snap.StorageThresholdBytes.Int64, snap.StorageThresholdBytes.Valid)
		reached85, reached100 := storageThresholdsReached(snap.TotalBytes, threshold)
		warned85 := snap.Warned85 != 0
		warned100 := snap.Warned100 != 0
		if warned85 == reached85 && warned100 == reached100 {
			return nil
		}

		nowStr := db.FormatTime(s.clock.Now())
		var notifyPercent int

		if !reached100 && warned100 {
			if err := q.DeleteStorageWarning(ctx, sqlcgen.DeleteStorageWarningParams{
				WorkspaceID:      workspaceID,
				ThresholdPercent: storageWarningThreshold100,
			}); err != nil {
				return err
			}
		}
		if !reached85 && warned85 {
			if err := q.DeleteStorageWarning(ctx, sqlcgen.DeleteStorageWarningParams{
				WorkspaceID:      workspaceID,
				ThresholdPercent: storageWarningThreshold85,
			}); err != nil {
				return err
			}
		}

		if reached100 {
			// Record 85% alongside 100% when jumping straight past both marks so
			// dropping back between 85% and 100% does not fire a belated 85% email.
			if !warned85 {
				if _, err := q.RecordStorageWarning(ctx, sqlcgen.RecordStorageWarningParams{
					WorkspaceID:      workspaceID,
					ThresholdPercent: storageWarningThreshold85,
					TriggeredAt:      nowStr,
				}); err != nil {
					return err
				}
			}
			if !warned100 {
				inserted, err := q.RecordStorageWarning(ctx, sqlcgen.RecordStorageWarningParams{
					WorkspaceID:      workspaceID,
					ThresholdPercent: storageWarningThreshold100,
					TriggeredAt:      nowStr,
				})
				if err != nil {
					return err
				}
				if inserted > 0 {
					notifyPercent = storageWarningThreshold100
				}
			}
		} else if reached85 && !warned85 {
			inserted, err := q.RecordStorageWarning(ctx, sqlcgen.RecordStorageWarningParams{
				WorkspaceID:      workspaceID,
				ThresholdPercent: storageWarningThreshold85,
				TriggeredAt:      nowStr,
			})
			if err != nil {
				return err
			}
			if inserted > 0 {
				notifyPercent = storageWarningThreshold85
			}
		}

		if notifyPercent == 0 {
			return nil
		}
		status := config.StorageWarning
		if notifyPercent >= storageWarningThreshold100 {
			status = config.StorageExceeded
		}
		quotaEvent = &QuotaWarningEvent{
			WorkspaceID:      workspaceID,
			ThresholdPercent: notifyPercent,
			TotalBytes:       snap.TotalBytes,
			ThresholdBytes:   threshold,
			Status:           status,
		}
		if s.mailer == nil || !s.mailer.Configured() {
			return nil
		}
		mgr := s.jobs.Load()
		if mgr == nil {
			return nil
		}
		payload, err := json.Marshal(storageWarningEmailPayload{
			WorkspaceID:      workspaceID,
			ThresholdPercent: notifyPercent,
			TotalBytes:       snap.TotalBytes,
			ThresholdBytes:   threshold,
		})
		if err != nil {
			return err
		}
		_, err = mgr.EnqueueTx(ctx, q, jobs.EnqueueInput{
			WorkspaceID: workspaceID,
			Pool:        jobs.PoolIO,
			Kind:        JobKindStorageWarningEmail,
			Payload:     payload,
			MaxAttempts: 3,
		})
		return err
	})
	if err != nil {
		return err
	}
	if quotaEvent != nil && s.onQuotaWarning != nil {
		s.onQuotaWarning(*quotaEvent)
	}
	return nil
}

func (s *Service) handleStorageWarningEmailJob(ctx context.Context, rc jobs.RunContext) error {
	var payload storageWarningEmailPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil {
		return jobs.Permanent(fmt.Errorf("decode storage warning payload: %w", err))
	}
	if payload.WorkspaceID == "" ||
		(payload.ThresholdPercent != storageWarningThreshold85 && payload.ThresholdPercent != storageWarningThreshold100) ||
		payload.ThresholdBytes <= 0 {
		return jobs.Permanent(errors.New("invalid storage warning job payload"))
	}
	if s.mailer == nil || !s.mailer.Configured() {
		return nil
	}

	q := s.store.Queries()
	owner, err := q.GetWorkspaceOwnerForWarning(ctx, payload.WorkspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load workspace owner: %w", err)
	}
	adminEmails, err := q.ListActiveAdminEmails(ctx)
	if err != nil {
		return fmt.Errorf("list active admin emails: %w", err)
	}
	recipients := buildStorageWarningRecipients(owner, adminEmails)
	if len(recipients) == 0 {
		return nil
	}

	instanceName := "Outpost"
	if cfg := s.cfgFn(); cfg != nil && strings.TrimSpace(cfg.InstanceName) != "" {
		instanceName = strings.TrimSpace(cfg.InstanceName)
	}
	subject, body := composeStorageWarningEmail(instanceName, owner, payload)

	var progress storageWarningEmailProgress
	if len(rc.Job.Progress) > 0 {
		_ = json.Unmarshal(rc.Job.Progress, &progress)
	}
	delivered := make(map[string]struct{}, len(progress.Delivered))
	for _, addr := range progress.Delivered {
		delivered[strings.ToLower(addr)] = struct{}{}
	}

	// Send one individual email per recipient so one rejected/invalid address
	// cannot block delivery to the others and recipients do not see each
	// other's email addresses in To:. Checkpoint delivered addresses in job
	// progress so transient retries never send duplicates.
	var firstTempErr error
	var firstPermErr error
	for _, addr := range recipients {
		key := strings.ToLower(addr)
		if _, done := delivered[key]; done {
			continue
		}
		_, sendErr := s.mailer.Send(ctx, mailer.Message{
			To:       []string{addr},
			Subject:  subject,
			TextBody: body,
		})
		if sendErr == nil {
			delivered[key] = struct{}{}
			progress.Delivered = append(progress.Delivered, key)
			if rc.UpdateProgress != nil {
				if raw, merr := json.Marshal(progress); merr == nil {
					if uerr := rc.UpdateProgress(ctx, raw); uerr != nil && !isStorageWarningShutdownErr(uerr) {
						s.logger.WarnContext(ctx, "storage warning progress update failed",
							"workspace_id", payload.WorkspaceID,
							"error", uerr,
						)
					}
				}
			}
			continue
		}
		if errors.Is(sendErr, mailer.ErrNotConfigured) {
			return nil
		}
		// Server-wide failures apply equally to every remaining recipient.
		if errors.Is(sendErr, mailer.ErrDestinationBlocked) || errors.Is(sendErr, mailer.ErrAuthFailed) {
			return jobs.Permanent(sendErr)
		}
		if errors.Is(sendErr, mailer.ErrConnectionFailed) {
			return sendErr
		}
		if isPermanentStorageWarningMailError(sendErr) {
			if firstPermErr == nil {
				firstPermErr = sendErr
			}
			continue
		}
		if firstTempErr == nil {
			firstTempErr = sendErr
		}
	}

	if firstTempErr != nil {
		return firstTempErr
	}
	if firstPermErr != nil {
		return jobs.Permanent(firstPermErr)
	}
	return nil
}

func isPermanentStorageWarningMailError(err error) bool {
	if errors.Is(err, mailer.ErrInvalidConfig) ||
		errors.Is(err, mailer.ErrDestinationBlocked) ||
		errors.Is(err, mailer.ErrAuthFailed) {
		return true
	}
	var rejected *mailer.RejectedError
	if errors.As(err, &rejected) {
		return !rejected.Temporary()
	}
	return false
}

func isStorageWarningShutdownErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, sql.ErrConnDone) ||
		errors.Is(err, context.Canceled) ||
		strings.Contains(err.Error(), "database is closed")
}

func storageThresholdsReached(total, threshold int64) (reached85, reached100 bool) {
	status := config.StorageStatus(total, threshold)
	reached100 = status == config.StorageExceeded
	return reached100 || status == config.StorageWarning, reached100
}

func buildStorageWarningRecipients(owner sqlcgen.GetWorkspaceOwnerForWarningRow, adminEmails []string) []string {
	seen := make(map[string]struct{}, len(adminEmails)+1)
	out := make([]string, 0, len(adminEmails)+1)
	add := func(addr string) {
		addr = strings.TrimSpace(addr)
		if addr == "" {
			return
		}
		key := strings.ToLower(addr)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		out = append(out, addr)
	}
	if owner.Status == "active" {
		add(owner.Email)
	}
	for _, email := range adminEmails {
		add(email)
	}
	return out
}

func composeStorageWarningEmail(instanceName string, owner sqlcgen.GetWorkspaceOwnerForWarningRow, payload storageWarningEmailPayload) (subject, body string) {
	userLabel := formatStorageWarningUserLabel(owner.DisplayName, owner.Username)
	used := formatStorageBytes(payload.TotalBytes)
	limit := formatStorageBytes(payload.ThresholdBytes)
	pct := storageUsagePercent(payload.TotalBytes, payload.ThresholdBytes, payload.ThresholdPercent)

	var lead string
	if payload.ThresholdPercent >= storageWarningThreshold100 {
		subject = fmt.Sprintf("%s: Storage limit reached for %s (100%%)", instanceName, userLabel)
		lead = fmt.Sprintf("%s's Workspace on %s has reached 100%% of its soft storage limit.", userLabel, instanceName)
	} else {
		subject = fmt.Sprintf("%s: Storage warning for %s (85%% of limit reached)", instanceName, userLabel)
		lead = fmt.Sprintf("%s's Workspace on %s has passed 85%% of its soft storage limit.", userLabel, instanceName)
	}

	body = fmt.Sprintf(
		"%s\n\nCurrent usage: %s (%d%% of %s)\nSoft limit: %s\n\nUploads are not blocked and no files have been deleted. You can free up space by deleting files and emptying Trash, or an Admin can raise the storage threshold in Admin > Storage.\n",
		lead,
		used,
		pct,
		limit,
		limit,
	)
	return subject, body
}

func formatStorageWarningUserLabel(displayName, username string) string {
	displayName = strings.TrimSpace(displayName)
	username = strings.TrimSpace(username)
	switch {
	case displayName != "" && username != "" && !strings.EqualFold(displayName, username):
		return fmt.Sprintf("%s (%s)", displayName, username)
	case displayName != "":
		return displayName
	case username != "":
		return username
	default:
		return "User"
	}
}

func storageUsagePercent(total, threshold int64, minPercent int) int {
	if threshold <= 0 || total <= 0 {
		return 0
	}
	pct := int(math.Floor((float64(total) / float64(threshold)) * 100))
	if pct < minPercent {
		pct = minPercent
	}
	return pct
}

func formatStorageBytes(n int64) string {
	if n < 0 {
		n = 0
	}
	if n < 1000 {
		return fmt.Sprintf("%d B", n)
	}
	units := [...]string{"B", "KB", "MB", "GB", "TB"}
	value := float64(n)
	unit := 0
	for value >= 1000 && unit < len(units)-1 {
		value /= 1000
		unit++
	}
	if value >= 100 || math.Mod(value, 1) == 0 {
		return fmt.Sprintf("%.0f %s", value, units[unit])
	}
	return fmt.Sprintf("%.1f %s", value, units[unit])
}
