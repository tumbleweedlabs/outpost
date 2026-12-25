package auth

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var (
	ErrAdminRequired  = errors.New("Admin access required")
	ErrStepUpRequired = errors.New("recent re-authentication required for this action")
)

// AuthorizeMutation rechecks authorization in the same write transaction as the
// mutation so a concurrent suspension, role change, MCP permission change, or
// credential revocation wins when it commits first.
func (s *Service) AuthorizeMutation(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	row, err := q.GetUserWithWorkspaceByID(ctx, p.UserID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (row.Status != "active" || row.WorkspaceID != p.WorkspaceID)) {
		return authctx.ErrUnauthenticated
	}
	if err != nil {
		return err
	}
	if p.AuthKind == authctx.AuthKindMCP {
		if admin {
			return ErrAdminRequired
		}
		if stepUp {
			return ErrStepUpRequired
		}
		return s.checkMCPPrincipal(ctx, q, p)
	}
	if admin && (row.IsAdmin == 0 || !p.HasScope(ScopeAdmin)) {
		return ErrAdminRequired
	}
	if p.AuthKind != authctx.AuthKindSession {
		if stepUp {
			return ErrStepUpRequired
		}
		return s.checkOAuthPrincipal(ctx, q, p)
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
	if _, active := s.usableSessionExpiry(session, now); !active {
		return authctx.ErrUnauthenticated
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
	if p == nil || p.AuthKind == authctx.AuthKindMCP {
		return false
	}
	if p.AuthKind != authctx.AuthKindSession {
		return s.checkOAuthPrincipal(ctx, s.store.Queries(), p) == nil
	}
	_, active := s.SessionExpiresAt(ctx, p)
	return active
}

// SessionExpiresAt returns the current live effective expiration timestamp for
// a browser session (accounting for interactive sliding, Admin Shared Device
// timeout tightening, and pending close-grace deadlines) so long-lived SSE
// streams re-arm their expiry timer instead of closing active sessions early.
func (s *Service) SessionExpiresAt(ctx context.Context, p *authctx.Principal) (time.Time, bool) {
	if p == nil || p.AuthKind != authctx.AuthKindSession {
		return time.Time{}, false
	}
	now := s.clock.Now().UTC()
	session, err := s.store.Queries().GetUnrevokedSessionForLiveness(ctx, sqlcgen.GetUnrevokedSessionForLivenessParams{
		ID: p.TokenID, UserID: p.UserID, WorkspaceID: p.WorkspaceID, Now: db.FormatTime(now),
	})
	if err != nil {
		return time.Time{}, false
	}
	return s.usableSessionExpiryForLiveStream(ctx, p, session, now)
}

// AdminSessionStillActive rechecks both session validity and current active
// Admin role for Admin-only SSE streams.
func (s *Service) AdminSessionStillActive(ctx context.Context, p *authctx.Principal) bool {
	if p == nil || !p.IsAdmin || !p.HasScope(ScopeAdmin) {
		return false
	}
	row, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, p.UserID)
	if err != nil || row.Status != "active" || row.WorkspaceID != p.WorkspaceID || row.IsAdmin == 0 {
		return false
	}
	return s.SessionStillActive(ctx, p)
}

// AdminSessionExpiresAt returns the current live expiration timestamp for an
// active Admin browser session, verifying active Admin role and session liveness.
func (s *Service) AdminSessionExpiresAt(ctx context.Context, p *authctx.Principal) (time.Time, bool) {
	if p == nil || p.AuthKind != authctx.AuthKindSession || !p.IsAdmin || !p.HasScope(ScopeAdmin) {
		return time.Time{}, false
	}
	row, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, p.UserID)
	if err != nil || row.Status != "active" || row.WorkspaceID != p.WorkspaceID || row.IsAdmin == 0 {
		return time.Time{}, false
	}
	return s.SessionExpiresAt(ctx, p)
}

func (s *Service) usableSessionExpiryForLiveStream(ctx context.Context, p *authctx.Principal, session sqlcgen.GetUnrevokedSessionForLivenessRow, now time.Time) (time.Time, bool) {
	timeEffective, active := s.sessionTimeExpiry(session.SharedDevice, session.LastSeenAt, session.IdleExpiresAt, session.AbsoluteExpiresAt, now)
	if !active {
		return time.Time{}, false
	}
	effective := timeEffective
	if session.ClosingDeadlineAt.Valid && session.ClosingDeadlineAt.String != "" {
		cd, cerr := parseTimestamp(session.ClosingDeadlineAt.String)
		if cerr != nil {
			return time.Time{}, false
		}
		if !now.Before(cd) {
			if s.hasLiveSessionStream != nil && s.hasLiveSessionStream(p.TokenID) {
				_, _ = s.store.WriteQueries().CancelSessionClosingForce(ctx, p.TokenID)
				return timeEffective, true
			}
			if s.hasPendingExternalAuthFlow(ctx, p.TokenID, p.WorkspaceID, now) {
				return timeEffective, true
			}
			return time.Time{}, false
		}
		if cd.Before(effective) {
			effective = cd
		}
	}
	return effective, true
}

func (s *Service) usableSessionExpiry(session sqlcgen.GetUsableSessionRow, now time.Time) (time.Time, bool) {
	effective, active := s.sessionTimeExpiry(session.SharedDevice, session.LastSeenAt, session.IdleExpiresAt, session.AbsoluteExpiresAt, now)
	if !active {
		return time.Time{}, false
	}
	if session.ClosingDeadlineAt.Valid && session.ClosingDeadlineAt.String != "" {
		cd, cerr := parseTimestamp(session.ClosingDeadlineAt.String)
		if cerr != nil {
			return time.Time{}, false
		}
		if cd.Before(effective) {
			effective = cd
		}
	}
	if !now.Before(effective) {
		return time.Time{}, false
	}
	return effective, true
}

func (s *Service) sessionTimeExpiry(sharedDevice int64, lastSeenRaw, idleRaw, absRaw string, now time.Time) (time.Time, bool) {
	idleExp, err := parseTimestamp(idleRaw)
	if err != nil {
		return time.Time{}, false
	}
	absExp, err := parseTimestamp(absRaw)
	if err != nil {
		return time.Time{}, false
	}
	effective := idleExp
	if sharedDevice != 0 {
		if lastSeen, lerr := parseTimestamp(lastSeenRaw); lerr == nil {
			if policyCap := lastSeen.Add(s.SharedDeviceIdleDuration()); policyCap.Before(effective) {
				effective = policyCap
			}
		}
	}
	if absExp.Before(effective) {
		effective = absExp
	}
	if !now.Before(effective) {
		return time.Time{}, false
	}
	return effective, true
}

func (s *Service) checkOAuthPrincipal(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
	row, err := q.GetOAuthCredential(ctx, sqlcgen.GetOAuthCredentialParams{TokenHash: p.TokenID, Kind: "access"})
	if err == nil && row.Purpose == "api" && strings.TrimSpace(row.Resource) == "" && !hasOAuthScope(row.Scopes, ScopeMCP) &&
		row.UserID == p.UserID && row.WorkspaceID == p.WorkspaceID &&
		row.FamilyID == p.OAuthFamilyID &&
		(p.OAuthClientID == "" || row.ClientID == p.OAuthClientID) &&
		row.ExpiresAt > db.FormatTime(s.clock.Now()) {
		if _, serr := NormalizeOAuthScopesForClient(row.ClientID, "api", row.Scopes); serr == nil {
			return nil
		}
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return authctx.ErrUnauthenticated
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
