package auth

import (
	"context"
	"database/sql"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var (
	ErrAdminRequired  = errors.New("Admin access required")
	ErrStepUpRequired = errors.New("recent re-authentication required for this action")
)

// AuthorizeMutation rechecks authorization in the same write transaction as the
// mutation so a concurrent suspension, role change or session revocation wins
// when it commits first.
func (s *Service) AuthorizeMutation(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
	row, err := q.GetUserWithWorkspaceByID(ctx, p.UserID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (row.Status != "active" || row.WorkspaceID != p.WorkspaceID)) {
		return authctx.ErrUnauthenticated
	}
	if err != nil {
		return err
	}
	if admin && row.IsAdmin == 0 {
		return ErrAdminRequired
	}
	if p.AuthKind != authctx.AuthKindSession {
		if stepUp {
			return ErrStepUpRequired
		}
		return nil
	}
	now := s.clock.Now().UTC()
	session, err := q.GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
		ID: p.TokenID, UserID: p.UserID, WorkspaceID: p.WorkspaceID, Now: db.FormatTime(now),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return authctx.ErrUnauthenticated
	}
	if err != nil {
		return err
	}
	if stepUp {
		checked := *p
		at, _ := parseTimestamp(session.StepUpAt.String)
		checked.StepUpAt = &at
		if !IsStepUpValidAt(&checked, now) {
			return ErrStepUpRequired
		}
	}
	return nil
}

// SessionStillActive rechecks a session after an SSE subscriber registers,
// covering revocation between HTTP authentication and stream registration.
func (s *Service) SessionStillActive(ctx context.Context, p *authctx.Principal) bool {
	if p.AuthKind != authctx.AuthKindSession {
		return true
	}
	_, err := s.store.Queries().GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
		ID: p.TokenID, UserID: p.UserID, WorkspaceID: p.WorkspaceID, Now: db.FormatTime(s.clock.Now()),
	})
	return err == nil
}

// requireCurrentCredentials prevents login work that started before a reset or
// suspension from creating a new session or challenge after revocation.
func requireCurrentCredentials(ctx context.Context, q *sqlcgen.Queries, userID string, generation int64) error {
	row, err := q.GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrInvalidCredentials
	}
	if err != nil {
		return err
	}
	if row.Status != "active" {
		return ErrUserSuspended
	}
	if row.AuthGeneration != generation {
		return ErrInvalidCredentials
	}
	return nil
}
