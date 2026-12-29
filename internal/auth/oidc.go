package auth

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	OIDCStartPath         = "/api/v1/auth/oidc/start"
	OIDCCallbackPath      = "/api/v1/auth/oidc/callback"
	OIDCStateCookiePrefix = "outpost_oidc_"
	oidcFlowLifetime      = 5 * time.Minute
	oidcLogoutHintPurpose = "oidc.logout_id_token"
)

type OIDCPurpose string

const (
	OIDCLogin             OIDCPurpose = "login"
	OIDCLink              OIDCPurpose = "link"
	OIDCStepUp            OIDCPurpose = "step_up"
	OIDCMasterKeyDownload OIDCPurpose = "master_key_download"
	// OIDCTest is an Admin's test sign-in. It works before anyone else can
	// use the provider, links the Admin's provider account, and on success
	// clears the awaiting-test record and turns single sign-on on.
	OIDCTest OIDCPurpose = "admin_test"
)

// OIDCTestFailedParam is added to an Admin test sign-in's return address when
// the test fails, with a short reason: denied, conflict, provider or failed.
const OIDCTestFailedParam = "sso_error"

type OIDCStart struct {
	URL, State, BrowserToken string
	ExpiresAt                time.Time
}

type OIDCCallback struct {
	State, BrowserToken, Code, ClientIP, UserAgent string
	Principal                                      *authctx.Principal
}

type OIDCResult struct {
	RedirectTo string
	Session    *LoginResult
}

func (s *Service) BeginOIDC(ctx context.Context, purpose OIDCPurpose, p *authctx.Principal, next string) (OIDCStart, error) {
	return s.beginOIDC(ctx, purpose, p, next, false)
}

// BeginOIDCLogin starts an external OIDC sign-in flow, preserving the caller's
// sharedDevice choice server-side in oidc_flows through the provider round trip.
func (s *Service) BeginOIDCLogin(ctx context.Context, next string, sharedDevice bool) (OIDCStart, error) {
	return s.beginOIDC(ctx, OIDCLogin, nil, next, sharedDevice)
}

func (s *Service) beginOIDC(ctx context.Context, purpose OIDCPurpose, p *authctx.Principal, next string, sharedDevice bool) (OIDCStart, error) {
	cfg := s.cfgFn()
	if !oidcAvailableFor(cfg, purpose) {
		return OIDCStart{}, ErrOIDCDisabled
	}
	initialized, err := s.IsInitialized(ctx)
	if err != nil {
		return OIDCStart{}, err
	}
	if !initialized {
		return OIDCStart{}, ErrOIDCDisabled
	}
	switch purpose {
	case OIDCLogin:
	case OIDCTest:
		if p == nil || p.AuthKind != authctx.AuthKindSession {
			return OIDCStart{}, authctx.ErrUnauthenticated
		}
		// A first link needs recent verification, as linking does. An Admin
		// already linked to this issuer can only prove the same account
		// again, and may have no password to verify with while the untested
		// provider is hidden.
		_, err := s.store.Queries().FindOIDCIdentityForUser(ctx, sqlcgen.FindOIDCIdentityForUserParams{Issuer: cfg.OIDC.Issuer, UserID: p.UserID})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return OIDCStart{}, err
		}
		if err := s.AuthorizeMutation(ctx, s.store.Queries(), p, true, err != nil); err != nil {
			return OIDCStart{}, err
		}
	case OIDCLink, OIDCStepUp, OIDCMasterKeyDownload:
		if p == nil || p.AuthKind != authctx.AuthKindSession {
			return OIDCStart{}, authctx.ErrUnauthenticated
		}
		if err := s.AuthorizeMutation(ctx, s.store.Queries(), p, false, purpose == OIDCLink); err != nil {
			return OIDCStart{}, err
		}
	default:
		return OIDCStart{}, ErrOIDCFlow
	}
	if purpose == OIDCMasterKeyDownload {
		if err := s.CheckMasterKeyBackup(ctx, p); err != nil {
			return OIDCStart{}, err
		}
	}
	next, err = ValidateNextRedirect(next)
	if err != nil {
		return OIDCStart{}, err
	}
	provider, err := s.discoverOIDC(ctx, cfg.OIDC.Issuer)
	if err != nil {
		return OIDCStart{}, err
	}
	state, err := generateOpaqueToken(32)
	if err != nil {
		return OIDCStart{}, err
	}
	browserToken, err := generateOpaqueToken(32)
	if err != nil {
		return OIDCStart{}, err
	}
	nonce, err := generateOpaqueToken(32)
	if err != nil {
		return OIDCStart{}, err
	}
	verifier, err := generateOpaqueToken(32)
	if err != nil {
		return OIDCStart{}, err
	}
	expires := s.clock.Now().Add(oidcFlowLifetime)
	var sessionID sql.NullString
	if p != nil {
		sessionID = nullStr(p.TokenID)
	}
	err = s.store.WriteQueries().InsertOIDCFlow(ctx, sqlcgen.InsertOIDCFlowParams{
		StateHash: hashOpaqueToken("oidc.state", state), BrowserHash: hashOpaqueToken("oidc.browser", browserToken),
		ConfigHash: s.oidcFlowConfigHash(cfg, purpose), Nonce: nonce, Verifier: verifier,
		Purpose: string(purpose), SessionID: sessionID, NextUrl: next,
		SharedDevice: boolToInt64(purpose == OIDCLogin && sharedDevice),
		ExpiresAt:    db.FormatTime(expires),
	})
	if err != nil {
		return OIDCStart{}, err
	}
	client := provider.client(cfg, "")
	options := []oauth2.AuthCodeOption{oidc.Nonce(nonce), oauth2.S256ChallengeOption(verifier)}
	if purpose == OIDCStepUp || purpose == OIDCMasterKeyDownload || purpose == OIDCTest {
		options = append(options, oauth2.SetAuthURLParam("prompt", "login"), oauth2.SetAuthURLParam("max_age", "0"))
	}
	return OIDCStart{URL: client.AuthCodeURL(state, options...), State: state, BrowserToken: browserToken, ExpiresAt: expires}, nil
}

// FinishOIDC completes a provider round trip. A failed Admin test sign-in
// still returns a RedirectTo, back to the Admin screen with the reason, so the
// Admin is not left on an error page.
func (s *Service) FinishOIDC(ctx context.Context, input OIDCCallback) (OIDCResult, error) {
	result, purpose, next, err := s.finishOIDC(ctx, input)
	switch {
	case err != nil && purpose == OIDCTest:
		return OIDCResult{RedirectTo: oidcTestFailure(next, err)}, err
	case err != nil:
		return OIDCResult{}, err
	}
	return result, nil
}

func (s *Service) finishOIDC(ctx context.Context, input OIDCCallback) (OIDCResult, OIDCPurpose, string, error) {
	if !ValidOpaqueToken(input.State) || !ValidOpaqueToken(input.BrowserToken) {
		return OIDCResult{}, "", "", ErrOIDCFlow
	}
	flow, err := s.store.WriteQueries().TakeOIDCFlow(ctx, sqlcgen.TakeOIDCFlowParams{
		StateHash: hashOpaqueToken("oidc.state", input.State), BrowserHash: hashOpaqueToken("oidc.browser", input.BrowserToken),
		Now: db.FormatTime(s.clock.Now()),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return OIDCResult{}, "", "", ErrOIDCFlow
	}
	if err != nil {
		return OIDCResult{}, "", "", err
	}
	result, err := s.finishOIDCFlow(ctx, input, flow)
	return result, OIDCPurpose(flow.Purpose), flow.NextUrl, err
}

func (s *Service) finishOIDCFlow(ctx context.Context, input OIDCCallback, flow sqlcgen.OidcFlow) (OIDCResult, error) {
	cfg := s.cfgFn()
	purpose := OIDCPurpose(flow.Purpose)
	if input.Code == "" || !oidcAvailableFor(cfg, purpose) || flow.ConfigHash != s.oidcFlowConfigHash(cfg, purpose) {
		return OIDCResult{}, ErrOIDCFlow
	}
	p := input.Principal
	if purpose != OIDCLogin && (p == nil || p.AuthKind != authctx.AuthKindSession || p.TokenID != flow.SessionID.String) {
		return OIDCResult{}, ErrOIDCFlow
	}
	provider, err := s.discoverOIDC(ctx, cfg.OIDC.Issuer)
	if err != nil {
		return OIDCResult{}, err
	}
	token, claims, raw, err := s.exchangeOIDC(ctx, provider, cfg, input.Code, flow)
	if err != nil {
		return OIDCResult{}, err
	}
	if len(cfg.OIDC.AllowedGroups) > 0 && !oidcGroupsMatch(cfg.OIDC.AllowedGroups, claims.Groups) {
		return OIDCResult{}, ErrOIDCDisallowed
	}
	result := OIDCResult{RedirectTo: flow.NextUrl}
	now := s.clock.Now().UTC()
	var prepared *preparedSession
	var logoutHint string
	if purpose == OIDCLogin {
		prepared, err = s.prepareSession(now, input.ClientIP, input.UserAgent, flow.SharedDevice != 0)
		if err != nil {
			return OIDCResult{}, err
		}
		// An existing IdP SSO session does not establish fresh authentication.
		prepared.stepUpAt = sql.NullString{}
		if authenticatedAt := time.Unix(claims.AuthTime, 0); claims.AuthTime > 0 && !authenticatedAt.After(now) &&
			now.Sub(authenticatedAt) < StepUpWindow {
			prepared.stepUpAt = nullStr(db.FormatTime(authenticatedAt))
		}
		if provider.endSessionEndpoint != "" {
			logoutHint, err = s.crypto.EncryptForInstance(ctx, prepared.id, oidcLogoutHintPurpose, []byte(raw))
			if err != nil {
				return OIDCResult{}, err
			}
		}
	}
	err = s.withSettingsLock(func() error {
		if flow.ConfigHash != s.oidcFlowConfigHash(s.cfgFn(), purpose) {
			return ErrOIDCFlow
		}
		if purpose == OIDCTest {
			if err := oidcFreshAuthentication(flow, claims, now); err != nil {
				return err
			}
			return s.finishOIDCTest(ctx, p, token, claims, input.ClientIP, now)
		}
		var adminRevokedWorkspace string
		txErr := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			switch purpose {
			case OIDCLink:
				if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
					return err
				}
				return bindOIDCIdentity(ctx, q, p.UserID, p.WorkspaceID, token.Issuer, token.Subject, input.ClientIP, now)
			case OIDCStepUp, OIDCMasterKeyDownload:
				if purpose == OIDCMasterKeyDownload {
					if err := s.checkMasterKeyBackup(ctx, q, p); err != nil {
						return err
					}
				}
				revoked, err := s.finishOIDCStepUp(ctx, q, cfg, p, flow, token, claims, input.ClientIP)
				if err == nil && revoked {
					adminRevokedWorkspace = p.WorkspaceID
				}
				return err
			case OIDCLogin:
				user, revoked, err := s.resolveOIDCUser(ctx, q, cfg, token, claims, input.ClientIP, now)
				if err != nil {
					return err
				}
				if revoked {
					adminRevokedWorkspace = user.WorkspaceID
				}
				session, err := createSessionInTx(ctx, q, user.ID, user.WorkspaceID, prepared)
				if err != nil {
					return err
				}
				if logoutHint != "" {
					if err := q.InsertOIDCSession(ctx, sqlcgen.InsertOIDCSessionParams{
						SessionID: session.ID, ConfigHash: oidcProviderHash(cfg),
						EndSessionEndpoint: provider.endSessionEndpoint, IDTokenEnvelope: logoutHint,
					}); err != nil {
						return err
					}
				}
				profile := user.toPublic()
				result.Session = &LoginResult{User: &profile, Session: &session, SessionToken: prepared.rawToken,
					SessionExpires: prepared.absExp, RedirectTo: flow.NextUrl}
				meta := map[string]any{"method": "oidc"}
				if prepared.sharedDevice {
					meta["shared_device"] = true
				}
				return insertAuditLog(ctx, q, prepared.nowStr, auditEntry{
					WorkspaceID: user.WorkspaceID, ActorType: "user", ActorID: user.ID, ClientIP: input.ClientIP,
					Action: "auth.login", TargetType: "session", TargetID: session.ID, Metadata: meta,
				})
			default:
				return ErrOIDCFlow
			}
		})
		if txErr == nil && adminRevokedWorkspace != "" {
			s.disconnectAdmin(adminRevokedWorkspace)
		}
		if txErr == nil && purpose == OIDCMasterKeyDownload {
			verifiedAt := time.Unix(claims.AuthTime, 0)
			if verifiedAt.After(now) {
				verifiedAt = now
			}
			s.GrantMasterKeyDownload(p, verifiedAt.Add(StepUpWindow))
		}
		return txErr
	})
	return result, err
}

// An in-flight download verification is also bound to the key active at start.
func (s *Service) oidcFlowConfigHash(cfg *config.Config, purpose OIDCPurpose) string {
	hash := oidcConfigHash(cfg)
	if purpose == OIDCMasterKeyDownload {
		return hashOpaqueToken("oidc.master_key_download", hash+":"+s.crypto.Ring().PrimaryFingerprint())
	}
	return hash
}

func (s *Service) finishOIDCStepUp(ctx context.Context, q *sqlcgen.Queries, cfg *config.Config, p *authctx.Principal,
	flow sqlcgen.OidcFlow, token *oidc.IDToken, claims oidcClaims, clientIP string) (bool, error) {
	now := s.clock.Now()
	if err := oidcFreshAuthentication(flow, claims, now); err != nil {
		return false, err
	}
	if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
		return false, err
	}
	identity, err := q.FindOIDCIdentity(ctx, sqlcgen.FindOIDCIdentityParams{Issuer: token.Issuer, Subject: token.Subject})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && identity.UserID != p.UserID) {
		return false, ErrOIDCUnlinked
	}
	if err != nil {
		return false, err
	}
	user, err := findAccount(ctx, q, p.UserID)
	if err != nil {
		return false, err
	}
	revoked, err := syncOIDCAdmin(ctx, q, cfg, &user, claims.Groups, clientIP, now)
	if err != nil {
		return false, err
	}
	authenticatedAt := time.Unix(claims.AuthTime, 0)
	if authenticatedAt.After(now) {
		authenticatedAt = now
	}
	nowStr := db.FormatTime(now)
	if err := q.UpdateSessionStepUp(ctx, sqlcgen.UpdateSessionStepUpParams{ID: p.TokenID, StepUpAt: nullStr(db.FormatTime(authenticatedAt))}); err != nil {
		return false, err
	}
	err = insertAuditLog(ctx, q, nowStr, auditEntry{
		WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
		Action: "auth.step_up", TargetType: "session", TargetID: p.TokenID, Metadata: map[string]any{"method": "oidc"},
	})
	return revoked, err
}

func (s *Service) resolveOIDCUser(ctx context.Context, q *sqlcgen.Queries, cfg *config.Config,
	token *oidc.IDToken, claims oidcClaims, clientIP string, now time.Time) (userRecord, bool, error) {
	identity, err := q.FindOIDCIdentity(ctx, sqlcgen.FindOIDCIdentityParams{Issuer: token.Issuer, Subject: token.Subject})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return userRecord{}, false, err
	}
	userID := identity.UserID
	if userID == "" {
		userID, err = s.bindUnrecognizedOIDCUser(ctx, q, cfg, token, claims, clientIP, now)
		if err != nil {
			return userRecord{}, false, err
		}
	}
	user, err := findAccount(ctx, q, userID)
	if err != nil {
		return userRecord{}, false, err
	}
	if user.Status != "active" {
		return userRecord{}, false, ErrUserSuspended
	}
	revoked, err := syncOIDCAdmin(ctx, q, cfg, &user, claims.Groups, clientIP, now)
	return user, revoked, err
}

func (s *Service) bindUnrecognizedOIDCUser(ctx context.Context, q *sqlcgen.Queries, cfg *config.Config,
	token *oidc.IDToken, claims oidcClaims, clientIP string, now time.Time) (string, error) {
	if (!cfg.OIDC.AutoLinkEmail && !cfg.OIDC.JITProvisioning) || claims.EmailVerified == nil || !*claims.EmailVerified {
		return "", ErrOIDCUnlinked
	}
	email, err := normalizeAndValidateEmail(claims.Email)
	if err != nil {
		return "", ErrOIDCUnlinked
	}
	existingID, err := q.FindUserIDByEmail(ctx, email)
	var userID, workspaceID string
	switch {
	case err == nil:
		if !cfg.OIDC.AutoLinkEmail {
			return "", ErrOIDCUnlinked
		}
		user, err := findAccount(ctx, q, existingID)
		if err != nil {
			return "", err
		}
		if user.Status != "active" {
			return "", ErrUserSuspended
		}
		userID, workspaceID = user.ID, user.WorkspaceID
	case errors.Is(err, sql.ErrNoRows):
		if !cfg.OIDC.JITProvisioning {
			return "", ErrOIDCUnlinked
		}
		name := strings.TrimSpace(claims.Name)
		if len(name) > 128 {
			name = ""
		}
		user, err := s.insertAccount(ctx, q, preparedAccount{email: email, displayName: name}, db.FormatTime(now))
		if errors.Is(err, ErrAlreadyExists) {
			// Different verified addresses may share the same username stem.
			suffix, genErr := newInternalID("oidc")
			if genErr != nil {
				return "", genErr
			}
			user, err = s.insertAccount(ctx, q, preparedAccount{email: email, displayName: name, username: suffix}, db.FormatTime(now))
		}
		if err != nil {
			return "", err
		}
		userID, workspaceID = user.ID, user.WorkspaceID
		if err := insertAuditLog(ctx, q, db.FormatTime(now), auditEntry{
			WorkspaceID: workspaceID, ActorType: "user", ActorID: userID, ClientIP: clientIP,
			Action: "auth.oidc_provisioned", TargetType: "user", TargetID: userID,
		}); err != nil {
			return "", err
		}
	default:
		return "", err
	}
	return userID, bindOIDCIdentity(ctx, q, userID, workspaceID, token.Issuer, token.Subject, clientIP, now)
}

func bindOIDCIdentity(ctx context.Context, q *sqlcgen.Queries, userID, workspaceID, issuer, subject, clientIP string, now time.Time) error {
	identity, err := q.FindOIDCIdentity(ctx, sqlcgen.FindOIDCIdentityParams{Issuer: issuer, Subject: subject})
	if err == nil {
		if identity.UserID == userID {
			return nil
		}
		return ErrOIDCConflict
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	_, err = q.FindOIDCIdentityForUser(ctx, sqlcgen.FindOIDCIdentityForUserParams{Issuer: issuer, UserID: userID})
	if err == nil {
		return ErrOIDCConflict
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err := q.InsertOIDCIdentity(ctx, sqlcgen.InsertOIDCIdentityParams{Issuer: issuer, Subject: subject, UserID: userID}); err != nil {
		return err
	}
	return insertAuditLog(ctx, q, db.FormatTime(now), auditEntry{
		WorkspaceID: workspaceID, ActorType: "user", ActorID: userID, ClientIP: clientIP,
		Action: "auth.oidc_linked", TargetType: "user", TargetID: userID,
	})
}

func oidcGroupsMatch(configured, actual []string) bool {
	for _, group := range configured {
		if slices.Contains(actual, group) {
			return true
		}
	}
	return false
}

func syncOIDCAdmin(ctx context.Context, q *sqlcgen.Queries, cfg *config.Config, user *userRecord, groups []string, clientIP string, now time.Time) (bool, error) {
	if !cfg.OIDC.SyncAdminGroups {
		return false, nil
	}
	admin := oidcGroupsMatch(cfg.OIDC.AdminGroups, groups)
	if user.IsAdmin == admin {
		return false, nil
	}
	if !admin {
		if err := protectLastAdmin(ctx, q, *user); err != nil {
			return false, err
		}
	}
	var flag int64
	if admin {
		flag = 1
	}
	at := db.FormatTime(now)
	if err := q.UpdateOIDCAdmin(ctx, sqlcgen.UpdateOIDCAdminParams{ID: user.ID, IsAdmin: flag, UpdatedAt: at}); err != nil {
		return false, err
	}
	revoked := user.IsAdmin && !admin
	user.IsAdmin, user.UpdatedAt = admin, at
	err := insertAuditLog(ctx, q, at, auditEntry{
		WorkspaceID: user.WorkspaceID, ActorType: "user", ActorID: user.ID, ClientIP: clientIP,
		Action: "auth.oidc_admin_synced", TargetType: "user", TargetID: user.ID, Metadata: map[string]any{"is_admin": admin},
	})
	return revoked, err
}

type OIDCIdentity struct {
	Issuer  string `json:"issuer"`
	Subject string `json:"subject"`
}

func (s *Service) OIDCIdentities(ctx context.Context, p *authctx.Principal) ([]OIDCIdentity, error) {
	if p.AuthKind != authctx.AuthKindSession {
		return nil, authctx.ErrUnauthenticated
	}
	rows, err := s.store.Queries().ListOIDCIdentitiesForUser(ctx, p.UserID)
	if err != nil {
		return nil, err
	}
	out := make([]OIDCIdentity, 0, len(rows))
	for _, row := range rows {
		out = append(out, OIDCIdentity{Issuer: row.Issuer, Subject: row.Subject})
	}
	return out, nil
}

func (s *Service) UnlinkOIDC(ctx context.Context, p *authctx.Principal, issuer, clientIP string) error {
	if p.AuthKind != authctx.AuthKindSession {
		return authctx.ErrUnauthenticated
	}
	return s.withSettingsLock(func() error {
		cfg := s.cfgFn()
		if issuer == "" {
			issuer = cfg.OIDC.Issuer
		}
		return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := s.AuthorizeMutation(ctx, q, p, false, true); err != nil {
				return err
			}
			user, err := q.GetUserWithWorkspaceByID(ctx, p.UserID)
			if err != nil {
				return err
			}
			if issuer == cfg.OIDC.Issuer && (!cfg.BuiltInLoginEnabled() || !user.PasswordHash.Valid || user.PasswordHash.String == "") {
				return ErrOIDCUnlinkLast
			}
			n, err := q.DeleteOIDCIdentity(ctx, sqlcgen.DeleteOIDCIdentityParams{Issuer: issuer, UserID: p.UserID})
			if err != nil {
				return err
			}
			if n == 0 {
				return ErrNotFound
			}
			return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), auditEntry{
				WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
				Action: "auth.oidc_unlinked", TargetType: "user", TargetID: p.UserID,
			})
		})
	})
}

func (s *Service) OIDCLogoutURL(ctx context.Context, sessionID string) string {
	cfg := s.cfgFn()
	if !cfg.OIDCEnabled() || !cfg.OIDC.RPInitiatedLogout {
		return ""
	}
	row, err := s.store.Queries().GetOIDCSession(ctx, sessionID)
	if err != nil || row.ConfigHash != oidcProviderHash(cfg) {
		return ""
	}
	hint, err := s.crypto.DecryptForInstance(ctx, sessionID, oidcLogoutHintPurpose, row.IDTokenEnvelope)
	if err != nil || !validOIDCEndpoint(row.EndSessionEndpoint) {
		return ""
	}
	destination, _ := url.Parse(row.EndSessionEndpoint)
	query := destination.Query()
	query.Set("id_token_hint", string(hint))
	query.Set("post_logout_redirect_uri", cfg.PublicURL+"/login")
	destination.RawQuery = query.Encode()
	return destination.String()
}

// oidcAvailableFor reports whether a flow for purpose may run: an Admin test
// needs only a named provider, everything else needs single sign-on on.
func oidcAvailableFor(cfg *config.Config, purpose OIDCPurpose) bool {
	if purpose == OIDCTest {
		return cfg.OIDCConfigured()
	}
	return cfg.OIDCEnabled()
}

// finishOIDCTest links the Admin's provider account, deletes the awaiting-test
// record and, when single sign-on was off, turns it on alongside passwords.
// The caller holds the operational settings lock.
func (s *Service) finishOIDCTest(ctx context.Context, p *authctx.Principal, token *oidc.IDToken, claims oidcClaims, clientIP string, now time.Time) error {
	current := s.cfgFn()
	// With Admin groups synced, a real sign-in outside them would take the
	// Admin's role away, so the test fails instead of passing.
	if current.OIDC.SyncAdminGroups && !oidcGroupsMatch(current.OIDC.AdminGroups, claims.Groups) {
		return ErrOIDCDisallowed
	}
	changes := map[string]string{}
	if mode, _ := current.Setting("auth.login_mode"); current.AuthLoginMode == "built_in" && !mode.Locked {
		changes["auth.login_mode"] = "hybrid"
	}
	next, err := current.WithOperationalSettings(changes)
	if err != nil {
		return err
	}
	next = next.WithOIDCAwaitingTest(false)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, false); err != nil {
			return err
		}
		if err := bindOIDCIdentity(ctx, q, p.UserID, p.WorkspaceID, token.Issuer, token.Subject, clientIP, now); err != nil {
			return err
		}
		nowStr := db.FormatTime(now)
		if err := q.DeleteSetting(ctx, config.OIDCAwaitingTestKey); err != nil {
			return err
		}
		for key, value := range changes {
			if err := q.UpsertSetting(ctx, sqlcgen.UpsertSettingParams{Key: key, Value: value, UpdatedAt: nowStr}); err != nil {
				return err
			}
		}
		return insertAuditLog(ctx, q, nowStr, auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, ClientIP: clientIP,
			Action: "admin.oidc_tested", TargetType: "instance", Metadata: map[string]any{"turned_on": len(changes) > 0},
		})
	})
	if err != nil {
		return err
	}
	if s.applyConfig != nil {
		s.applyConfig(next)
	}
	return nil
}

// oidcFreshAuthentication checks that the provider signed the person in
// during this flow (auth_time), not from an older provider session that
// ignored prompt=login and max_age=0.
func oidcFreshAuthentication(flow sqlcgen.OidcFlow, claims oidcClaims, now time.Time) error {
	expires, err := parseTimestamp(flow.ExpiresAt)
	if err != nil {
		return err
	}
	authenticatedAt := time.Unix(claims.AuthTime, 0)
	if authenticatedAt.Before(expires.Add(-oidcFlowLifetime).Truncate(time.Second)) || authenticatedAt.After(now.Add(10*time.Second)) ||
		now.Sub(authenticatedAt) >= StepUpWindow {
		return ErrOIDCIdentity
	}
	return nil
}

// oidcTestFailure is where a failed Admin test sign-in returns: its own
// return address with a short reason the Admin screen explains.
func oidcTestFailure(next string, err error) string {
	reason := "failed"
	switch {
	case errors.Is(err, ErrOIDCDisallowed):
		reason = "denied"
	case errors.Is(err, ErrOIDCConflict):
		reason = "conflict"
	case errors.Is(err, ErrOIDCProvider), errors.Is(err, ErrOIDCIdentity):
		reason = "provider"
	}
	u, parseErr := url.Parse(next)
	if parseErr != nil || next == "" {
		u = &url.URL{Path: "/admin/sign-in"}
	}
	query := u.Query()
	if query.Get("sso") == "" {
		// The Admin screen explains a result only when sso names the step.
		query.Set("sso", "tested")
	}
	query.Set(OIDCTestFailedParam, reason)
	u.RawQuery = query.Encode()
	return u.String()
}

func oidcProviderHash(cfg *config.Config) string {
	return hashOpaqueToken("oidc.provider", cfg.OIDC.Issuer+"\x00"+cfg.OIDC.ClientID)
}

func oidcConfigHash(cfg *config.Config) string {
	data, _ := json.Marshal(cfg.OIDC)
	return hashOpaqueToken("oidc.config", cfg.AuthLoginMode+"\x00"+cfg.PublicURL+"\x00"+string(data))
}
