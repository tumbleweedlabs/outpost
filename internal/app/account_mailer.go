package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
)

const (
	// JobKindSendInviteEmail delivers an Admin-created or renewed invite link email.
	JobKindSendInviteEmail = "auth.send_invite_email"
	// JobKindSendPasswordResetEmail delivers an Admin-issued password reset link email.
	JobKindSendPasswordResetEmail = "auth.send_password_reset_email"
	// JobKindSendTOTPResetEmail delivers an Admin-issued 2FA reset link email.
	JobKindSendTOTPResetEmail = "auth.send_totp_reset_email"

	accountEmailMaxAttempts = 3

	accountEmailPurposeInvite        = "job.auth.send_invite_email"
	accountEmailPurposePasswordReset = "job.auth.send_password_reset_email"
	accountEmailPurposeTOTPReset     = "job.auth.send_totp_reset_email"

	accountEmailAuditActorType = "system"
	accountEmailAuditActorID   = "account_mailer"

	auditInviteEmailSentAction          = "admin.invite_email_sent"
	auditInviteEmailFailedAction        = "admin.invite_email_failed"
	auditPasswordResetEmailSentAction   = "admin.password_reset_email_sent"
	auditPasswordResetEmailFailedAction = "admin.password_reset_email_failed"
	auditTOTPResetEmailSentAction       = "admin.totp_reset_email_sent"
	auditTOTPResetEmailFailedAction     = "admin.totp_reset_email_failed"
)

type encryptedAccountEmailJobPayload struct {
	RecordID string `json:"record_id"`
	Envelope string `json:"envelope"`
}

type accountEmailPayload struct {
	RecipientEmail string    `json:"recipient_email"`
	LinkURL        string    `json:"link_url"`
	ExpiresAt      time.Time `json:"expires_at"`
	InviteID       string    `json:"invite_id,omitempty"`
	ResetLinkID    string    `json:"reset_link_id,omitempty"`
	UserID         string    `json:"user_id,omitempty"`
	WorkspaceID    string    `json:"workspace_id,omitempty"`
	Source         string    `json:"source"`
}

type accountMailer struct {
	store  *db.Store
	crypto *crypto.Service
	mailer *mailer.Sender
	jobs   *jobs.Manager
	clock  clock.Clock
	cfgFn  func() *config.Config
	logger *slog.Logger
}

func newAccountMailer(
	store *db.Store,
	cryptoSvc *crypto.Service,
	mailerSvc *mailer.Sender,
	jobsMgr *jobs.Manager,
	clk clock.Clock,
	cfgFn func() *config.Config,
	logger *slog.Logger,
) *accountMailer {
	return &accountMailer{
		store:  store,
		crypto: cryptoSvc,
		mailer: mailerSvc,
		jobs:   jobsMgr,
		clock:  clk,
		cfgFn:  cfgFn,
		logger: logger,
	}
}

func (m *accountMailer) registerJobs() error {
	if err := m.jobs.Register(JobKindSendInviteEmail, jobs.PoolIO, m.handleInviteEmailJob); err != nil {
		return err
	}
	if err := m.jobs.RegisterOnFailed(JobKindSendInviteEmail, m.onInviteEmailFailed); err != nil {
		return err
	}
	if err := m.jobs.Register(JobKindSendPasswordResetEmail, jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
		return m.handleResetLinkEmailJob(ctx, rc, auth.ResetPassword)
	}); err != nil {
		return err
	}
	if err := m.jobs.RegisterOnFailed(JobKindSendPasswordResetEmail, func(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
		return m.onResetLinkEmailFailed(ctx, q, job, cause, auth.ResetPassword)
	}); err != nil {
		return err
	}
	if err := m.jobs.Register(JobKindSendTOTPResetEmail, jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
		return m.handleResetLinkEmailJob(ctx, rc, auth.ResetTOTP)
	}); err != nil {
		return err
	}
	if err := m.jobs.RegisterOnFailed(JobKindSendTOTPResetEmail, func(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
		return m.onResetLinkEmailFailed(ctx, q, job, cause, auth.ResetTOTP)
	}); err != nil {
		return err
	}
	return nil
}

func (m *accountMailer) SMTPConfigured() bool {
	return m != nil && m.mailer != nil && m.mailer.Configured()
}

func (m *accountMailer) EnqueueInviteEmailTx(ctx context.Context, q *sqlcgen.Queries, req auth.InviteEmailRequest) error {
	raw, err := m.encryptPayload(ctx, req.InviteID, accountEmailPurposeInvite, accountEmailPayload{
		RecipientEmail: req.RecipientEmail,
		LinkURL:        req.LinkURL,
		ExpiresAt:      req.ExpiresAt.UTC(),
		InviteID:       req.InviteID,
		WorkspaceID:    req.WorkspaceID,
		Source:         req.Source,
	})
	if err != nil {
		return err
	}
	_, err = m.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        JobKindSendInviteEmail,
		Payload:     raw,
		MaxAttempts: accountEmailMaxAttempts,
	})
	return err
}

func (m *accountMailer) EnqueueResetLinkEmailTx(ctx context.Context, q *sqlcgen.Queries, req auth.ResetLinkEmailRequest) error {
	var kind, purpose string
	switch req.Kind {
	case auth.ResetPassword:
		kind = JobKindSendPasswordResetEmail
		purpose = accountEmailPurposePasswordReset
	case auth.ResetTOTP:
		kind = JobKindSendTOTPResetEmail
		purpose = accountEmailPurposeTOTPReset
	default:
		return fmt.Errorf("account_mailer: unsupported reset kind %q", req.Kind)
	}
	raw, err := m.encryptPayload(ctx, req.ResetLinkID, purpose, accountEmailPayload{
		RecipientEmail: req.RecipientEmail,
		LinkURL:        req.LinkURL,
		ExpiresAt:      req.ExpiresAt.UTC(),
		ResetLinkID:    req.ResetLinkID,
		UserID:         req.UserID,
		WorkspaceID:    req.WorkspaceID,
		Source:         req.Source,
	})
	if err != nil {
		return err
	}
	_, err = m.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: req.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        kind,
		Payload:     raw,
		MaxAttempts: accountEmailMaxAttempts,
	})
	return err
}

func (m *accountMailer) encryptPayload(ctx context.Context, recordID, purpose string, payload accountEmailPayload) (json.RawMessage, error) {
	plain, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal account email payload: %w", err)
	}
	defer clear(plain)
	envelope, err := m.crypto.EncryptForInstance(ctx, recordID, purpose, plain)
	if err != nil {
		return nil, fmt.Errorf("encrypt account email payload: %w", err)
	}
	wrapped, err := json.Marshal(encryptedAccountEmailJobPayload{
		RecordID: recordID,
		Envelope: envelope,
	})
	if err != nil {
		return nil, fmt.Errorf("marshal encrypted account email job payload: %w", err)
	}
	return wrapped, nil
}

func (m *accountMailer) decryptPayload(ctx context.Context, raw json.RawMessage, purpose string) (encryptedAccountEmailJobPayload, accountEmailPayload, error) {
	var wrapped encryptedAccountEmailJobPayload
	if err := json.Unmarshal(raw, &wrapped); err != nil {
		return wrapped, accountEmailPayload{}, fmt.Errorf("decode encrypted account email payload: %w", err)
	}
	if wrapped.RecordID == "" || wrapped.Envelope == "" {
		return wrapped, accountEmailPayload{}, errors.New("account email payload missing record_id or envelope")
	}
	plain, err := m.crypto.DecryptForInstance(ctx, wrapped.RecordID, purpose, wrapped.Envelope)
	if err != nil {
		return wrapped, accountEmailPayload{}, fmt.Errorf("decrypt account email payload: %w", err)
	}
	defer clear(plain)
	var payload accountEmailPayload
	if err := json.Unmarshal(plain, &payload); err != nil {
		return wrapped, accountEmailPayload{}, fmt.Errorf("unmarshal account email payload: %w", err)
	}
	return wrapped, payload, nil
}

func (m *accountMailer) instanceName() string {
	if m.cfgFn != nil {
		if cfg := m.cfgFn(); cfg != nil && strings.TrimSpace(cfg.InstanceName) != "" {
			return strings.TrimSpace(cfg.InstanceName)
		}
	}
	return "Outpost"
}

func (m *accountMailer) completeNoOp(ctx context.Context, rc jobs.RunContext) error {
	return m.store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return rc.CompleteTx(txCtx, q, nil)
	})
}

func (m *accountMailer) handleInviteEmailJob(ctx context.Context, rc jobs.RunContext) error {
	if !m.SMTPConfigured() {
		return m.completeNoOp(ctx, rc)
	}
	wrapped, payload, err := m.decryptPayload(ctx, rc.Job.Payload, accountEmailPurposeInvite)
	if err != nil {
		return jobs.Permanent(err)
	}
	if payload.InviteID == "" || payload.InviteID != wrapped.RecordID || payload.RecipientEmail == "" || payload.LinkURL == "" {
		return jobs.Permanent(errors.New("invalid invite email job payload"))
	}

	row, err := m.store.Queries().GetInviteByID(ctx, payload.InviteID)
	if errors.Is(err, sql.ErrNoRows) {
		return m.completeNoOp(ctx, rc)
	}
	if err != nil {
		return fmt.Errorf("load invite %s: %w", payload.InviteID, err)
	}
	now := m.clock.Now().UTC()
	expiresAt, err := parseAccountEmailTimestamp(row.ExpiresAt)
	if err != nil {
		return jobs.Permanent(fmt.Errorf("parse invite expiry: %w", err))
	}
	if row.ID != payload.InviteID || row.UsedAt.Valid || row.RevokedAt.Valid || !now.Before(expiresAt) {
		return m.completeNoOp(ctx, rc)
	}

	msg := mailer.ComposeInviteEmail(m.instanceName(), payload.RecipientEmail, payload.LinkURL, expiresAt)
	res, sendErr := m.mailer.Send(ctx, msg)
	if sendErr != nil {
		if errors.Is(sendErr, mailer.ErrNotConfigured) {
			return m.completeNoOp(ctx, rc)
		}
		if isPermanentAccountEmailError(sendErr) {
			return jobs.Permanent(sendErr)
		}
		return sendErr
	}

	meta := map[string]any{
		"job_id": rc.Job.ID,
		"source": payload.Source,
	}
	if res.MessageID != "" {
		meta["message_id"] = res.MessageID
	}
	// Record the sent audit entry before CompleteTx so an in-flight cancel or
	// lease loss after SMTP acceptance never rolls back the delivery record.
	// Delivery is at-least-once if the process crashes between SMTP handoff and
	// job completion.
	if err := m.store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return m.insertAccountEmailAudit(txCtx, q, payload.WorkspaceID, auditInviteEmailSentAction, "invite", row.ID, meta)
	}); err != nil && m.logger != nil {
		m.logger.WarnContext(ctx, "failed to record invite email sent audit entry", "job_id", rc.Job.ID, "invite_id", row.ID, "error", err)
	}
	return m.completeNoOp(ctx, rc)
}

func (m *accountMailer) handleResetLinkEmailJob(ctx context.Context, rc jobs.RunContext, kind auth.ResetKind) error {
	if !m.SMTPConfigured() {
		return m.completeNoOp(ctx, rc)
	}
	var purpose, sentAction string
	switch kind {
	case auth.ResetPassword:
		purpose = accountEmailPurposePasswordReset
		sentAction = auditPasswordResetEmailSentAction
	case auth.ResetTOTP:
		purpose = accountEmailPurposeTOTPReset
		sentAction = auditTOTPResetEmailSentAction
	default:
		return jobs.Permanent(fmt.Errorf("unsupported reset kind %q", kind))
	}

	wrapped, payload, err := m.decryptPayload(ctx, rc.Job.Payload, purpose)
	if err != nil {
		return jobs.Permanent(err)
	}
	if payload.ResetLinkID == "" || payload.ResetLinkID != wrapped.RecordID || payload.RecipientEmail == "" || payload.LinkURL == "" {
		return jobs.Permanent(errors.New("invalid reset link email job payload"))
	}

	row, err := m.store.Queries().GetResetLinkByID(ctx, payload.ResetLinkID)
	if errors.Is(err, sql.ErrNoRows) {
		return m.completeNoOp(ctx, rc)
	}
	if err != nil {
		return fmt.Errorf("load reset link %s: %w", payload.ResetLinkID, err)
	}
	now := m.clock.Now().UTC()
	expiresAt, err := parseAccountEmailTimestamp(row.ExpiresAt)
	if err != nil {
		return jobs.Permanent(fmt.Errorf("parse reset link expiry: %w", err))
	}
	if row.ID != payload.ResetLinkID || row.Kind != string(kind) || !now.Before(expiresAt) {
		return m.completeNoOp(ctx, rc)
	}
	if (payload.Source == auth.ResetEmailSourceSelf && row.Source != string(auth.ResetSourceSelf)) ||
		(payload.Source == auth.ResetEmailSourceAdmin && row.Source != string(auth.ResetSourceAdmin)) {
		return m.completeNoOp(ctx, rc)
	}
	user, err := m.store.Queries().GetUserWithWorkspaceByID(ctx, row.UserID)
	if errors.Is(err, sql.ErrNoRows) {
		return m.completeNoOp(ctx, rc)
	}
	if err != nil {
		return fmt.Errorf("load reset link user %s: %w", row.UserID, err)
	}
	if user.Status != "active" {
		return m.completeNoOp(ctx, rc)
	}
	if row.Source == string(auth.ResetSourceSelf) {
		if !user.PasswordHash.Valid || user.PasswordHash.String == "" {
			return m.completeNoOp(ctx, rc)
		}
		if m.cfgFn != nil {
			if cfg := m.cfgFn(); cfg != nil && !cfg.BuiltInLoginEnabled() {
				return m.completeNoOp(ctx, rc)
			}
		}
	}

	var msg mailer.Message
	if kind == auth.ResetPassword {
		msg = mailer.ComposePasswordResetEmail(m.instanceName(), payload.RecipientEmail, payload.LinkURL, expiresAt, row.Source == string(auth.ResetSourceSelf))
	} else {
		msg = mailer.ComposeTOTPResetEmail(m.instanceName(), payload.RecipientEmail, payload.LinkURL, expiresAt)
	}
	res, sendErr := m.mailer.Send(ctx, msg)
	if sendErr != nil {
		if errors.Is(sendErr, mailer.ErrNotConfigured) {
			return m.completeNoOp(ctx, rc)
		}
		if isPermanentAccountEmailError(sendErr) {
			return jobs.Permanent(sendErr)
		}
		return sendErr
	}

	meta := map[string]any{
		"job_id":        rc.Job.ID,
		"reset_link_id": row.ID,
		"source":        payload.Source,
	}
	if res.MessageID != "" {
		meta["message_id"] = res.MessageID
	}
	// Record the sent audit entry before CompleteTx so an in-flight cancel or
	// lease loss after SMTP acceptance never rolls back the delivery record.
	// Delivery is at-least-once if the process crashes between SMTP handoff and
	// job completion.
	if err := m.store.WriteTx(ctx, func(txCtx context.Context, q *sqlcgen.Queries) error {
		return m.insertAccountEmailAudit(txCtx, q, user.WorkspaceID, sentAction, "user", user.ID, meta)
	}); err != nil && m.logger != nil {
		m.logger.WarnContext(ctx, "failed to record reset link email sent audit entry", "job_id", rc.Job.ID, "user_id", user.ID, "error", err)
	}
	return m.completeNoOp(ctx, rc)
}

func (m *accountMailer) onInviteEmailFailed(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error) error {
	if errors.Is(cause, jobs.ErrJobCancelled) {
		return q.ClearJobPayload(ctx, job.ID)
	}
	var targetID, workspaceID, source string
	if wrapped, payload, err := m.decryptPayload(ctx, job.Payload, accountEmailPurposeInvite); err == nil {
		targetID = payload.InviteID
		workspaceID = payload.WorkspaceID
		source = payload.Source
	} else if wrapped.RecordID != "" {
		targetID = wrapped.RecordID
	}
	meta := map[string]any{
		"job_id": job.ID,
		"error":  jobs.RedactErrorSummary(cause.Error()),
	}
	if source != "" {
		meta["source"] = source
	}
	if err := m.insertAccountEmailAudit(ctx, q, workspaceID, auditInviteEmailFailedAction, "invite", targetID, meta); err != nil {
		return err
	}
	return q.ClearJobPayload(ctx, job.ID)
}

func (m *accountMailer) onResetLinkEmailFailed(ctx context.Context, q *sqlcgen.Queries, job jobs.Job, cause error, kind auth.ResetKind) error {
	if errors.Is(cause, jobs.ErrJobCancelled) {
		return q.ClearJobPayload(ctx, job.ID)
	}
	var purpose, failedAction string
	switch kind {
	case auth.ResetPassword:
		purpose = accountEmailPurposePasswordReset
		failedAction = auditPasswordResetEmailFailedAction
	case auth.ResetTOTP:
		purpose = accountEmailPurposeTOTPReset
		failedAction = auditTOTPResetEmailFailedAction
	default:
		return nil
	}
	var resetLinkID, userID, workspaceID, source string
	if wrapped, payload, err := m.decryptPayload(ctx, job.Payload, purpose); err == nil {
		resetLinkID = payload.ResetLinkID
		userID = payload.UserID
		workspaceID = payload.WorkspaceID
		source = payload.Source
	} else if wrapped.RecordID != "" {
		resetLinkID = wrapped.RecordID
	}
	if userID == "" && resetLinkID != "" {
		if row, err := q.GetResetLinkByID(ctx, resetLinkID); err == nil {
			userID = row.UserID
			if u, uerr := q.GetUserWithWorkspaceByID(ctx, row.UserID); uerr == nil {
				workspaceID = u.WorkspaceID
			}
		}
	}
	meta := map[string]any{
		"job_id": job.ID,
		"error":  jobs.RedactErrorSummary(cause.Error()),
	}
	if resetLinkID != "" {
		meta["reset_link_id"] = resetLinkID
	}
	if source != "" {
		meta["source"] = source
	}
	targetType := "user"
	targetID := userID
	if targetID == "" {
		targetType = "instance"
	}
	if err := m.insertAccountEmailAudit(ctx, q, workspaceID, failedAction, targetType, targetID, meta); err != nil {
		return err
	}
	return q.ClearJobPayload(ctx, job.ID)
}

func (m *accountMailer) insertAccountEmailAudit(ctx context.Context, q *sqlcgen.Queries, workspaceID, action, targetType, targetID string, metadata map[string]any) error {
	auditID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaJSON := "{}"
	if len(metadata) > 0 {
		if b, merr := json.Marshal(metadata); merr == nil {
			metaJSON = string(b)
		}
	}
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           auditID,
		WorkspaceID:  sql.NullString{String: workspaceID, Valid: workspaceID != ""},
		ActorType:    accountEmailAuditActorType,
		ActorID:      accountEmailAuditActorID,
		Action:       action,
		TargetType:   sql.NullString{String: targetType, Valid: targetType != ""},
		TargetID:     sql.NullString{String: targetID, Valid: targetID != ""},
		MetadataJson: metaJSON,
		CreatedAt:    db.FormatTime(m.clock.Now().UTC()),
	})
}

func isPermanentAccountEmailError(err error) bool {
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

func parseAccountEmailTimestamp(raw string) (time.Time, error) {
	if t, err := time.Parse(db.TimestampFormat, raw); err == nil {
		return t.UTC(), nil
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC(), nil
}
