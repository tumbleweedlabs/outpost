package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// StepUpWindow is the duration a fresh authentication satisfies step-up checks.
const StepUpWindow = 15 * time.Minute

// StepUpInput holds inputs for refreshing a session's 15-minute step-up window.
type StepUpInput struct {
	UserID       string
	WorkspaceID  string
	SessionID    string
	Password     string
	TOTPCode     string
	RecoveryCode string
	ClientIP     string
}

// StepUpResult reports the refreshed step-up timestamps.
type StepUpResult struct {
	StepUpAt        time.Time
	StepUpExpiresAt time.Time
}

// IsStepUpValidAt reports whether principal's step-up authentication is valid at now.
func IsStepUpValidAt(principal *authctx.Principal, now time.Time) bool {
	if principal == nil || principal.StepUpAt == nil {
		return false
	}
	elapsed := now.UTC().Sub(principal.StepUpAt.UTC())
	return elapsed >= 0 && elapsed < StepUpWindow
}

// IsStepUpValid reports whether principal authenticated recently enough (within StepUpWindow).
func (s *Service) IsStepUpValid(principal *authctx.Principal) bool {
	return IsStepUpValidAt(principal, s.clock.Now())
}

// StepUpExpiresAt returns the expiration timestamp of principal's step-up window, or nil if expired/absent.
func (s *Service) StepUpExpiresAt(principal *authctx.Principal) *time.Time {
	if !s.IsStepUpValid(principal) {
		return nil
	}
	exp := principal.StepUpAt.UTC().Add(StepUpWindow)
	return &exp
}

// StepUp re-authenticates the User on their current session and refreshes the
// 15-minute step-up re-authentication window.
func (s *Service) StepUp(ctx context.Context, in StepUpInput) (*StepUpResult, error) {
	if !s.cfgFn().BuiltInLoginEnabled() {
		return nil, ErrLoginModeDisabled
	}
	if in.Password == "" {
		return nil, fmt.Errorf("%w: password is required", ErrValidation)
	}
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, in.UserID)
	if err != nil {
		return nil, ErrInvalidCredentials
	}
	userRec := userRecordFromByIDRow(uRow)
	if userRec.Status != "active" {
		return nil, ErrUserSuspended
	}
	if allowed, retryAfter := s.limiter.Check(in.ClientIP, userRec.ID); !allowed {
		s.recordRateLimitedAudit(ctx, &userRec, userRec.Email, in.ClientIP, retryAfter)
		return nil, &RateLimitedError{RetryAfter: retryAfter}
	}
	if !uRow.PasswordHash.Valid || uRow.PasswordHash.String == "" {
		return nil, ErrInvalidCredentials
	}
	ok, err := VerifyPassword(in.Password, uRow.PasswordHash.String)
	if err != nil || !ok {
		s.limiter.RecordFailure(in.ClientIP, userRec.ID)
		s.recordAuditBestEffort(ctx, auditEntry{
			WorkspaceID: userRec.WorkspaceID,
			ActorType:   "user",
			ActorID:     userRec.ID,
			Action:      "auth.step_up_failed",
			TargetType:  "session",
			TargetID:    in.SessionID,
			ClientIP:    in.ClientIP,
			Metadata:    map[string]any{"reason": "invalid_credentials"},
		})
		return nil, ErrInvalidCredentials
	}

	var mfa preparedMFA
	if userRec.TOTPEnabled {
		mfa, err = s.prepareMFAVerification(ctx, userRec, in.TOTPCode, in.RecoveryCode)
		if err != nil {
			s.limiter.RecordFailure(in.ClientIP, userRec.ID)
			s.recordAuditBestEffort(ctx, auditEntry{
				WorkspaceID: userRec.WorkspaceID,
				ActorType:   "user",
				ActorID:     userRec.ID,
				Action:      "auth.step_up_failed",
				TargetType:  "session",
				TargetID:    in.SessionID,
				ClientIP:    in.ClientIP,
				Metadata:    map[string]any{"reason": "invalid_mfa_code"},
			})
			return nil, err
		}
	}

	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.requireBuiltInLogin(ctx, q); err != nil {
			return err
		}
		if err := requireCurrentCredentials(ctx, q, userRec.ID, userRec.AuthGeneration); err != nil {
			return err
		}
		_, err := q.GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
			ID: in.SessionID, UserID: in.UserID, WorkspaceID: in.WorkspaceID, Now: db.FormatTime(s.clock.Now()),
		})
		if errors.Is(err, sql.ErrNoRows) {
			return authctx.ErrUnauthenticated
		}
		if err != nil {
			return err
		}
		if userRec.TOTPEnabled {
			if err := consumeMFAInTx(ctx, q, userRec, mfa, nowStr, in.ClientIP); err != nil {
				return err
			}
		}

		if err := q.UpdateSessionStepUp(ctx, sqlcgen.UpdateSessionStepUpParams{
			StepUpAt: sql.NullString{String: nowStr, Valid: true},
			ID:       in.SessionID,
		}); err != nil {
			return err
		}

		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: in.WorkspaceID,
			ActorType:   "user",
			ActorID:     in.UserID,
			Action:      "auth.step_up",
			TargetType:  "session",
			TargetID:    in.SessionID,
			ClientIP:    in.ClientIP,
		})
	})
	if err != nil {
		if errors.Is(err, ErrInvalidMFACode) {
			s.limiter.RecordFailure(in.ClientIP, userRec.ID)
			s.recordAuditBestEffort(ctx, auditEntry{
				WorkspaceID: userRec.WorkspaceID,
				ActorType:   "user",
				ActorID:     userRec.ID,
				Action:      "auth.step_up_failed",
				TargetType:  "session",
				TargetID:    in.SessionID,
				ClientIP:    in.ClientIP,
				Metadata:    map[string]any{"reason": "replayed_or_used_code"},
			})
		}
		return nil, err
	}

	s.limiter.ResetUser(in.ClientIP, userRec.ID, userRec.Email, userRec.Username)
	return &StepUpResult{
		StepUpAt:        now,
		StepUpExpiresAt: now.Add(StepUpWindow),
	}, nil
}
