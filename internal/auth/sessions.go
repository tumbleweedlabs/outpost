package auth

import (
	"context"
	"database/sql"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// SessionCookieName is the HTTP cookie name for web sessions on plain HTTP
	// Instances (and the one-release legacy fallback name on HTTPS Instances).
	// TODO(v1.2): remove the HTTPS legacy outpost_session fallback and reissue
	// after one release cycle (#793, #799).
	SessionCookieName = "outpost_session"
	// HostSessionCookieName is the __Host-prefixed cookie name for web sessions
	// on HTTPS Instances.
	HostSessionCookieName = "__Host-outpost_session"

	// SharedDeviceSessionMaxDuration is the fixed 8-hour absolute cap for
	// Shared Device Sessions (ADR-0002, ADR-0040).
	SharedDeviceSessionMaxDuration = 8 * time.Hour

	// SharedDeviceCloseGraceDuration is the 15-second grace window between a
	// last-tab pagehide close beacon and session revocation.
	SharedDeviceCloseGraceDuration = 15 * time.Second

	// HeaderActivity allows clients to explicitly tag interactive reads
	// ("interactive") or automated background fetches ("background").
	HeaderActivity = "X-Outpost-Activity"

	// HeaderTabID carries a per-tab opaque identifier so in-flight keepalive
	// requests sent by a closing tab during pagehide cannot cancel that same
	// tab's Shared Device close beacon.
	HeaderTabID = "X-Outpost-Tab-ID"

	ActivityBackground  = "background"
	ActivityInteractive = "interactive"

	sessionTokenBytes = 32
	maxTabIDBytes     = 128
)

// SessionCookieNameForHTTPS returns the canonical session cookie name for the
// given HTTPS configuration.
func SessionCookieNameForHTTPS(isHTTPS bool) string {
	if isHTTPS {
		return HostSessionCookieName
	}
	return SessionCookieName
}

// ResolveSessionCookieToken extracts the active browser session token from r.
// On HTTPS Instances it checks __Host-outpost_session first and falls back to
// legacy outpost_session only when __Host-outpost_session is absent or empty
// and exactly one non-empty outpost_session cookie is present (rejecting
// ambiguous duplicate legacy cookies so a sibling-subdomain cookie cannot win
// cookie ordering and be promoted into __Host-outpost_session).
func ResolveSessionCookieToken(r *http.Request, isHTTPS bool) (token string, isLegacy bool, ok bool) {
	if r == nil {
		return "", false, false
	}
	if isHTTPS {
		if cookie, err := r.Cookie(HostSessionCookieName); err == nil && strings.TrimSpace(cookie.Value) != "" {
			return cookie.Value, false, true
		}
		legacyCookies := r.CookiesNamed(SessionCookieName)
		if len(legacyCookies) != 1 || strings.TrimSpace(legacyCookies[0].Value) == "" {
			return "", false, false
		}
		return legacyCookies[0].Value, true, true
	}
	if cookie, err := r.Cookie(SessionCookieName); err == nil && strings.TrimSpace(cookie.Value) != "" {
		return cookie.Value, false, true
	}
	return "", false, false
}

// UseSecureCookies reports whether cookies emitted or resolved for r must use
// the Secure attribute (and __Host- prefix for session cookies).
//
// Verified HTTPS requests (direct TLS or trusted proxy X-Forwarded-Proto: https)
// and Instances configured with an https:// OUTPOST_PUBLIC_URL always use Secure
// cookies. Under OUTPOST_HTTPS_ENFORCEMENT=enforce, unprefixed non-Secure
// cookies are permitted solely on the permanent same-machine plain-http://
// loopback exception; under warn, existing plain-HTTP cookie behavior is
// preserved for the notice release.
func UseSecureCookies(r *http.Request, cfg *config.Config) bool {
	if cfg == nil {
		return httpx.IsSecureRequest(r, nil)
	}
	trusted := cfg.TrustedProxyPrefixes()
	if httpx.IsSecureRequest(r, trusted) || cfg.IsHTTPS() {
		return true
	}
	if cfg.HTTPSEnforced() {
		return !httpx.IsSameMachineLoopback(r, cfg.ParsedPublicURL(), trusted)
	}
	return false
}

// UseSecureCookiesContext is the context-based equivalent of UseSecureCookies
// for Huma handlers whose ctx was populated by httpx.TrustedProxyMiddleware.
func UseSecureCookiesContext(ctx context.Context, cfg *config.Config) bool {
	if cfg == nil {
		return httpx.IsSecureContext(ctx)
	}
	if httpx.IsSecureContext(ctx) || cfg.IsHTTPS() {
		return true
	}
	if cfg.HTTPSEnforced() {
		return !httpx.IsSameMachineLoopbackContext(ctx, cfg.ParsedPublicURL())
	}
	return false
}

func (s *Service) sessionCookieToken(r *http.Request) (string, bool) {
	var cfg *config.Config
	if s.cfgFn != nil {
		cfg = s.cfgFn()
	}
	token, _, ok := ResolveSessionCookieToken(r, UseSecureCookies(r, cfg))
	return token, ok
}

// Session represents a revocable server-side web session.
type Session struct {
	ID                string     `json:"id"`
	UserAgent         string     `json:"user_agent"`
	ClientIP          string     `json:"client_ip"`
	CreatedAt         time.Time  `json:"created_at"`
	LastSeenAt        time.Time  `json:"last_seen_at"`
	IdleExpiresAt     time.Time  `json:"idle_expires_at"`
	AbsoluteExpiresAt time.Time  `json:"absolute_expires_at"`
	StepUpAt          *time.Time `json:"step_up_at,omitempty"`
	SharedDevice      bool       `json:"shared_device"`
	Current           bool       `json:"current"`
}

type preparedSession struct {
	id           string
	rawToken     string
	nowStr       string
	idleExp      time.Time
	absExp       time.Time
	clientIP     string
	ua           string
	stepUpAt     sql.NullString
	sharedDevice bool
}

// AuthenticateSession accepts only the browser session cookie.
// On HTTPS Instances it checks __Host-outpost_session first and falls back to
// legacy outpost_session only when __Host-outpost_session is absent or empty.
func (s *Service) AuthenticateSession(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	rawToken, ok := s.sessionCookieToken(r)
	if !ok {
		return nil, authctx.ErrUnauthenticated
	}

	tokenHash := hashOpaqueToken("session", rawToken)
	row, err := s.store.Queries().GetActiveSessionWithUserByTokenHash(ctx, tokenHash)
	if err != nil || row.UserStatus != "active" {
		return nil, authctx.ErrUnauthenticated
	}

	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	sharedDevice := row.SharedDevice != 0

	var closingDeadline *time.Time
	if row.ClosingDeadlineAt.Valid && row.ClosingDeadlineAt.String != "" {
		cd, perr := parseTimestamp(row.ClosingDeadlineAt.String)
		if perr != nil {
			return nil, authctx.ErrUnauthenticated
		}
		if !now.Before(cd) {
			if (s.hasLiveSessionStream != nil && s.hasLiveSessionStream(row.ID)) ||
				s.hasPendingExternalAuthFlow(ctx, row.ID, row.WorkspaceID, now) {
				_, _ = s.store.WriteQueries().CancelSessionClosingForce(ctx, row.ID)
			} else {
				s.revokeExpiredSession(ctx, row.ID, row.UserID, row.WorkspaceID, now, "shared_device_closed")
				return nil, authctx.ErrUnauthenticated
			}
		} else {
			closingDeadline = &cd
		}
	}

	idleExp, err := parseTimestamp(row.IdleExpiresAt)
	if err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	absExp, err := parseTimestamp(row.AbsoluteExpiresAt)
	if err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	lastSeen, lastSeenErr := parseTimestamp(row.LastSeenAt)

	effectiveIdleExp := idleExp
	if sharedDevice && lastSeenErr == nil {
		if policyCap := lastSeen.Add(s.SharedDeviceIdleDuration()); policyCap.Before(effectiveIdleExp) {
			effectiveIdleExp = policyCap
		}
	}
	if absExp.Before(effectiveIdleExp) {
		effectiveIdleExp = absExp
	}
	if !now.Before(effectiveIdleExp) || !now.Before(absExp) {
		if sharedDevice {
			s.revokeExpiredSession(ctx, row.ID, row.UserID, row.WorkspaceID, now, "shared_device_expired")
		}
		return nil, authctx.ErrUnauthenticated
	}

	// Slide idle expiration forward on activity (capped at absolute expiration).
	// Shared Device Sessions slide strictly on interactive requests — never on
	// SSE streams, sync/polling endpoints, untagged GETs, service worker push
	// fetches, or background-tagged requests — while any live non-closing tab's
	// request within the 15-second close-grace window cancels a pending close
	// beacon (excluding service worker push fetches and requests from the same
	// closing tab ID).
	isClosingOrLogout := isSessionCloseBeaconRequest(r) || isLogoutRequest(r)
	canCancelClose := canCancelSessionClosing(r, row.ClosingTabID)
	sameClosingTab := closingDeadline != nil && row.ClosingTabID != "" && requestTabID(r) == row.ClosingTabID
	shouldSlide := !isClosingOrLogout && !sameClosingTab && (!sharedDevice || IsInteractiveSharedDeviceRequest(r))

	if shouldSlide {
		var idleDur time.Duration
		if sharedDevice {
			idleDur = s.SharedDeviceIdleDuration()
		} else {
			idleDur, _ = s.sessionDurations()
		}
		newIdleExp := now.Add(idleDur)
		if newIdleExp.After(absExp) {
			newIdleExp = absExp
		}
		if now.After(lastSeen) || newIdleExp.After(idleExp) || (closingDeadline != nil && canCancelClose) {
			n, terr := s.store.WriteQueries().TouchSession(ctx, sqlcgen.TouchSessionParams{
				LastSeenAt:    nowStr,
				IdleExpiresAt: db.FormatTime(newIdleExp),
				ID:            row.ID,
				Now:           nowStr,
			})
			if terr == nil {
				if n == 0 {
					return nil, authctx.ErrUnauthenticated
				}
				effectiveIdleExp = newIdleExp
				closingDeadline = nil
			}
		}
	} else if closingDeadline != nil && canCancelClose {
		if _, cerr := s.store.WriteQueries().CancelSessionClosing(ctx, sqlcgen.CancelSessionClosingParams{
			ID:  row.ID,
			Now: nowStr,
		}); cerr == nil {
			closingDeadline = nil
		}
	}

	effectiveExp := effectiveIdleExp
	if absExp.Before(effectiveExp) {
		effectiveExp = absExp
	}
	if closingDeadline != nil && closingDeadline.Before(effectiveExp) {
		effectiveExp = *closingDeadline
	}

	var stepUpAt *time.Time
	if row.StepUpAt.Valid && row.StepUpAt.String != "" {
		if t, perr := parseTimestamp(row.StepUpAt.String); perr == nil {
			stepUpAt = &t
		}
	}

	return &authctx.Principal{
		UserID:                 row.UserID,
		WorkspaceID:            row.WorkspaceID,
		IsAdmin:                row.IsAdmin != 0,
		AuthKind:               authctx.AuthKindSession,
		TokenID:                row.ID,
		DeviceName:             authctx.FormatBrowserDeviceLabel(row.UserAgent),
		ExpiresAt:              &effectiveExp,
		SessionIdleExpiresAt:   &effectiveIdleExp,
		SessionCookieExpiresAt: &absExp,
		SharedDevice:           sharedDevice,
		StepUpAt:               stepUpAt,
	}, nil
}

// ScheduleSharedSessionClosing records a 15-second grace deadline after which a
// Shared Device Session is treated as revoked unless a reload or sibling tab
// speaks before the deadline elapses. Personal sessions are left untouched.
func (s *Service) ScheduleSharedSessionClosing(ctx context.Context, p *authctx.Principal, tabID string) error {
	if p == nil || p.AuthKind != authctx.AuthKindSession || p.TokenID == "" {
		return authctx.ErrUnauthenticated
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	deadlineStr := db.FormatTime(now.Add(SharedDeviceCloseGraceDuration))
	cleanTabID := sanitizeTabID(tabID)
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		_, err := q.ScheduleSessionClosing(ctx, sqlcgen.ScheduleSessionClosingParams{
			ClosingDeadlineAt: nullStr(deadlineStr),
			ClosingTabID:      cleanTabID,
			ID:                p.TokenID,
			UserID:            p.UserID,
			Now:               nowStr,
		})
		return err
	})
}

// SweepExpiredSharedDeviceSessions revokes and tears down (push subscriptions,
// session-bound OAuth families, pending approvals, pairing codes, live SSE
// streams, and close-grace audit entries) any Shared Device Sessions whose
// close-grace, idle, policy, or 8-hour absolute deadline has elapsed.
func (s *Service) SweepExpiredSharedDeviceSessions(ctx context.Context) (int64, error) {
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	sharedCutoff := db.FormatTime(now.Add(-s.SharedDeviceIdleDuration()))

	closingRows, err := s.store.Queries().ListExpiredClosingSessions(ctx, nowStr)
	if err != nil {
		return 0, err
	}
	seen := make(map[string]struct{}, len(closingRows))
	var revoked int64
	for _, r := range closingRows {
		seen[r.ID] = struct{}{}
		if s.reapExpiredSessionRow(ctx, sqlcgen.ListExpiredUnrevokedSessionsRow(r), now) {
			revoked++
		}
	}

	expiredRows, err := s.store.Queries().ListExpiredSharedDeviceSessions(ctx, sqlcgen.ListExpiredSharedDeviceSessionsParams{
		Now:                nowStr,
		SharedDeviceCutoff: sharedCutoff,
	})
	if err != nil {
		return revoked, err
	}
	for _, r := range expiredRows {
		if _, ok := seen[r.ID]; ok {
			continue
		}
		if s.reapExpiredSessionRow(ctx, sqlcgen.ListExpiredUnrevokedSessionsRow(r), now) {
			revoked++
		}
	}
	return revoked, nil
}

func (s *Service) reapExpiredSessionRow(ctx context.Context, row sqlcgen.ListExpiredUnrevokedSessionsRow, now time.Time) bool {
	idleExp, idleErr := parseTimestamp(row.IdleExpiresAt)
	absExp, absErr := parseTimestamp(row.AbsoluteExpiresAt)
	lastSeen, lastErr := parseTimestamp(row.LastSeenAt)

	expiredByTime := idleErr != nil || absErr != nil || !now.Before(idleExp) || !now.Before(absExp)
	if !expiredByTime && row.SharedDevice != 0 && lastErr == nil {
		if !now.Before(lastSeen.Add(s.SharedDeviceIdleDuration())) {
			expiredByTime = true
		}
	}
	closedByGrace := false
	if row.ClosingDeadlineAt.Valid && row.ClosingDeadlineAt.String != "" {
		if cd, err := parseTimestamp(row.ClosingDeadlineAt.String); err == nil && !now.Before(cd) {
			closedByGrace = true
		}
	}
	if closedByGrace && !expiredByTime {
		if s.hasLiveSessionStream != nil && s.hasLiveSessionStream(row.ID) {
			_, _ = s.store.WriteQueries().CancelSessionClosingForce(ctx, row.ID)
			return false
		}
		if s.hasPendingExternalAuthFlow(ctx, row.ID, row.WorkspaceID, now) {
			return false
		}
	}
	reason := "session_expired"
	if closedByGrace && !expiredByTime {
		reason = "shared_device_closed"
	} else if row.SharedDevice != 0 {
		reason = "shared_device_expired"
	}
	return s.revokeExpiredSession(ctx, row.ID, row.UserID, row.WorkspaceID, now, reason)
}

func (s *Service) hasPendingExternalAuthFlow(ctx context.Context, sessionID, workspaceID string, now time.Time) bool {
	has, err := s.store.Queries().HasPendingExternalAuthFlow(ctx, sqlcgen.HasPendingExternalAuthFlowParams{
		SessionID:   nullStr(sessionID),
		WorkspaceID: workspaceID,
		Now:         db.FormatTime(now),
	})
	return err == nil && has != 0
}

func (s *Service) revokeExpiredSession(ctx context.Context, sessionID, userID, workspaceID string, now time.Time, reason string) bool {
	nowStr := db.FormatTime(now)
	sharedCutoff := db.FormatTime(now.Add(-s.SharedDeviceIdleDuration()))
	var (
		revoked     bool
		families    []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		revoked = false
		pushChanges = pushChanges[:0]
		var (
			n    int64
			rerr error
		)
		if reason == "shared_device_closed" {
			n, rerr = q.RevokeExpiredClosingSession(ctx, sqlcgen.RevokeExpiredClosingSessionParams{
				Now: nowStr,
				ID:  sessionID,
			})
		} else {
			n, rerr = q.RevokeExpiredSession(ctx, sqlcgen.RevokeExpiredSessionParams{
				Now:                nowStr,
				ID:                 sessionID,
				SharedDeviceCutoff: sharedCutoff,
			})
		}
		if rerr != nil || n == 0 {
			return rerr
		}
		revoked = true
		var err error
		families, err = teardownSessionOAuthFamiliesTx(ctx, q, userID, sessionID, oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Reason:      OAuthTeardownReasonSessionRevoked,
			NowStr:      nowStr,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		if err != nil {
			return err
		}
		if err := deletePendingOAuthForSessionTx(ctx, tx, sessionID); err != nil {
			return err
		}
		if err := q.DeleteSessionMobilePairingCodes(ctx, sessionID); err != nil {
			return err
		}
		if err := deletePushSubscriptionsForSessionTx(ctx, q, s.clock, userID, sessionID, &pushChanges); err != nil {
			return err
		}
		if reason == "shared_device_closed" {
			return insertAuditLog(ctx, q, nowStr, auditEntry{
				WorkspaceID: workspaceID,
				ActorType:   "user",
				ActorID:     userID,
				Action:      "auth.session_revoked",
				TargetType:  "session",
				TargetID:    sessionID,
				Metadata:    map[string]any{"reason": reason},
			})
		}
		return nil
	})
	if err != nil || !revoked {
		return false
	}
	if reason == "shared_device_expired" || reason == "session_expired" {
		s.expireCredential(sessionID, reason)
	} else {
		s.disconnectCredential(sessionID, OAuthTeardownReasonSessionRevoked)
	}
	s.finishOAuthFamilyTeardown(families)
	s.notifyWorkspaceChanges(pushChanges)
	return true
}

// Logout revokes the current session, disconnects any live SSE streams bound to
// that session, clears session-bound OAuth families, pending approvals, and
// unexchanged authorization codes (leaving session-decoupled MCP OAuth families
// intact), and writes an audit_logs entry.
func (s *Service) Logout(ctx context.Context, userID, workspaceID, sessionID, clientIP string) error {
	nowStr := db.FormatTime(s.clock.Now())
	var (
		families    []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if _, rerr := q.RevokeSessionByIDForUser(ctx, sqlcgen.RevokeSessionByIDForUserParams{
			RevokedAt: sql.NullString{String: nowStr, Valid: true},
			ID:        sessionID,
			UserID:    userID,
		}); rerr != nil {
			return rerr
		}
		var err error
		families, err = teardownSessionOAuthFamiliesTx(ctx, q, userID, sessionID, oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Reason:      OAuthTeardownReasonSessionRevoked,
			ClientIP:    clientIP,
			NowStr:      nowStr,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		if err != nil {
			return err
		}
		if err := deletePendingOAuthForSessionTx(ctx, tx, sessionID); err != nil {
			return err
		}
		if err := q.DeleteSessionMobilePairingCodes(ctx, sessionID); err != nil {
			return err
		}
		if err := deletePushSubscriptionsForSessionTx(ctx, q, s.clock, userID, sessionID, &pushChanges); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Action:      "auth.logout",
			TargetType:  "session",
			TargetID:    sessionID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return err
	}
	s.disconnectCredential(sessionID, OAuthTeardownReasonLogout)
	s.finishOAuthFamilyTeardown(families)
	s.notifyWorkspaceChanges(pushChanges)
	return nil
}

// ListSessions returns keyset-paginated active sessions belonging to userID.
func (s *Service) ListSessions(ctx context.Context, userID, currentSessionID, rawCursor string, limit int) (pagination.Page[Session], error) {
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[Session]{}, err
	}
	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)
	sharedCutoff := db.FormatTime(now.Add(-s.SharedDeviceIdleDuration()))

	var rows []sqlcgen.Session
	if strings.TrimSpace(rawCursor) == "" {
		rows, err = s.store.Queries().ListActiveSessionsFirstPage(ctx, sqlcgen.ListActiveSessionsFirstPageParams{
			UserID:             userID,
			Now:                nowStr,
			SharedDeviceCutoff: sharedCutoff,
			PageLimit:          int64(normLimit + 1),
		})
	} else {
		cur, cerr := pagination.DecodeCursor(rawCursor)
		if cerr != nil {
			return pagination.Page[Session]{}, cerr
		}
		rows, err = s.store.Queries().ListActiveSessionsAfterCursor(ctx, sqlcgen.ListActiveSessionsAfterCursorParams{
			UserID:             userID,
			Now:                nowStr,
			SharedDeviceCutoff: sharedCutoff,
			CursorCreatedAt:    cur.Timestamp,
			CursorID:           cur.ID,
			PageLimit:          int64(normLimit + 1),
		})
	}
	if err != nil {
		return pagination.Page[Session]{}, err
	}

	sharedIdleDur := s.SharedDeviceIdleDuration()
	items := make([]Session, 0, len(rows))
	rawByID := make(map[string]string, len(rows))
	for _, r := range rows {
		items = append(items, sessionFromRow(r, currentSessionID, sharedIdleDur))
		rawByID[r.ID] = r.CreatedAt
	}

	return pagination.BuildPage(items, normLimit, func(sess Session) pagination.Cursor {
		return pagination.Cursor{
			Timestamp: rawByID[sess.ID],
			ID:        sess.ID,
		}
	})
}

// RevokeSession revokes sessionID if and only if it belongs to userID.
// Unknown or cross-User session IDs return ErrNotFound.
func (s *Service) RevokeSession(ctx context.Context, userID, workspaceID, sessionID, clientIP string) error {
	return s.revokeSession(ctx, nil, userID, workspaceID, sessionID, clientIP)
}

func (s *Service) revokeSession(ctx context.Context, p *authctx.Principal, userID, workspaceID, sessionID, clientIP string) error {
	if !id.IsValid(id.PrefixSession, sessionID) {
		return ErrNotFound
	}
	nowStr := db.FormatTime(s.clock.Now())
	var (
		families    []RevokedOAuthFamily
		pushChanges []wsync.Change
	)
	err := s.store.WriteTxSQL(ctx, func(ctx context.Context, tx *sql.Tx, q *sqlcgen.Queries) error {
		pushChanges = pushChanges[:0]
		if p != nil {
			if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
				return err
			}
		}
		n, rerr := q.RevokeSessionByIDForUser(ctx, sqlcgen.RevokeSessionByIDForUserParams{
			RevokedAt: sql.NullString{String: nowStr, Valid: true},
			ID:        sessionID,
			UserID:    userID,
		})
		if rerr != nil {
			return rerr
		}
		if n == 0 {
			return ErrNotFound
		}
		var err error
		families, err = teardownSessionOAuthFamiliesTx(ctx, q, userID, sessionID, oauthTeardownParams{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Reason:      OAuthTeardownReasonSessionRevoked,
			ClientIP:    clientIP,
			NowStr:      nowStr,
			Clock:       s.clock,
			PushChanges: &pushChanges,
			TxHook:      s.pushRelayTxHook(),
		})
		if err != nil {
			return err
		}
		if err := deletePendingOAuthForSessionTx(ctx, tx, sessionID); err != nil {
			return err
		}
		if err := q.DeleteSessionMobilePairingCodes(ctx, sessionID); err != nil {
			return err
		}
		if err := deletePushSubscriptionsForSessionTx(ctx, q, s.clock, userID, sessionID, &pushChanges); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     userID,
			Action:      "auth.session_revoked",
			TargetType:  "session",
			TargetID:    sessionID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return err
	}
	s.disconnectCredential(sessionID, OAuthTeardownReasonSessionRevoked)
	s.finishOAuthFamilyTeardown(families)
	s.notifyWorkspaceChanges(pushChanges)
	return nil
}

// deletePendingOAuthForSessionTx deletes session-bound pending OAuth approvals
// and unexchanged authorization codes (family_id IS NULL) when a browser
// session ends. Already-exchanged codes retain their rows until expiry so
// code-replay detection continues to revoke their families.
func deletePendingOAuthForSessionTx(ctx context.Context, tx *sql.Tx, sessionID string) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM oauth_approvals WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM oauth_auth_codes WHERE session_id = ? AND family_id IS NULL`, sessionID); err != nil {
		return err
	}
	return nil
}

func (s *Service) prepareSession(now time.Time, clientIP, userAgent string, sharedDevice bool) (*preparedSession, error) {
	rawToken, err := generateOpaqueToken(sessionTokenBytes)
	if err != nil {
		return nil, err
	}
	sessID, err := id.New(id.PrefixSession)
	if err != nil {
		return nil, err
	}
	var idleDur, maxDur time.Duration
	if sharedDevice {
		idleDur = s.SharedDeviceIdleDuration()
		maxDur = SharedDeviceSessionMaxDuration
	} else {
		idleDur, maxDur = s.sessionDurations()
	}
	absExp := now.Add(maxDur)
	idleExp := now.Add(idleDur)
	if idleExp.After(absExp) {
		idleExp = absExp
	}
	return &preparedSession{
		id:           sessID,
		rawToken:     rawToken,
		nowStr:       db.FormatTime(now),
		idleExp:      idleExp,
		absExp:       absExp,
		clientIP:     strings.TrimSpace(clientIP),
		ua:           sanitizeUserAgent(userAgent),
		stepUpAt:     nullStr(db.FormatTime(now)),
		sharedDevice: sharedDevice,
	}, nil
}

func createSessionInTx(ctx context.Context, q *sqlcgen.Queries, userID, workspaceID string, ps *preparedSession) (Session, error) {
	sRow, err := q.InsertSession(ctx, sqlcgen.InsertSessionParams{
		ID:                ps.id,
		UserID:            userID,
		WorkspaceID:       workspaceID,
		TokenHash:         hashOpaqueToken("session", ps.rawToken),
		UserAgent:         ps.ua,
		ClientIp:          ps.clientIP,
		CreatedAt:         ps.nowStr,
		LastSeenAt:        ps.nowStr,
		IdleExpiresAt:     db.FormatTime(ps.idleExp),
		AbsoluteExpiresAt: db.FormatTime(ps.absExp),
		StepUpAt:          ps.stepUpAt,
		SharedDevice:      boolToInt64(ps.sharedDevice),
	})
	if err != nil {
		return Session{}, err
	}
	return sessionFromRow(sRow, sRow.ID, 0), nil
}

// SharedDeviceIdleDuration returns the effective Admin-configured inactivity
// timeout for Shared Device Sessions (default 30 min, clamped to 5-120 min).
func (s *Service) SharedDeviceIdleDuration() time.Duration {
	minutes := config.DefaultSharedDeviceIdleMinutes
	if s.cfgFn != nil {
		if cfg := s.cfgFn(); cfg != nil &&
			cfg.AuthSharedDeviceIdleMinutes >= config.MinSharedDeviceIdleMinutes &&
			cfg.AuthSharedDeviceIdleMinutes <= config.MaxSharedDeviceIdleMinutes {
			minutes = cfg.AuthSharedDeviceIdleMinutes
		}
	}
	return time.Duration(minutes) * time.Minute
}

// SessionIdleTimeoutSeconds returns the configured idle timeout duration in
// seconds for either a Shared Device Session or a personal browser session.
func (s *Service) SessionIdleTimeoutSeconds(sharedDevice bool) int {
	if sharedDevice {
		return int(s.SharedDeviceIdleDuration().Seconds())
	}
	idleDur, _ := s.sessionDurations()
	return int(idleDur.Seconds())
}

func (s *Service) sessionDurations() (idle, max time.Duration) {
	idleDays := 30
	maxDays := 90
	if cfg := s.cfgFn(); cfg != nil {
		if cfg.AuthSessionIdleDays > 0 {
			idleDays = cfg.AuthSessionIdleDays
		}
		if cfg.AuthSessionMaxDays > 0 {
			maxDays = cfg.AuthSessionMaxDays
		}
	}
	if maxDays < idleDays {
		maxDays = idleDays
	}
	return time.Duration(idleDays) * 24 * time.Hour, time.Duration(maxDays) * 24 * time.Hour
}

func boolToInt64(v bool) int64 {
	if v {
		return 1
	}
	return 0
}

func isSessionCloseBeaconRequest(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	return r.Method == http.MethodPost && path.Clean("/"+r.URL.Path) == "/api/v1/auth/shared-session/closing"
}

func isLogoutRequest(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	return r.Method == http.MethodPost && path.Clean("/"+r.URL.Path) == "/api/v1/auth/logout"
}

func sanitizeTabID(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) > maxTabIDBytes {
		s = s[:maxTabIDBytes]
	}
	return s
}

func requestTabID(r *http.Request) string {
	if r == nil {
		return ""
	}
	return sanitizeTabID(r.Header.Get(HeaderTabID))
}

func isServiceWorkerPushRequest(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	cleanPath := path.Clean("/" + r.URL.Path)
	return cleanPath == "/api/v1/push/notifications/status" ||
		strings.HasPrefix(cleanPath, "/api/v1/push/notifications/")
}

func canCancelSessionClosing(r *http.Request, closingTabID string) bool {
	if isSessionCloseBeaconRequest(r) || isLogoutRequest(r) || isServiceWorkerPushRequest(r) {
		return false
	}
	if closingTabID != "" && requestTabID(r) == closingTabID {
		return false
	}
	return true
}

// IsInteractiveSharedDeviceRequest reports whether r represents real
// interactive user activity that may slide a Shared Device Session's idle
// deadline forward.
//
// Policy (fail-closed for background traffic):
//   - Any request carrying X-Outpost-Activity: background never slides.
//   - SSE streams, close beacons, logout, service worker push fetches, delta
//     sync, reminders, jobs, and passive status endpoints never slide even if
//     tagged interactive.
//   - Safe reads (GET/HEAD/OPTIONS) never slide by default (preventing live
//     SSE refetches, outbox polling, and background warm-up from extending an
//     unattended session); they slide only when explicitly tagged with
//     X-Outpost-Activity: interactive.
//   - State-changing requests (POST/PUT/PATCH/DELETE, including
//     POST /api/v1/auth/shared-session/activity and /api/v1/auth/step-up) slide
//     unless excluded above.
func IsInteractiveSharedDeviceRequest(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get(HeaderActivity)), ActivityBackground) {
		return false
	}
	cleanPath := path.Clean("/" + r.URL.Path)
	switch cleanPath {
	case "/api/v1/auth/shared-session/closing",
		"/api/v1/auth/logout",
		"/api/v1/events",
		"/api/v1/admin/events":
		return false
	}
	if isServiceWorkerPushRequest(r) {
		return false
	}
	if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
		switch cleanPath {
		case "/api/v1/sync/changes",
			"/api/v1/sync/connections",
			"/api/v1/calendar/reminders",
			"/api/v1/tasks/reminders",
			"/api/v1/me",
			"/api/v1/me/capabilities",
			"/api/v1/me/storage/usage",
			"/api/v1/admin/storage/usage",
			"/api/v1/admin/mobile-push",
			"/api/v1/drive/watch",
			"/api/v1/drive/jobs",
			"/api/v1/admin/jobs":
			return false
		}
		if strings.HasPrefix(cleanPath, "/api/v1/jobs/") || strings.HasPrefix(cleanPath, "/api/v1/admin/jobs/") {
			return false
		}
		return strings.EqualFold(strings.TrimSpace(r.Header.Get(HeaderActivity)), ActivityInteractive)
	}
	return true
}

func sessionFromRow(r sqlcgen.Session, currentSessionID string, sharedIdleDur time.Duration) Session {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	lastSeenAt, lastSeenErr := parseTimestamp(r.LastSeenAt)
	idleExp, _ := parseTimestamp(r.IdleExpiresAt)
	absExp, _ := parseTimestamp(r.AbsoluteExpiresAt)
	if r.SharedDevice != 0 && sharedIdleDur > 0 && lastSeenErr == nil {
		if policyCap := lastSeenAt.Add(sharedIdleDur); policyCap.Before(idleExp) {
			idleExp = policyCap
		}
	}
	if absExp.Before(idleExp) {
		idleExp = absExp
	}
	var stepUp *time.Time
	if r.StepUpAt.Valid && r.StepUpAt.String != "" {
		if t, err := parseTimestamp(r.StepUpAt.String); err == nil {
			stepUp = &t
		}
	}
	return Session{
		ID:                r.ID,
		UserAgent:         r.UserAgent,
		ClientIP:          r.ClientIp,
		CreatedAt:         createdAt,
		LastSeenAt:        lastSeenAt,
		IdleExpiresAt:     idleExp,
		AbsoluteExpiresAt: absExp,
		StepUpAt:          stepUp,
		SharedDevice:      r.SharedDevice != 0,
		Current:           currentSessionID != "" && r.ID == currentSessionID,
	}
}
