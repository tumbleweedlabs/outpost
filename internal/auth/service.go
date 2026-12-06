package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// SessionCookieName is the canonical HTTP cookie name for web sessions.
	SessionCookieName = "outpost_session"
	// StepUpWindow is the duration a fresh authentication satisfies step-up checks.
	StepUpWindow = 15 * time.Minute
	// MFAChallengeTTL is how long an intermediate TOTP login challenge stays valid.
	MFAChallengeTTL = 5 * time.Minute

	totpSecretPurpose        = "totp_secret"
	totpPendingSecretPurpose = "totp_pending_secret"

	sessionTokenBytes = 32
	mfaTokenBytes     = 32
)

type mfaMethod string

const (
	mfaMethodTOTP         mfaMethod = "totp"
	mfaMethodRecoveryCode mfaMethod = "recovery_code"
)

var (
	ErrValidation          = errors.New("validation failed")
	ErrInvalidRedirect     = errors.New("invalid redirect target")
	ErrAlreadyInitialized  = errors.New("instance is already initialized")
	ErrInvalidCredentials  = errors.New("invalid email, username, or password")
	ErrUserSuspended       = errors.New("user is suspended")
	ErrLoginModeDisabled   = errors.New("built-in password login is disabled")
	ErrRateLimited         = errors.New("too many failed login attempts; please try again later")
	ErrInvalidMFACode      = errors.New("invalid or already-used verification code")
	ErrInvalidMFAChallenge = errors.New("invalid or expired MFA challenge")
	ErrTOTPAlreadyEnabled  = errors.New("TOTP MFA is already enabled")
	ErrTOTPNotEnabled      = errors.New("TOTP MFA is not enabled")
	ErrTOTPNotEnrolled     = errors.New("no pending TOTP enrollment found")
	ErrNotFound            = errors.New("resource not found")
)

// RateLimitedError carries the deterministic Retry-After duration for 429 responses.
type RateLimitedError struct {
	RetryAfter time.Duration
}

func (e *RateLimitedError) Error() string { return ErrRateLimited.Error() }
func (e *RateLimitedError) Unwrap() error { return ErrRateLimited }

// WorkspaceProvisioner gives a new Workspace one Pillar's starting data. It
// runs once, inside the transaction that creates the account, so a failure
// leaves no half-made account behind.
type WorkspaceProvisioner func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error

// WorkspaceStorageLifecycle is the narrow Drive seam authentication uses when
// creating or deleting a Workspace.
type WorkspaceStorageLifecycle interface {
	AllocateSlug(ctx context.Context, q *sqlcgen.Queries, username string) (string, error)
	ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, slug string) error
	RequireIdleS3StorageTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error
	DeleteWorkspaceSearchIndexTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error
}

// OperationalSettingsLocker serializes operational settings read-modify-write
// transitions shared between OIDC settings in authentication and the Instance
// settings module.
type OperationalSettingsLocker interface {
	WithOperationalSettingsLock(fn func() error) error
}

type localSettingsLocker struct {
	mu sync.Mutex
}

func (l *localSettingsLocker) WithOperationalSettingsLock(fn func() error) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return fn()
}

// Options configures the auth Service.
type Options struct {
	Store  *db.Store
	Crypto *crypto.Service
	Drive  WorkspaceStorageLifecycle
	// Provisioners run in order for every new Workspace, whichever way its
	// account is created: first-run setup, an Admin creating a User,
	// registration, or a first single sign-on.
	Provisioners       []WorkspaceProvisioner
	Clock              clock.Clock
	Config             func() *config.Config
	ReloadConfig       func(ctx context.Context) error
	ApplyConfig        func(*config.Config)
	SettingsLock       OperationalSettingsLocker
	Logger             *slog.Logger
	Argon2Params       Argon2Params
	RateLimit          RateLimitConfig
	OnSessionRevoked   func(sessionID string)
	OnWorkspaceRevoked func(workspaceID string)
	OnAdminRevoked     func(workspaceID string)
	OnWorkspaceChange  func(wsync.Change)
	OIDCHTTPClient     *http.Client
}

// User represents a public-safe view of an Outpost User.
type User struct {
	ID          string    `json:"id"`
	WorkspaceID string    `json:"workspace_id"`
	Email       string    `json:"email"`
	Username    string    `json:"username"`
	DisplayName string    `json:"display_name"`
	IsAdmin     bool      `json:"is_admin"`
	Status      string    `json:"status"`
	TOTPEnabled bool      `json:"totp_enabled"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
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
	Current           bool       `json:"current"`
}

// SecurityActivityItem is a single read-only entry in a User's own security activity log.
type SecurityActivityItem struct {
	ID         string          `json:"id"`
	ActorType  string          `json:"actor_type"`
	ActorID    string          `json:"actor_id"`
	Action     string          `json:"action"`
	TargetType *string         `json:"target_type,omitempty"`
	TargetID   *string         `json:"target_id,omitempty"`
	ClientIP   *string         `json:"client_ip,omitempty"`
	Metadata   json.RawMessage `json:"metadata"`
	CreatedAt  time.Time       `json:"created_at"`
}

// SetupInput holds inputs for first-run Instance initialization.
type SetupInput struct {
	Email         string
	Username      string
	DisplayName   string
	Password      string
	InstanceName  string
	Next          string
	Source        string // "web", "env", "cli"
	ClientIP      string
	UserAgent     string
	CreateSession bool
}

// SetupResult is returned after successfully initializing the first Admin.
type SetupResult struct {
	User           User
	Session        *Session
	SessionToken   string
	SessionExpires time.Time
	RedirectTo     string
}

// LoginInput holds inputs for built-in password login.
type LoginInput struct {
	Identifier   string
	Password     string
	TOTPCode     string
	RecoveryCode string
	Next         string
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

// ChangePasswordInput holds inputs for changing an authenticated User's password.
type ChangePasswordInput struct {
	UserID              string
	WorkspaceID         string
	SessionID           string
	CurrentPassword     string
	NewPassword         string
	RevokeOtherSessions bool
	ClientIP            string
}

// TOTPEnrollmentResult holds the pending secret and otpauth URI returned on enroll.
type TOTPEnrollmentResult struct {
	Secret     string
	OTPAuthURI string
}

// Service owns built-in authentication, first-run setup, TOTP MFA, server-side
// web sessions, step-up verification, and User security activity queries.
type Service struct {
	store                *db.Store
	crypto               *crypto.Service
	drive                WorkspaceStorageLifecycle
	provisioners         []WorkspaceProvisioner
	clock                clock.Clock
	cfgFn                func() *config.Config
	reloadConfig         func(ctx context.Context) error
	applyConfig          func(*config.Config)
	settingsLock         OperationalSettingsLocker
	logger               *slog.Logger
	argon2               Argon2Params
	limiter              *LoginRateLimiter
	onSessionRevoked     func(sessionID string)
	onWorkspaceRevoked   func(workspaceID string)
	onAdminRevoked       func(workspaceID string)
	onWorkspaceChange    func(wsync.Change)
	oidcHTTPClient       *http.Client
	masterKeyDownloadsMu sync.Mutex
	masterKeyDownloads   map[string]time.Time

	dummyHashOnce sync.Once
	dummyHash     string
}

// NewService constructs an auth Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("auth: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("auth: crypto service is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	cfgFn := opts.Config
	if cfgFn == nil {
		defCfg, err := config.Resolve(config.Input{})
		if err != nil {
			return nil, err
		}
		cfgFn = func() *config.Config { return defCfg }
	}
	settingsLock := opts.SettingsLock
	if settingsLock == nil {
		if opts.ApplyConfig != nil {
			return nil, errors.New("auth: operational settings lock is required when ApplyConfig is configured")
		}
		settingsLock = &localSettingsLocker{}
	}
	params := opts.Argon2Params.withDefaults()

	return &Service{
		store:              opts.Store,
		crypto:             opts.Crypto,
		drive:              opts.Drive,
		provisioners:       opts.Provisioners,
		clock:              clk,
		cfgFn:              cfgFn,
		reloadConfig:       opts.ReloadConfig,
		applyConfig:        opts.ApplyConfig,
		settingsLock:       settingsLock,
		logger:             logger,
		argon2:             params,
		limiter:            NewLoginRateLimiter(clk, opts.RateLimit),
		onSessionRevoked:   opts.OnSessionRevoked,
		onWorkspaceRevoked: opts.OnWorkspaceRevoked,
		onAdminRevoked:     opts.OnAdminRevoked,
		onWorkspaceChange:  opts.OnWorkspaceChange,
		oidcHTTPClient:     oidcHTTPClient(opts.OIDCHTTPClient),
	}, nil
}

func (s *Service) withSettingsLock(fn func() error) error {
	return s.settingsLock.WithOperationalSettingsLock(fn)
}

func (s *Service) getDummyHash() string {
	s.dummyHashOnce.Do(func() {
		h, err := HashPassword("outpost-dummy-timing-equalizer-password", s.argon2)
		if err == nil {
			s.dummyHash = h
		}
	})
	return s.dummyHash
}

// IsInitialized reports whether first-run setup has completed.
func (s *Service) IsInitialized(ctx context.Context) bool {
	initialized, err := s.store.Queries().HasBootstrapRecord(ctx)
	return err == nil && initialized != 0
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

// Authenticate accepts either an explicit OAuth Bearer credential or a web session.
func (s *Service) Authenticate(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	if values := r.Header.Values("Authorization"); len(values) != 0 {
		fields := strings.Fields(values[0])
		if len(values) != 1 || len(fields) != 2 || !strings.EqualFold(fields[0], "Bearer") {
			return nil, authctx.ErrUnauthenticated
		}
		return s.authenticateOAuth(ctx, fields[1])
	}
	return s.AuthenticateSession(ctx, r)
}

// AuthenticateSession accepts only the browser session cookie.
func (s *Service) AuthenticateSession(ctx context.Context, r *http.Request) (*authctx.Principal, error) {
	cookie, err := r.Cookie(SessionCookieName)
	if err != nil || strings.TrimSpace(cookie.Value) == "" {
		return nil, authctx.ErrUnauthenticated
	}

	tokenHash := hashOpaqueToken("session", cookie.Value)
	row, err := s.store.Queries().GetActiveSessionWithUserByTokenHash(ctx, tokenHash)
	if err != nil || row.UserStatus != "active" {
		return nil, authctx.ErrUnauthenticated
	}

	now := s.clock.Now().UTC()
	idleExp, err := parseTimestamp(row.IdleExpiresAt)
	if err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	absExp, err := parseTimestamp(row.AbsoluteExpiresAt)
	if err != nil {
		return nil, authctx.ErrUnauthenticated
	}
	if !now.Before(idleExp) || !now.Before(absExp) {
		return nil, authctx.ErrUnauthenticated
	}

	// Slide idle expiration forward on activity (capped at absolute expiration).
	lastSeen, _ := parseTimestamp(row.LastSeenAt)
	idleDur, _ := s.sessionDurations()
	newIdleExp := now.Add(idleDur)
	if newIdleExp.After(absExp) {
		newIdleExp = absExp
	}
	if now.After(lastSeen) || newIdleExp.After(idleExp) {
		if err := s.store.WriteQueries().TouchSession(ctx, sqlcgen.TouchSessionParams{
			LastSeenAt:    db.FormatTime(now),
			IdleExpiresAt: db.FormatTime(newIdleExp),
			ID:            row.ID,
		}); err == nil {
			idleExp = newIdleExp
		}
	}

	effectiveExp := idleExp
	if absExp.Before(effectiveExp) {
		effectiveExp = absExp
	}

	var stepUpAt *time.Time
	if row.StepUpAt.Valid && row.StepUpAt.String != "" {
		if t, perr := parseTimestamp(row.StepUpAt.String); perr == nil {
			stepUpAt = &t
		}
	}

	return &authctx.Principal{
		UserID:      row.UserID,
		WorkspaceID: row.WorkspaceID,
		IsAdmin:     row.IsAdmin != 0,
		AuthKind:    authctx.AuthKindSession,
		TokenID:     row.ID,
		ExpiresAt:   &effectiveExp,
		StepUpAt:    stepUpAt,
	}, nil
}

// SetupFirstAdmin transactionally creates the first Admin User and permanently
// disables first-run setup. Concurrent setup calls produce at most one Admin.
func (s *Service) SetupFirstAdmin(ctx context.Context, in SetupInput) (*SetupResult, error) {
	email, err := normalizeAndValidateEmail(in.Email)
	if err != nil {
		return nil, err
	}
	usernameRaw := strings.TrimSpace(in.Username)
	if usernameRaw == "" {
		usernameRaw = deriveUsernameFromEmail(email)
	}
	username, err := normalizeAndValidateUsername(usernameRaw)
	if err != nil {
		return nil, err
	}
	if err := ValidatePassword(in.Password); err != nil {
		return nil, err
	}
	redirectTo, err := ValidateNextRedirect(in.Next)
	if err != nil {
		return nil, err
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		displayName = username
	}
	source := in.Source
	if source == "" {
		source = "web"
	}

	passwordHash, err := HashPassword(in.Password, s.argon2)
	if err != nil {
		return nil, err
	}

	userID, err := id.New(id.PrefixUser)
	if err != nil {
		return nil, err
	}
	workspaceID, err := newInternalID("wsp")
	if err != nil {
		return nil, err
	}
	slug := buildStorageSlug(username, userID)

	var (
		createdUser  User
		createdSess  *Session
		sessionToken string
		sessionExp   time.Time
		updatedName  bool
	)

	now := s.clock.Now().UTC()
	nowStr := db.FormatTime(now)

	var preparedSess *preparedSession
	if in.CreateSession {
		preparedSess, err = s.prepareSession(now, in.ClientIP, in.UserAgent)
		if err != nil {
			return nil, err
		}
	}

	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		initialized, cerr := q.HasBootstrapRecord(ctx)
		if cerr != nil {
			return cerr
		}
		if initialized != 0 {
			return ErrAlreadyInitialized
		}

		user, err := s.provisionAccount(ctx, q, workspaceID, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        email,
			Username:     username,
			DisplayName:  displayName,
			PasswordHash: sql.NullString{String: passwordHash, Valid: true},
			IsAdmin:      1,
			Status:       "active",
			StorageSlug:  slug,
			CreatedAt:    nowStr,
			UpdatedAt:    nowStr,
		})
		if err != nil {
			return mapSetupWriteErr(err)
		}

		if berr := q.InsertInstanceBootstrap(ctx, sqlcgen.InsertInstanceBootstrapParams{
			AdminUserID: user.ID,
			Source:      source,
			CompletedAt: nowStr,
		}); berr != nil {
			return mapSetupWriteErr(berr)
		}

		if instName := strings.TrimSpace(in.InstanceName); instName != "" {
			cfg := s.cfgFn()
			locked := false
			if cfg != nil {
				if setting, ok := cfg.Setting("instance.name"); ok && setting.Locked {
					locked = true
				}
			}
			if !locked {
				if serr := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{
					Key:       "instance.name",
					Value:     instName,
					UpdatedAt: nowStr,
				}); serr != nil {
					return serr
				}
				updatedName = true
			}
		}

		actorType := "user"
		actorID := user.ID
		if source == "cli" || source == "env" {
			actorType = source
			actorID = source
		}
		if aerr := insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: user.WorkspaceID,
			ActorType:   actorType,
			ActorID:     actorID,
			Action:      "auth.setup",
			TargetType:  "user",
			TargetID:    user.ID,
			ClientIP:    in.ClientIP,
			Metadata:    map[string]any{"source": source},
		}); aerr != nil {
			return aerr
		}

		if preparedSess != nil {
			sess, serr := createSessionInTx(ctx, q, user.ID, user.WorkspaceID, preparedSess)
			if serr != nil {
				return serr
			}
			createdSess = &sess
			sessionToken = preparedSess.rawToken
			sessionExp = preparedSess.absExp
		}

		createdUser = user
		return nil
	})
	if err != nil {
		return nil, err
	}

	if updatedName && s.reloadConfig != nil {
		if err := s.reloadConfig(ctx); err != nil {
			s.logger.WarnContext(ctx, "failed to reload config after setup instance_name update", "error", err)
		}
	}

	return &SetupResult{
		User:           createdUser,
		Session:        createdSess,
		SessionToken:   sessionToken,
		SessionExpires: sessionExp,
		RedirectTo:     redirectTo,
	}, nil
}

// BootstrapHeadless creates the first Admin from env/CLI bootstrap inputs.
// When idempotent is true (env startup bootstrap), an already-initialized Instance
// returns (nil, false, nil) without error.
func (s *Service) BootstrapHeadless(ctx context.Context, in SetupInput, idempotent bool) (*User, bool, error) {
	if s.IsInitialized(ctx) {
		if idempotent {
			return nil, false, nil
		}
		return nil, false, ErrAlreadyInitialized
	}
	in.CreateSession = false
	if in.Source == "" {
		in.Source = "cli"
	}
	res, err := s.SetupFirstAdmin(ctx, in)
	if err != nil {
		if errors.Is(err, ErrAlreadyInitialized) && idempotent {
			return nil, false, nil
		}
		return nil, false, err
	}
	return &res.User, true, nil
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
			return s.createMFAChallenge(ctx, userRec, redirectTo, in.ClientIP, in.UserAgent)
		}
		return s.verifyMFAAndCreateSession(ctx, mfaLoginRequest{
			user:         userRec,
			totpCode:     in.TOTPCode,
			recoveryCode: in.RecoveryCode,
			redirectTo:   redirectTo,
			clientIP:     in.ClientIP,
			userAgent:    in.UserAgent,
		})
	}

	s.limiter.ResetUser(in.ClientIP, userRec.ID, userRec.Email, userRec.Username)
	return s.issueSessionForUser(ctx, userRec, redirectTo, in.ClientIP, in.UserAgent, "password")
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

type mfaLoginRequest struct {
	user         userRecord
	challenge    *sqlcgen.MfaChallenge
	totpCode     string
	recoveryCode string
	redirectTo   string
	clientIP     string
	userAgent    string
}

type preparedMFA struct {
	method       mfaMethod
	matchedStep  int64
	recoveryHash string
}

type preparedSession struct {
	id       string
	rawToken string
	nowStr   string
	idleExp  time.Time
	absExp   time.Time
	clientIP string
	ua       string
	stepUpAt sql.NullString
}

func (s *Service) prepareSession(now time.Time, clientIP, userAgent string) (*preparedSession, error) {
	rawToken, err := generateOpaqueToken(sessionTokenBytes)
	if err != nil {
		return nil, err
	}
	sessID, err := id.New(id.PrefixSession)
	if err != nil {
		return nil, err
	}
	idleDur, maxDur := s.sessionDurations()
	return &preparedSession{
		id:       sessID,
		rawToken: rawToken,
		nowStr:   db.FormatTime(now),
		idleExp:  now.Add(idleDur),
		absExp:   now.Add(maxDur),
		clientIP: strings.TrimSpace(clientIP),
		ua:       sanitizeUserAgent(userAgent),
		stepUpAt: nullStr(db.FormatTime(now)),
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
	})
	if err != nil {
		return Session{}, err
	}
	return sessionFromRow(sRow, sRow.ID), nil
}

func consumeMFAInTx(ctx context.Context, q *sqlcgen.Queries, userRec userRecord, mfa preparedMFA, nowStr, clientIP string) error {
	if mfa.method == mfaMethodTOTP {
		n, err := q.ConsumeUserTOTPStep(ctx, sqlcgen.ConsumeUserTOTPStepParams{
			TotpLastUsedStep:   sql.NullInt64{Int64: mfa.matchedStep, Valid: true},
			UpdatedAt:          nowStr,
			ID:                 userRec.ID,
			TotpLastUsedStep_2: sql.NullInt64{Int64: mfa.matchedStep, Valid: true},
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrInvalidMFACode
		}
		return nil
	}

	n, err := q.ConsumeUserRecoveryCode(ctx, sqlcgen.ConsumeUserRecoveryCodeParams{
		UsedAt:   sql.NullString{String: nowStr, Valid: true},
		UserID:   userRec.ID,
		CodeHash: mfa.recoveryHash,
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrInvalidMFACode
	}
	return insertAuditLog(ctx, q, nowStr, auditEntry{
		WorkspaceID: userRec.WorkspaceID,
		ActorType:   "user",
		ActorID:     userRec.ID,
		Action:      "auth.recovery_code_used",
		TargetType:  "user",
		TargetID:    userRec.ID,
		ClientIP:    clientIP,
	})
}

func replaceRecoveryCodesInTx(ctx context.Context, q *sqlcgen.Queries, userID string, codes []string, nowStr string) error {
	if err := q.DeleteUserRecoveryCodes(ctx, userID); err != nil {
		return err
	}
	for _, rc := range codes {
		rcID, err := newInternalID("rcd")
		if err != nil {
			return err
		}
		if err := q.InsertUserRecoveryCode(ctx, sqlcgen.InsertUserRecoveryCodeParams{
			ID:        rcID,
			UserID:    userID,
			CodeHash:  HashRecoveryCode(userID, rc),
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) createMFAChallenge(
	ctx context.Context,
	userRec userRecord,
	redirectTo, clientIP, userAgent string,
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
			CreatedAt: db.FormatTime(now), ExpiresAt: db.FormatTime(exp),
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
	ps, err := s.prepareSession(now, req.clientIP, req.userAgent)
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

		return insertAuditLog(ctx, q, ps.nowStr, auditEntry{
			WorkspaceID: req.user.WorkspaceID,
			ActorType:   "user",
			ActorID:     req.user.ID,
			Action:      "auth.login",
			TargetType:  "session",
			TargetID:    sess.ID,
			ClientIP:    req.clientIP,
			Metadata:    map[string]any{"method": "password+" + string(mfa.method)},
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
	redirectTo, clientIP, userAgent, method string,
) (*LoginResult, error) {
	now := s.clock.Now().UTC()
	ps, err := s.prepareSession(now, clientIP, userAgent)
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

		return insertAuditLog(ctx, q, ps.nowStr, auditEntry{
			WorkspaceID: userRec.WorkspaceID,
			ActorType:   "user",
			ActorID:     userRec.ID,
			Action:      "auth.login",
			TargetType:  "session",
			TargetID:    sess.ID,
			ClientIP:    clientIP,
			Metadata:    map[string]any{"method": method},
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

// Logout revokes the current session, disconnects any live SSE streams bound to
// that session, and writes an audit_logs entry.
func (s *Service) Logout(ctx context.Context, userID, workspaceID, sessionID, clientIP string) error {
	nowStr := db.FormatTime(s.clock.Now())
	var families []string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, rerr := q.RevokeSessionByIDForUser(ctx, sqlcgen.RevokeSessionByIDForUserParams{
			RevokedAt: sql.NullString{String: nowStr, Valid: true},
			ID:        sessionID,
			UserID:    userID,
		}); rerr != nil {
			return rerr
		}
		var err error
		families, err = q.DeleteOAuthFamiliesForSession(ctx, sqlcgen.DeleteOAuthFamiliesForSessionParams{SessionID: sessionID, UserID: userID})
		if err != nil {
			return err
		}
		if err := deletePushSubscriptionsForSessionTx(ctx, q, userID, sessionID); err != nil {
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
	s.disconnectCredential(sessionID)
	for _, family := range families {
		s.disconnectCredential(family)
	}
	return nil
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

// ChangePassword updates the authenticated User's Argon2id password hash.
// Callers must enforce step-up re-authentication before invoking ChangePassword.
func (s *Service) ChangePassword(ctx context.Context, in ChangePasswordInput) error {
	if err := ValidatePassword(in.NewPassword); err != nil {
		return err
	}
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, in.UserID)
	if err != nil {
		return ErrNotFound
	}
	if uRow.PasswordHash.Valid && uRow.PasswordHash.String != "" {
		ok, verr := VerifyPassword(in.CurrentPassword, uRow.PasswordHash.String)
		if verr != nil || !ok {
			return ErrInvalidCredentials
		}
	}

	newHash, err := HashPassword(in.NewPassword, s.argon2)
	if err != nil {
		return err
	}

	nowStr := db.FormatTime(s.clock.Now())
	var revokedIDs, revokedFamilies []string
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := requireCurrentCredentials(ctx, q, in.UserID, uRow.AuthGeneration); err != nil {
			return err
		}
		if in.SessionID != "" {
			_, err := q.GetUsableSession(ctx, sqlcgen.GetUsableSessionParams{
				ID: in.SessionID, UserID: in.UserID, WorkspaceID: in.WorkspaceID, Now: db.FormatTime(s.clock.Now()),
			})
			if errors.Is(err, sql.ErrNoRows) {
				return authctx.ErrUnauthenticated
			}
			if err != nil {
				return err
			}
		}
		if err := q.UpdateUserPasswordHash(ctx, sqlcgen.UpdateUserPasswordHashParams{
			PasswordHash: sql.NullString{String: newHash, Valid: true},
			UpdatedAt:    nowStr,
			ID:           in.UserID,
		}); err != nil {
			return err
		}

		if err := q.DeleteUserMFAChallenges(ctx, in.UserID); err != nil {
			return err
		}

		if in.RevokeOtherSessions && in.SessionID != "" {
			ids, lerr := q.ListOtherActiveSessionIDsForUser(ctx, sqlcgen.ListOtherActiveSessionIDsForUserParams{
				UserID: in.UserID,
				ID:     in.SessionID,
			})
			if lerr != nil {
				return lerr
			}
			revokedIDs = ids
			revokedFamilies, lerr = q.DeleteOtherOAuthFamiliesForUser(ctx, sqlcgen.DeleteOtherOAuthFamiliesForUserParams{
				UserID: in.UserID, SessionID: in.SessionID,
			})
			if lerr != nil {
				return lerr
			}
			if _, rerr := q.RevokeOtherSessionsForUser(ctx, sqlcgen.RevokeOtherSessionsForUserParams{
				RevokedAt: sql.NullString{String: nowStr, Valid: true},
				UserID:    in.UserID,
				ID:        in.SessionID,
			}); rerr != nil {
				return rerr
			}
			if perr := deleteOtherPushSubscriptionsTx(ctx, q, in.UserID, in.SessionID); perr != nil {
				return perr
			}
		}

		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: in.WorkspaceID,
			ActorType:   "user",
			ActorID:     in.UserID,
			Action:      "auth.password_changed",
			TargetType:  "user",
			TargetID:    in.UserID,
			ClientIP:    in.ClientIP,
			Metadata:    map[string]any{"revoked_other_sessions": len(revokedIDs)},
		})
	})
	if err != nil {
		return err
	}

	for _, sid := range revokedIDs {
		s.disconnectCredential(sid)
	}
	for _, family := range revokedFamilies {
		s.disconnectCredential(family)
	}
	return nil
}

// EnrollTOTP generates a fresh encrypted pending TOTP secret for userID.
// Callers must enforce step-up re-authentication before invoking EnrollTOTP.
func (s *Service) EnrollTOTP(ctx context.Context, userID string) (*TOTPEnrollmentResult, error) {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return nil, ErrNotFound
	}
	if uRow.TotpEnabled != 0 {
		return nil, ErrTOTPAlreadyEnabled
	}

	secret, err := GenerateTOTPSecret()
	if err != nil {
		return nil, err
	}
	encSecret, err := s.crypto.EncryptWithExistingUserDEK(ctx, uRow.ID, uRow.ID, totpPendingSecretPurpose, []byte(secret))
	if err != nil {
		return nil, fmt.Errorf("auth: encrypt pending TOTP secret: %w", err)
	}

	nowStr := db.FormatTime(s.clock.Now())
	if err := s.store.WriteQueries().SetUserPendingTOTPSecret(ctx, sqlcgen.SetUserPendingTOTPSecretParams{
		TotpPendingSecretEncrypted: sql.NullString{String: encSecret, Valid: true},
		UpdatedAt:                  nowStr,
		ID:                         uRow.ID,
	}); err != nil {
		return nil, fmt.Errorf("auth: save pending TOTP secret: %w", err)
	}

	issuer := "Outpost"
	if cfg := s.cfgFn(); cfg != nil && strings.TrimSpace(cfg.InstanceName) != "" {
		issuer = cfg.InstanceName
	}

	return &TOTPEnrollmentResult{
		Secret:     secret,
		OTPAuthURI: FormatOTPAuthURI(issuer, uRow.Email, secret),
	}, nil
}

// ConfirmTOTP verifies a 6-digit code against the User's pending TOTP secret,
// atomically activates TOTP MFA, consumes the enrollment time-step, and returns
// fresh single-use recovery codes once.
func (s *Service) ConfirmTOTP(ctx context.Context, userID, workspaceID, code, clientIP string) ([]string, error) {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return nil, ErrNotFound
	}
	if uRow.TotpEnabled != 0 {
		return nil, ErrTOTPAlreadyEnabled
	}
	if !uRow.TotpPendingSecretEncrypted.Valid || uRow.TotpPendingSecretEncrypted.String == "" {
		return nil, ErrTOTPNotEnrolled
	}

	secretBytes, err := s.crypto.DecryptForUser(ctx, uRow.ID, uRow.ID, totpPendingSecretPurpose, uRow.TotpPendingSecretEncrypted.String)
	if err != nil {
		return nil, fmt.Errorf("auth: decrypt pending TOTP secret: %w", err)
	}
	defer clear(secretBytes)

	matchedStep, ok := VerifyTOTPCode(string(secretBytes), code, s.clock.Now())
	if !ok {
		return nil, ErrInvalidMFACode
	}

	activeEnc, err := s.crypto.EncryptWithExistingUserDEK(ctx, uRow.ID, uRow.ID, totpSecretPurpose, secretBytes)
	if err != nil {
		return nil, fmt.Errorf("auth: encrypt active TOTP secret: %w", err)
	}

	recoveryCodes, err := GenerateRecoveryCodes(DefaultRecoveryCodeCount)
	if err != nil {
		return nil, err
	}

	nowStr := db.FormatTime(s.clock.Now())
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := q.EnableUserTOTP(ctx, sqlcgen.EnableUserTOTPParams{
			TotpSecretEncrypted: sql.NullString{String: activeEnc, Valid: true},
			TotpLastUsedStep:    sql.NullInt64{Int64: matchedStep, Valid: true},
			UpdatedAt:           nowStr,
			ID:                  uRow.ID,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrTOTPAlreadyEnabled
		}
		if err := replaceRecoveryCodesInTx(ctx, q, uRow.ID, recoveryCodes, nowStr); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     uRow.ID,
			Action:      "auth.totp_enabled",
			TargetType:  "user",
			TargetID:    uRow.ID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return nil, err
	}
	return recoveryCodes, nil
}

// DisableTOTP disables TOTP MFA and removes stored secrets and recovery codes.
func (s *Service) DisableTOTP(ctx context.Context, userID, workspaceID, clientIP string) error {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return ErrNotFound
	}
	if uRow.TotpEnabled == 0 {
		return ErrTOTPNotEnabled
	}

	nowStr := db.FormatTime(s.clock.Now())
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.DisableUserTOTP(ctx, sqlcgen.DisableUserTOTPParams{
			UpdatedAt: nowStr,
			ID:        uRow.ID,
		}); err != nil {
			return err
		}
		if err := q.DeleteUserRecoveryCodes(ctx, uRow.ID); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     uRow.ID,
			Action:      "auth.totp_disabled",
			TargetType:  "user",
			TargetID:    uRow.ID,
			ClientIP:    clientIP,
		})
	})
}

// RegenerateRecoveryCodes replaces all existing recovery codes with fresh single-use codes.
func (s *Service) RegenerateRecoveryCodes(ctx context.Context, userID, workspaceID, clientIP string) ([]string, error) {
	uRow, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if err != nil {
		return nil, ErrNotFound
	}
	if uRow.TotpEnabled == 0 {
		return nil, ErrTOTPNotEnabled
	}

	recoveryCodes, err := GenerateRecoveryCodes(DefaultRecoveryCodeCount)
	if err != nil {
		return nil, err
	}

	nowStr := db.FormatTime(s.clock.Now())
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := replaceRecoveryCodesInTx(ctx, q, uRow.ID, recoveryCodes, nowStr); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: workspaceID,
			ActorType:   "user",
			ActorID:     uRow.ID,
			Action:      "auth.totp_recovery_regenerated",
			TargetType:  "user",
			TargetID:    uRow.ID,
			ClientIP:    clientIP,
		})
	})
	if err != nil {
		return nil, err
	}
	return recoveryCodes, nil
}

// GetUser returns the public profile of userID.
func (s *Service) GetUser(ctx context.Context, userID string) (*User, error) {
	row, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, userID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	u := userRecordFromByIDRow(row).toPublic()
	return &u, nil
}

// ListSessions returns keyset-paginated active sessions belonging to userID.
func (s *Service) ListSessions(ctx context.Context, userID, currentSessionID, rawCursor string, limit int) (pagination.Page[Session], error) {
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[Session]{}, err
	}
	nowStr := db.FormatTime(s.clock.Now())

	var rows []sqlcgen.Session
	if strings.TrimSpace(rawCursor) == "" {
		rows, err = s.store.Queries().ListActiveSessionsFirstPage(ctx, sqlcgen.ListActiveSessionsFirstPageParams{
			UserID:            userID,
			IdleExpiresAt:     nowStr,
			AbsoluteExpiresAt: nowStr,
			Limit:             int64(normLimit + 1),
		})
	} else {
		cur, cerr := pagination.DecodeCursor(rawCursor)
		if cerr != nil {
			return pagination.Page[Session]{}, cerr
		}
		rows, err = s.store.Queries().ListActiveSessionsAfterCursor(ctx, sqlcgen.ListActiveSessionsAfterCursorParams{
			UserID:            userID,
			IdleExpiresAt:     nowStr,
			AbsoluteExpiresAt: nowStr,
			CreatedAt:         cur.Timestamp,
			CreatedAt_2:       cur.Timestamp,
			ID:                cur.ID,
			Limit:             int64(normLimit + 1),
		})
	}
	if err != nil {
		return pagination.Page[Session]{}, err
	}

	items := make([]Session, 0, len(rows))
	rawByID := make(map[string]string, len(rows))
	for _, r := range rows {
		items = append(items, sessionFromRow(r, currentSessionID))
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
	if !id.IsValid(id.PrefixSession, sessionID) {
		return ErrNotFound
	}
	nowStr := db.FormatTime(s.clock.Now())
	var families []string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
		families, err = q.DeleteOAuthFamiliesForSession(ctx, sqlcgen.DeleteOAuthFamiliesForSessionParams{SessionID: sessionID, UserID: userID})
		if err != nil {
			return err
		}
		if err := deletePushSubscriptionsForSessionTx(ctx, q, userID, sessionID); err != nil {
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
	s.disconnectCredential(sessionID)
	for _, family := range families {
		s.disconnectCredential(family)
	}
	return nil
}

// ListSecurityActivity returns keyset-paginated read-only security events from
// audit_logs scoped strictly to workspaceID.
func (s *Service) ListSecurityActivity(ctx context.Context, workspaceID, rawCursor string, limit int) (pagination.Page[SecurityActivityItem], error) {
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return pagination.Page[SecurityActivityItem]{}, err
	}

	wsNull := sql.NullString{String: workspaceID, Valid: true}
	var rows []sqlcgen.AuditLog
	if strings.TrimSpace(rawCursor) == "" {
		rows, err = s.store.Queries().ListUserSecurityActivityFirstPage(ctx, sqlcgen.ListUserSecurityActivityFirstPageParams{
			WorkspaceID: wsNull,
			Limit:       int64(normLimit + 1),
		})
	} else {
		cur, cerr := pagination.DecodeCursor(rawCursor)
		if cerr != nil {
			return pagination.Page[SecurityActivityItem]{}, cerr
		}
		rows, err = s.store.Queries().ListUserSecurityActivityAfterCursor(ctx, sqlcgen.ListUserSecurityActivityAfterCursorParams{
			WorkspaceID: wsNull,
			CreatedAt:   cur.Timestamp,
			CreatedAt_2: cur.Timestamp,
			ID:          cur.ID,
			Limit:       int64(normLimit + 1),
		})
	}
	if err != nil {
		return pagination.Page[SecurityActivityItem]{}, err
	}

	items := make([]SecurityActivityItem, 0, len(rows))
	rawByID := make(map[string]string, len(rows))
	for _, r := range rows {
		items = append(items, activityFromAuditRow(r))
		rawByID[r.ID] = r.CreatedAt
	}

	return pagination.BuildPage(items, normLimit, func(it SecurityActivityItem) pagination.Cursor {
		return pagination.Cursor{
			Timestamp: rawByID[it.ID],
			ID:        it.ID,
		}
	})
}

// PruneExpiredAuthState removes expired sessions, MFA challenges, and reset links.
func (s *Service) PruneExpiredAuthState(ctx context.Context) (int64, error) {
	nowStr := db.FormatTime(s.clock.Now())
	var total int64
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		n1, err := q.DeleteExpiredOrRevokedSessions(ctx, sqlcgen.DeleteExpiredOrRevokedSessionsParams{
			IdleExpiresAt:     nowStr,
			AbsoluteExpiresAt: nowStr,
		})
		if err != nil {
			return err
		}
		n2, err := q.DeleteExpiredMFAChallenges(ctx, nowStr)
		if err != nil {
			return err
		}
		n3, err := q.DeleteExpiredResetLinks(ctx, nowStr)
		if err != nil {
			return err
		}
		total = n1 + n2 + n3
		for _, prune := range []func(context.Context, string) (int64, error){
			q.DeleteExpiredOAuthApprovals, q.DeleteExpiredOAuthCodes, q.DeleteExpiredOAuthAccess, q.DeleteExpiredOAuthFamilies, q.DeleteExpiredOIDCFlows,
		} {
			n, err := prune(ctx, nowStr)
			if err != nil {
				return err
			}
			total += n
		}
		n, err := q.ClearOAuthRetryEnvelopes(ctx, nullStr(db.FormatTime(s.clock.Now().Add(-refreshGrace))))
		total += n
		return err
	})
	return total, err
}

func (s *Service) prepareMFAVerification(ctx context.Context, userRec userRecord, totpCode, recoveryCode string) (preparedMFA, error) {
	if strings.TrimSpace(totpCode) != "" {
		if !userRec.TOTPSecretEncrypted.Valid || userRec.TOTPSecretEncrypted.String == "" {
			return preparedMFA{}, ErrInvalidMFACode
		}
		secretBytes, derr := s.crypto.DecryptForUser(ctx, userRec.ID, userRec.ID, totpSecretPurpose, userRec.TOTPSecretEncrypted.String)
		if derr != nil {
			return preparedMFA{}, fmt.Errorf("auth: decrypt TOTP secret: %w", derr)
		}
		defer clear(secretBytes)

		step, ok := VerifyTOTPCode(string(secretBytes), totpCode, s.clock.Now())
		if !ok {
			return preparedMFA{}, ErrInvalidMFACode
		}
		if userRec.TOTPLastUsedStep.Valid && step <= userRec.TOTPLastUsedStep.Int64 {
			return preparedMFA{}, ErrInvalidMFACode
		}
		return preparedMFA{method: mfaMethodTOTP, matchedStep: step}, nil
	}

	if strings.TrimSpace(recoveryCode) != "" {
		norm := NormalizeRecoveryCode(recoveryCode)
		if norm == "" {
			return preparedMFA{}, ErrInvalidMFACode
		}
		return preparedMFA{method: mfaMethodRecoveryCode, recoveryHash: HashRecoveryCode(userRec.ID, norm)}, nil
	}

	return preparedMFA{}, ErrInvalidMFACode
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

type auditEntry struct {
	WorkspaceID string
	ActorType   string
	ActorID     string
	Action      string
	TargetType  string
	TargetID    string
	ClientIP    string
	Metadata    map[string]any
}

func (s *Service) recordAuditBestEffort(ctx context.Context, e auditEntry) {
	nowStr := db.FormatTime(s.clock.Now())
	if err := insertAuditLog(ctx, s.store.WriteQueries(), nowStr, e); err != nil {
		s.logger.WarnContext(ctx, "failed to write audit log", "action", e.Action, "error", err)
	}
}

func insertAuditLog(ctx context.Context, q *sqlcgen.Queries, nowStr string, e auditEntry) error {
	audID, err := id.New(id.PrefixAuditLog)
	if err != nil {
		return err
	}
	metaJSON := "{}"
	if len(e.Metadata) > 0 {
		if b, merr := json.Marshal(e.Metadata); merr == nil {
			metaJSON = string(b)
		}
	}
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ID:           audID,
		WorkspaceID:  nullStr(e.WorkspaceID),
		ActorType:    e.ActorType,
		ActorID:      e.ActorID,
		Action:       e.Action,
		TargetType:   nullStr(e.TargetType),
		TargetID:     nullStr(e.TargetID),
		ClientIp:     nullStr(strings.TrimSpace(e.ClientIP)),
		MetadataJson: metaJSON,
		CreatedAt:    nowStr,
	})
}

func nullStr(v string) sql.NullString {
	if v == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: v, Valid: true}
}

func hashOpaqueToken(purpose, raw string) string {
	h := sha256.New()
	h.Write([]byte("outpost:v1:"))
	h.Write([]byte(purpose))
	h.Write([]byte(":"))
	h.Write([]byte(raw))
	return hex.EncodeToString(h.Sum(nil))
}

func generateOpaqueToken(numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		return "", fmt.Errorf("auth: generate random token: %w", err)
	}
	defer clear(b)
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func newInternalID(prefix string) (string, error) {
	u, err := uuid.NewV7()
	if err != nil {
		return "", fmt.Errorf("auth: generate %s id: %w", prefix, err)
	}
	return prefix + "_" + u.String(), nil
}

func parseTimestamp(raw string) (time.Time, error) {
	if t, err := time.Parse(db.TimestampFormat, raw); err == nil {
		return t.UTC(), nil
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC(), nil
}

func sanitizeUserAgent(ua string) string {
	ua = strings.TrimSpace(ua)
	if len(ua) > 512 {
		ua = ua[:512]
	}
	return ua
}

func normalizeAndValidateEmail(raw string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(raw))
	if email == "" || len(email) > 254 {
		return "", fmt.Errorf("%w: valid email address is required", ErrValidation)
	}
	if strings.ContainsAny(email, " \t\r\n") {
		return "", fmt.Errorf("%w: email must not contain whitespace", ErrValidation)
	}
	local, domain, ok := strings.Cut(email, "@")
	if !ok || local == "" || domain == "" || strings.Contains(domain, "@") {
		return "", fmt.Errorf("%w: valid email address is required", ErrValidation)
	}
	return email, nil
}

func normalizeAndValidateUsername(raw string) (string, error) {
	u := strings.ToLower(strings.TrimSpace(raw))
	if len(u) < 2 || len(u) > 64 {
		return "", fmt.Errorf("%w: username must be between 2 and 64 characters", ErrValidation)
	}
	for i := 0; i < len(u); i++ {
		c := u[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		isPunct := c == '.' || c == '_' || c == '-'
		if !isAlphaNum && !isPunct {
			return "", fmt.Errorf("%w: username may only contain lowercase letters, digits, '.', '_', or '-'", ErrValidation)
		}
		if (i == 0 || i == len(u)-1) && !isAlphaNum {
			return "", fmt.Errorf("%w: username must start and end with a letter or digit", ErrValidation)
		}
	}
	return u, nil
}

func deriveUsernameFromEmail(email string) string {
	local, _, _ := strings.Cut(email, "@")
	var b strings.Builder
	for i := 0; i < len(local) && b.Len() < 32; i++ {
		c := local[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-' {
			b.WriteByte(c)
		}
	}
	s := strings.Trim(b.String(), "._-")
	if len(s) < 2 {
		return "admin"
	}
	return s
}

func buildStorageSlug(username, userID string) string {
	var b strings.Builder
	for i := 0; i < len(username) && b.Len() < 32; i++ {
		c := username[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' {
			b.WriteByte(c)
		} else {
			b.WriteByte('-')
		}
	}
	base := strings.Trim(b.String(), "-")
	if base == "" {
		base = "user"
	}
	suffix := userID
	if len(suffix) > 8 {
		suffix = suffix[len(suffix)-8:]
	}
	return base + "-" + suffix
}

func mapSetupWriteErr(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	if strings.Contains(msg, "UNIQUE constraint failed") || strings.Contains(msg, "PRIMARY KEY constraint failed") {
		return ErrAlreadyInitialized
	}
	return err
}

type userRecord struct {
	ID                  string
	WorkspaceID         string
	Email               string
	Username            string
	DisplayName         string
	IsAdmin             bool
	Status              string
	TOTPEnabled         bool
	TOTPSecretEncrypted sql.NullString
	TOTPLastUsedStep    sql.NullInt64
	AuthGeneration      int64
	CreatedAt           string
	UpdatedAt           string
}

func (u userRecord) toPublic() User {
	createdAt, _ := parseTimestamp(u.CreatedAt)
	updatedAt, _ := parseTimestamp(u.UpdatedAt)
	return User{
		ID:          u.ID,
		WorkspaceID: u.WorkspaceID,
		Email:       u.Email,
		Username:    u.Username,
		DisplayName: u.DisplayName,
		IsAdmin:     u.IsAdmin,
		Status:      u.Status,
		TOTPEnabled: u.TOTPEnabled,
		CreatedAt:   createdAt,
		UpdatedAt:   updatedAt,
	}
}

func userRecordFromByIDRow(r sqlcgen.GetUserWithWorkspaceByIDRow) userRecord {
	return userRecord{
		ID:                  r.ID,
		WorkspaceID:         r.WorkspaceID,
		Email:               r.Email,
		Username:            r.Username,
		DisplayName:         r.DisplayName,
		IsAdmin:             r.IsAdmin != 0,
		Status:              r.Status,
		TOTPEnabled:         r.TotpEnabled != 0,
		TOTPSecretEncrypted: r.TotpSecretEncrypted,
		TOTPLastUsedStep:    r.TotpLastUsedStep,
		AuthGeneration:      r.AuthGeneration,
		CreatedAt:           r.CreatedAt,
		UpdatedAt:           r.UpdatedAt,
	}
}

func userRecordFromByIdentifierRow(r sqlcgen.GetUserWithWorkspaceByIdentifierRow) userRecord {
	return userRecord{
		ID:                  r.ID,
		WorkspaceID:         r.WorkspaceID,
		Email:               r.Email,
		Username:            r.Username,
		DisplayName:         r.DisplayName,
		IsAdmin:             r.IsAdmin != 0,
		Status:              r.Status,
		TOTPEnabled:         r.TotpEnabled != 0,
		TOTPSecretEncrypted: r.TotpSecretEncrypted,
		TOTPLastUsedStep:    r.TotpLastUsedStep,
		AuthGeneration:      r.AuthGeneration,
		CreatedAt:           r.CreatedAt,
		UpdatedAt:           r.UpdatedAt,
	}
}

func userFromInsertRow(r sqlcgen.User, workspaceID string) User {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	updatedAt, _ := parseTimestamp(r.UpdatedAt)
	return User{
		ID:          r.ID,
		WorkspaceID: workspaceID,
		Email:       r.Email,
		Username:    r.Username,
		DisplayName: r.DisplayName,
		IsAdmin:     r.IsAdmin != 0,
		Status:      r.Status,
		TOTPEnabled: r.TotpEnabled != 0,
		CreatedAt:   createdAt,
		UpdatedAt:   updatedAt,
	}
}

func sessionFromRow(r sqlcgen.Session, currentSessionID string) Session {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	lastSeenAt, _ := parseTimestamp(r.LastSeenAt)
	idleExp, _ := parseTimestamp(r.IdleExpiresAt)
	absExp, _ := parseTimestamp(r.AbsoluteExpiresAt)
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
		Current:           currentSessionID != "" && r.ID == currentSessionID,
	}
}

func activityFromAuditRow(r sqlcgen.AuditLog) SecurityActivityItem {
	createdAt, _ := parseTimestamp(r.CreatedAt)
	item := SecurityActivityItem{
		ID:        r.ID,
		ActorType: r.ActorType,
		ActorID:   r.ActorID,
		Action:    r.Action,
		Metadata:  json.RawMessage(r.MetadataJson),
		CreatedAt: createdAt,
	}
	if r.TargetType.Valid {
		v := r.TargetType.String
		item.TargetType = &v
	}
	if r.TargetID.Valid {
		v := r.TargetID.String
		item.TargetID = &v
	}
	if r.ClientIp.Valid {
		v := r.ClientIp.String
		item.ClientIP = &v
	}
	if len(item.Metadata) == 0 {
		item.Metadata = json.RawMessage(`{}`)
	}
	return item
}
