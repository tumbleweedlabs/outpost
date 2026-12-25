package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	// MFAChallengeTTL is how long an intermediate TOTP login challenge stays valid.
	MFAChallengeTTL = 5 * time.Minute

	mfaTokenBytes = 32
)

// LoginInput holds inputs for built-in password login.
type LoginInput struct {
	Identifier   string
	Password     string
	TOTPCode     string
	RecoveryCode string
	Next         string
	SharedDevice bool
	ClientIP     string
	UserAgent    string
}

// CompleteMFAInput holds inputs for finishing a two-step TOTP/recovery login.
type CompleteMFAInput struct {
	MFAToken     string
	TOTPCode     string
	RecoveryCode string
	Next         string
	ClientIP     string
	UserAgent    string
}

// LoginResult represents either a completed session login or an MFA challenge.
type LoginResult struct {
	MFARequired    bool
	MFAToken       string
	MFAExpiresAt   time.Time
	User           *User
	Session        *Session
	SessionToken   string
	SessionExpires time.Time
	RedirectTo     string
}

type mfaLoginRequest struct {
	user         userRecord
	challenge    *sqlcgen.MfaChallenge
	totpCode     string
	recoveryCode string
	redirectTo   string
	sharedDevice bool
	clientIP     string
	userAgent    string
}

// Login authenticates a User with email/username + Argon2id password, enforces
// burst rate limiting, handles optional TOTP MFA (two-step challenge or inline),
// and creates a server-side revocable web session.
func (s *Service) Login(ctx context.Context, in LoginInput) (*LoginResult, error) {
	cfg := s.cfgFn()
	if cfg != nil && !cfg.BuiltInLoginEnabled() {
		return nil, ErrLoginModeDisabled
	}

	redirectTo, err := ValidateNextRedirect(in.Next)
	if err != nil {
		return nil, err
	}

	identifier := strings.ToLower(strings.TrimSpace(in.Identifier))
	if identifier == "" || in.Password == "" {
		return nil, fmt.Errorf("%w: identifier and password are required", ErrValidation)
	}

	// Pre-lookup IP + identifier rate-limit check (throttles unknown identifiers too).
	if allowed, retryAfter := s.limiter.Check(in.ClientIP, identifier); !allowed {
		s.recordRateLimitedAudit(ctx, nil, identifier, in.ClientIP, retryAfter)
		return nil, &RateLimitedError{RetryAfter: retryAfter}
	}

	uRow, err := s.store.Queries().GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
		Email:    identifier,
		Username: identifier,
	})
	if errors.Is(err, sql.ErrNoRows) {
		_, _ = VerifyPassword(in.Password, s.getDummyHash())
		s.limiter.RecordFailure(in.ClientIP, identifier)
		s.recordAuditBestEffort(ctx, auditEntry{
			ActorType: "anonymous",
			ActorID:   "anonymous",
			Action:    "auth.login_failed",
			ClientIP:  in.ClientIP,
			Metadata:  map[string]any{"reason": "invalid_credentials"},
		})
		return nil, ErrInvalidCredentials
	}
	if err != nil {
		return nil, fmt.Errorf("auth: lookup user: %w", err)
	}

	userRec := userRecordFromByIdentifierRow(uRow)

	// Canonical per-User rate-limit check prevents alternating email/username alias bypasses.
	if allowed, retryAfter := s.limiter.Check(in.ClientIP, userRec.ID); !allowed {
		s.recordRateLimitedAudit(ctx, &userRec, identifier, in.ClientIP, retryAfter)
		return nil, &RateLimitedError{RetryAfter: retryAfter}
	}

	if !uRow.PasswordHash.Valid || uRow.PasswordHash.String == "" {
		_, _ = VerifyPassword(in.Password, s.getDummyHash())
		s.limiter.RecordFailure(in.ClientIP, userRec.ID, identifier)
		s.recordAuditBestEffort(ctx, auditEntry{
			WorkspaceID: userRec.WorkspaceID,
			ActorType:   "user",
			ActorID:     userRec.ID,
			Action:      "auth.login_failed",
			TargetType:  "user",
			TargetID:    userRec.ID,
			ClientIP:    in.ClientIP,
			Metadata:    map[string]any{"reason": "no_local_password"},
		})
		return nil, ErrInvalidCredentials
	}

	ok, err := VerifyPassword(in.Password, uRow.PasswordHash.String)
	if err != nil || !ok {
		s.limiter.RecordFailure(in.ClientIP, userRec.ID, identifier)
		s.recordAuditBestEffort(ctx, auditEntry{
			WorkspaceID: userRec.WorkspaceID,
			ActorType:   "user",
			ActorID:     userRec.ID,
			Action:      "auth.login_failed",
			TargetType:  "user",
			TargetID:    userRec.ID,
			ClientIP:    in.ClientIP,
			Metadata:    map[string]any{"reason": "invalid_credentials"},
		})
		return nil, ErrInvalidCredentials
	}

	if userRec.Status != "active" {
		s.recordAuditBestEffort(ctx, auditEntry{
			WorkspaceID: userRec.WorkspaceID,
			ActorType:   "user",
			ActorID:     userRec.ID,
			Action:      "auth.login_blocked",
			TargetType:  "user",
			TargetID:    userRec.ID,
			ClientIP:    in.ClientIP,
			Metadata:    map[string]any{"reason": "user_suspended"},
		})
		return nil, ErrUserSuspended
	}

	if userRec.TOTPEnabled {
		hasInlineMFA := strings.TrimSpace(in.TOTPCode) != "" || strings.TrimSpace(in.RecoveryCode) != ""
		if !hasInlineMFA {
			return s.createMFAChallenge(ctx, userRec, redirectTo, in.SharedDevice, in.ClientIP, in.UserAgent)
		}
		return s.verifyMFAAndCreateSession(ctx, mfaLoginRequest{
			user:         userRec,
			totpCode:     in.TOTPCode,
			recoveryCode: in.RecoveryCode,
			redirectTo:   redirectTo,
			sharedDevice: in.SharedDevice,
			clientIP:     in.ClientIP,
			userAgent:    in.UserAgent,
		})
	}

	s.limiter.ResetUser(in.ClientIP, userRec.ID, userRec.Email, userRec.Username)
	return s.issueSessionForUser(ctx, userRec, redirectTo, in.SharedDevice, in.ClientIP, in.UserAgent, "password")
}

// CompleteMFALogin finishes a two-step TOTP or recovery-code login challenge.
func (s *Service) CompleteMFALogin(ctx context.Context, in CompleteMFAInput) (*LoginResult, error) {
	if !s.cfgFn().BuiltInLoginEnabled() {
		return nil, ErrLoginModeDisabled
	}
	if strings.TrimSpace(in.MFAToken) == "" {
		return nil, fmt.Errorf("%w: mfa_token is required", ErrValidation)
	}
	if strings.TrimSpace(in.TOTPCode) == "" && strings.TrimSpace(in.RecoveryCode) == "" {
		return nil, fmt.Errorf("%w: code or recovery_code is required", ErrValidation)
	}

	var overrideRedirect string
	if in.Next != "" {
		r, err := ValidateNextRedirect(in.Next)
		if err != nil {
			return nil, err
		}
		overrideRedirect = r
	}

	challengeHash := hashOpaqueToken("mfa", in.MFAToken)
	ch, err := s.store.Queries().GetMFAChallengeByTokenHash(ctx, challengeHash)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrInvalidMFAChallenge
	}
	if err != nil {
		return nil, fmt.Errorf("auth: load mfa challenge: %w", err)
	}

	now := s.clock.Now().UTC()
	exp, err := parseTimestamp(ch.ExpiresAt)
	if err != nil || ch.ConsumedAt.Valid || !now.Before(exp) {
		return nil, ErrInvalidMFAChallenge
	}

	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, ch.UserID)
	if err != nil {
		return nil, ErrInvalidMFAChallenge
	}
	userRec := userRecordFromByIDRow(uRow)
	if userRec.Status != "active" {
		return nil, ErrUserSuspended
	}
	if !userRec.TOTPEnabled {
		return nil, ErrInvalidMFAChallenge
	}

	if allowed, retryAfter := s.limiter.Check(in.ClientIP, userRec.ID); !allowed {
		s.recordRateLimitedAudit(ctx, &userRec, userRec.Email, in.ClientIP, retryAfter)
		return nil, &RateLimitedError{RetryAfter: retryAfter}
	}

	redirectTo := ch.NextUrl
	if overrideRedirect != "" {
		redirectTo = overrideRedirect
	}
	if redirectTo == "" {
		redirectTo = "/"
	}

	return s.verifyMFAAndCreateSession(ctx, mfaLoginRequest{
		user:         userRec,
		challenge:    &ch,
		totpCode:     in.TOTPCode,
		recoveryCode: in.RecoveryCode,
		redirectTo:   redirectTo,
		sharedDevice: ch.SharedDevice != 0,
		clientIP:     in.ClientIP,
		userAgent:    in.UserAgent,
	})
}

func (s *Service) requireBuiltInLogin(ctx context.Context, q *sqlcgen.Queries) error {
	mode, err := s.liveAuthSetting(ctx, q, "auth.login_mode")
	if err == nil && mode == "oidc_only" {
		return ErrLoginModeDisabled
	}
	return err
}

func (s *Service) createMFAChallenge(
	ctx context.Context,
	userRec userRecord,
	redirectTo string,
	sharedDevice bool,
	clientIP, userAgent string,
) (*LoginResult, error) {
	rawToken, err := generateOpaqueToken(mfaTokenBytes)
	if err != nil {
		return nil, err
	}
	challengeID, err := newInternalID("mfa")
	if err != nil {
		return nil, err
	}
	now := s.clock.Now().UTC()
	exp := now.Add(MFAChallengeTTL)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.requireBuiltInLogin(ctx, q); err != nil {
			return err
		}
		if err := requireCurrentCredentials(ctx, q, userRec.ID, userRec.AuthGeneration); err != nil {
			return err
		}
		return q.InsertMFAChallenge(ctx, sqlcgen.InsertMFAChallengeParams{
			ID: challengeID, UserID: userRec.ID, TokenHash: hashOpaqueToken("mfa", rawToken),
			NextUrl: redirectTo, ClientIp: strings.TrimSpace(clientIP), UserAgent: sanitizeUserAgent(userAgent),
			SharedDevice: boolToInt64(sharedDevice),
			CreatedAt:    db.FormatTime(now), ExpiresAt: db.FormatTime(exp),
		})
	}); err != nil {
		return nil, fmt.Errorf("auth: store mfa challenge: %w", err)
	}

	return &LoginResult{
		MFARequired:  true,
		MFAToken:     rawToken,
		MFAExpiresAt: exp,
		RedirectTo:   redirectTo,
	}, nil
}

func (s *Service) verifyMFAAndCreateSession(ctx context.Context, req mfaLoginRequest) (*LoginResult, error) {
	mfa, err := s.prepareMFAVerification(ctx, req.user, req.totpCode, req.recoveryCode)
	if err != nil {
		s.limiter.RecordFailure(req.clientIP, req.user.ID)
		s.recordAuditBestEffort(ctx, auditEntry{
			WorkspaceID: req.user.WorkspaceID,
			ActorType:   "user",
			ActorID:     req.user.ID,
			Action:      "auth.mfa_failed",
			TargetType:  "user",
			TargetID:    req.user.ID,
			ClientIP:    req.clientIP,
			Metadata:    map[string]any{"reason": "invalid_mfa_code"},
		})
		return nil, err
	}

	now := s.clock.Now().UTC()
	ps, err := s.prepareSession(now, req.clientIP, req.userAgent, req.sharedDevice)
	if err != nil {
		return nil, err
	}

	var createdSess Session
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.requireBuiltInLogin(ctx, q); err != nil {
			return err
		}
		if err := requireCurrentCredentials(ctx, q, req.user.ID, req.user.AuthGeneration); err != nil {
			return err
		}
		if req.challenge != nil {
			n, cerr := q.ConsumeMFAChallenge(ctx, sqlcgen.ConsumeMFAChallengeParams{
				ConsumedAt: sql.NullString{String: ps.nowStr, Valid: true},
				ID:         req.challenge.ID,
				ExpiresAt:  ps.nowStr,
			})
			if cerr != nil {
				return cerr
			}
			if n == 0 {
				return ErrInvalidMFAChallenge
			}
		}

		if err := consumeMFAInTx(ctx, q, req.user, mfa, ps.nowStr, req.clientIP); err != nil {
			return err
		}

		sess, serr := createSessionInTx(ctx, q, req.user.ID, req.user.WorkspaceID, ps)
		if serr != nil {
			return serr
		}
		createdSess = sess

		meta := map[string]any{"method": "password+" + string(mfa.method)}
		if ps.sharedDevice {
			meta["shared_device"] = true
		}
		return insertAuditLog(ctx, q, ps.nowStr, auditEntry{
			WorkspaceID: req.user.WorkspaceID,
			ActorType:   "user",
			ActorID:     req.user.ID,
			Action:      "auth.login",
			TargetType:  "session",
			TargetID:    sess.ID,
			ClientIP:    req.clientIP,
			Metadata:    meta,
		})
	})
	if err != nil {
		if errors.Is(err, ErrInvalidMFACode) {
			s.limiter.RecordFailure(req.clientIP, req.user.ID)
			s.recordAuditBestEffort(ctx, auditEntry{
				WorkspaceID: req.user.WorkspaceID,
				ActorType:   "user",
				ActorID:     req.user.ID,
				Action:      "auth.mfa_failed",
				TargetType:  "user",
				TargetID:    req.user.ID,
				ClientIP:    req.clientIP,
				Metadata:    map[string]any{"reason": "replayed_or_used_code"},
			})
		}
		return nil, err
	}

	s.limiter.ResetUser(req.clientIP, req.user.ID, req.user.Email, req.user.Username)
	u := req.user.toPublic()
	return &LoginResult{
		User:           &u,
		Session:        &createdSess,
		SessionToken:   ps.rawToken,
		SessionExpires: ps.absExp,
		RedirectTo:     req.redirectTo,
	}, nil
}

func (s *Service) issueSessionForUser(
	ctx context.Context,
	userRec userRecord,
	redirectTo string,
	sharedDevice bool,
	clientIP, userAgent, method string,
) (*LoginResult, error) {
	now := s.clock.Now().UTC()
	ps, err := s.prepareSession(now, clientIP, userAgent, sharedDevice)
	if err != nil {
		return nil, err
	}

	var createdSess Session
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.requireBuiltInLogin(ctx, q); err != nil {
			return err
		}
		if err := requireCurrentCredentials(ctx, q, userRec.ID, userRec.AuthGeneration); err != nil {
			return err
		}
		sess, serr := createSessionInTx(ctx, q, userRec.ID, userRec.WorkspaceID, ps)
		if serr != nil {
			return serr
		}
		createdSess = sess

		meta := map[string]any{"method": method}
		if ps.sharedDevice {
			meta["shared_device"] = true
		}
		return insertAuditLog(ctx, q, ps.nowStr, auditEntry{
			WorkspaceID: userRec.WorkspaceID,
			ActorType:   "user",
			ActorID:     userRec.ID,
			Action:      "auth.login",
			TargetType:  "session",
			TargetID:    sess.ID,
			ClientIP:    clientIP,
			Metadata:    meta,
		})
	})
	if err != nil {
		return nil, err
	}

	u := userRec.toPublic()
	return &LoginResult{
		User:           &u,
		Session:        &createdSess,
		SessionToken:   ps.rawToken,
		SessionExpires: ps.absExp,
		RedirectTo:     redirectTo,
	}, nil
}

func (s *Service) recordRateLimitedAudit(ctx context.Context, userRec *userRecord, identifier, clientIP string, retryAfter time.Duration) {
	entry := auditEntry{
		ActorType: "anonymous",
		ActorID:   "anonymous",
		Action:    "auth.login_rate_limited",
		ClientIP:  clientIP,
		Metadata: map[string]any{
			"retry_after_seconds": int(retryAfter.Seconds()),
		},
	}
	if userRec != nil {
		entry.WorkspaceID = userRec.WorkspaceID
		entry.TargetType = "user"
		entry.TargetID = userRec.ID
	} else if identifier != "" {
		if uRow, err := s.store.Queries().GetUserWithWorkspaceByIdentifier(ctx, sqlcgen.GetUserWithWorkspaceByIdentifierParams{
			Email:    identifier,
			Username: identifier,
		}); err == nil {
			entry.WorkspaceID = uRow.WorkspaceID
			entry.TargetType = "user"
			entry.TargetID = uRow.ID
		}
	}
	s.recordAuditBestEffort(ctx, entry)
}
