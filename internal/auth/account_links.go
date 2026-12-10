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
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type ResetKind string

type ResetSource string

const (
	ResetPassword               ResetKind   = "password"
	ResetTOTP                   ResetKind   = "totp"
	ResetSourceAdmin            ResetSource = "admin"
	ResetSourceSelf             ResetSource = "self"
	ResetEmailSourceAdmin                   = "admin_reset"
	ResetEmailSourceSelf                    = string(ResetSourceSelf)
	PasswordResetRequestMessage             = "If an active account with a local password matches that address, we sent a password reset link."
	inviteTTL                               = 72 * time.Hour
	resetTTL                                = time.Hour
)

// The audit codes for reset links, spelled out so the audit label test sees them.
var (
	auditResetIssuedAction = map[ResetKind]string{
		ResetPassword: "admin.password_reset_issued",
		ResetTOTP:     "admin.totp_reset_issued",
	}
	auditResetRedeemedAction = map[ResetKind]string{
		ResetPassword: "auth.password_reset",
		ResetTOTP:     "auth.totp_reset",
	}
)

type EmailDeliveryStatus string

const (
	EmailDeliveryQueued        EmailDeliveryStatus = "queued"
	EmailDeliverySkipped       EmailDeliveryStatus = "skipped"
	EmailDeliveryNotConfigured EmailDeliveryStatus = "not_configured"
)

type EmailDelivery struct {
	Status EmailDeliveryStatus `json:"status" enum:"queued,skipped,not_configured" doc:"Whether Outpost queued an email for this link."`
}

type InviteEmailRequest struct {
	InviteID       string
	WorkspaceID    string
	RecipientEmail string
	LinkURL        string
	ExpiresAt      time.Time
	Source         string
}

type ResetLinkEmailRequest struct {
	ResetLinkID    string
	Kind           ResetKind
	UserID         string
	WorkspaceID    string
	RecipientEmail string
	LinkURL        string
	ExpiresAt      time.Time
	Source         string
}

type Invite struct {
	ID        string     `json:"id"`
	Email     string     `json:"email"`
	Status    string     `json:"status" enum:"pending,expired,used,revoked"`
	CreatedAt time.Time  `json:"created_at"`
	ExpiresAt time.Time  `json:"expires_at"`
	UsedAt    *time.Time `json:"used_at"`
	RevokedAt *time.Time `json:"revoked_at"`
}

type CreatedInvite struct {
	Invite
	URL           string        `json:"url"`
	EmailDelivery EmailDelivery `json:"email_delivery"`
}

type ResetLink struct {
	ID            string        `json:"id"`
	Kind          ResetKind     `json:"kind" enum:"password,totp"`
	URL           string        `json:"url"`
	ExpiresAt     time.Time     `json:"expires_at"`
	EmailDelivery EmailDelivery `json:"email_delivery"`
}

func (s *Service) resolveEmailDelivery(sendEmail *bool) (EmailDeliveryStatus, AccountEmailQueue) {
	if sendEmail != nil && !*sendEmail {
		return EmailDeliverySkipped, nil
	}
	queue := s.emailQueue()
	if queue == nil || !queue.SMTPConfigured() {
		return EmailDeliveryNotConfigured, nil
	}
	return EmailDeliveryQueued, queue
}

func (s *Service) CreateInviteTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, email string, sendEmail *bool, clientIP string) (CreatedInvite, error) {
	var out CreatedInvite
	email, err := normalizeAndValidateEmail(email)
	if err != nil {
		return out, err
	}
	identifier := sqlcgen.GetUserWithWorkspaceByIdentifierParams{Email: email, Username: email}
	if _, err := q.GetUserWithWorkspaceByIdentifier(ctx, identifier); !errors.Is(err, sql.ErrNoRows) {
		if err == nil {
			return out, ErrAlreadyExists
		}
		return out, err
	}
	inviteID, err := id.New(id.PrefixInvite)
	if err != nil {
		return out, err
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	now := s.clock.Now().UTC()
	expiresAt := now.Add(inviteTTL)
	row, err := q.InsertInvite(ctx, sqlcgen.InsertInviteParams{
		ID: inviteID, Email: email, TokenHash: hashOpaqueToken("invite", token),
		CreatedAt: db.FormatTime(now), ExpiresAt: db.FormatTime(expiresAt),
	})
	if err != nil {
		return out, err
	}
	if err := insertAuditLog(ctx, q, db.FormatTime(now), inviteAudit(p, row.ID, "admin.invite_created", clientIP)); err != nil {
		return out, err
	}
	linkURL := s.accountLink(token, "invite")
	deliveryStatus, queue := s.resolveEmailDelivery(sendEmail)
	if deliveryStatus == EmailDeliveryQueued {
		if err := queue.EnqueueInviteEmailTx(ctx, q, InviteEmailRequest{
			InviteID:       row.ID,
			WorkspaceID:    p.WorkspaceID,
			RecipientEmail: row.Email,
			LinkURL:        linkURL,
			ExpiresAt:      expiresAt,
			Source:         "create",
		}); err != nil {
			return out, err
		}
	}
	return CreatedInvite{
		Invite:        inviteView(row, now),
		URL:           linkURL,
		EmailDelivery: EmailDelivery{Status: deliveryStatus},
	}, nil
}

func (s *Service) RenewInviteTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, inviteID string, sendEmail *bool, clientIP string) (CreatedInvite, error) {
	var out CreatedInvite
	existing, err := q.GetInviteByID(ctx, inviteID)
	if errors.Is(err, sql.ErrNoRows) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	now := s.clock.Now().UTC()
	existingView := inviteView(existing, now)
	if existingView.Status != "pending" && existingView.Status != "expired" {
		return out, ErrInviteNotRenewable
	}
	identifier := sqlcgen.GetUserWithWorkspaceByIdentifierParams{Email: existing.Email, Username: existing.Email}
	if _, err := q.GetUserWithWorkspaceByIdentifier(ctx, identifier); !errors.Is(err, sql.ErrNoRows) {
		if err == nil {
			return out, ErrAlreadyExists
		}
		return out, err
	}
	if existingView.Status == "pending" {
		n, err := q.RevokeInvite(ctx, sqlcgen.RevokeInviteParams{
			ID:        existing.ID,
			RevokedAt: nullStr(db.FormatTime(now)),
		})
		if err != nil {
			return out, err
		}
		if n == 0 {
			return out, ErrInviteNotRenewable
		}
	} else {
		pending, err := q.HasPendingInviteForEmail(ctx, sqlcgen.HasPendingInviteForEmailParams{
			Email:     existing.Email,
			ExpiresAt: db.FormatTime(now),
		})
		if err != nil {
			return out, err
		}
		if pending > 0 {
			return out, ErrInviteNotRenewable
		}
	}
	newID, err := id.New(id.PrefixInvite)
	if err != nil {
		return out, err
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	expiresAt := now.Add(inviteTTL)
	row, err := q.InsertInvite(ctx, sqlcgen.InsertInviteParams{
		ID: newID, Email: existing.Email, TokenHash: hashOpaqueToken("invite", token),
		CreatedAt: db.FormatTime(now), ExpiresAt: db.FormatTime(expiresAt),
	})
	if err != nil {
		return out, err
	}
	audit := inviteAudit(p, row.ID, "admin.invite_renewed", clientIP)
	audit.Metadata = map[string]any{
		"replaced_invite_id": existing.ID,
		"previous_status":    existingView.Status,
	}
	if err := insertAuditLog(ctx, q, db.FormatTime(now), audit); err != nil {
		return out, err
	}
	linkURL := s.accountLink(token, "invite")
	deliveryStatus, queue := s.resolveEmailDelivery(sendEmail)
	if deliveryStatus == EmailDeliveryQueued {
		if err := queue.EnqueueInviteEmailTx(ctx, q, InviteEmailRequest{
			InviteID:       row.ID,
			WorkspaceID:    p.WorkspaceID,
			RecipientEmail: row.Email,
			LinkURL:        linkURL,
			ExpiresAt:      expiresAt,
			Source:         "renew",
		}); err != nil {
			return out, err
		}
	}
	return CreatedInvite{
		Invite:        inviteView(row, now),
		URL:           linkURL,
		EmailDelivery: EmailDelivery{Status: deliveryStatus},
	}, nil
}

func (s *Service) ListInvites(ctx context.Context, cursor string, limit int) (pagination.Page[Invite], error) {
	var page pagination.Page[Invite]
	position, size, err := accountPage(cursor, limit, id.PrefixInvite)
	if err != nil {
		return page, err
	}
	rows, err := s.store.Queries().ListInvites(ctx, sqlcgen.ListInvitesParams{
		BeforeTime: position.Timestamp, BeforeID: position.ID, PageSize: int64(size + 1),
	})
	if err != nil {
		return page, err
	}
	now := s.clock.Now()
	return pageViews(rows, size, func(row sqlcgen.Invite) pagination.Cursor {
		return pagination.Cursor{Timestamp: row.CreatedAt, ID: row.ID}
	}, func(row sqlcgen.Invite) Invite { return inviteView(row, now) })
}

func (s *Service) RevokeInvite(ctx context.Context, p *authctx.Principal, inviteID, clientIP string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, false); err != nil {
			return err
		}
		now := db.FormatTime(s.clock.Now())
		n, err := q.RevokeInvite(ctx, sqlcgen.RevokeInviteParams{ID: inviteID, RevokedAt: nullStr(now)})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrNotFound
		}
		return insertAuditLog(ctx, q, now, inviteAudit(p, inviteID, "admin.invite_revoked", clientIP))
	})
}

func (s *Service) RegisterUser(ctx context.Context, input NewAccount, inviteToken, clientIP string) (User, error) {
	var user User
	cfg := s.cfgFn()
	if !s.IsInitialized(ctx) || !cfg.BuiltInLoginEnabled() || (inviteToken == "" && cfg.AuthRegistrationMode != "open") {
		return user, ErrRegistrationClosed
	}
	var tokenHash string
	if inviteToken != "" {
		tokenHash = hashOpaqueToken("invite", inviteToken)
		available, err := s.store.Queries().HasUsableInvite(ctx, sqlcgen.HasUsableInviteParams{
			TokenHash: tokenHash, ExpiresAt: db.FormatTime(s.clock.Now()),
		})
		if err != nil {
			return user, err
		}
		if available == 0 {
			return user, ErrInvalidAccountLink
		}
	} else if input.Email == "" {
		return user, fmt.Errorf("%w: email is required", ErrValidation)
	}
	prepared, err := s.prepareAccount(input)
	if err != nil {
		return user, err
	}
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		initialized, err := q.HasBootstrapRecord(ctx)
		if err != nil {
			return err
		}
		loginMode, err := s.liveAuthSetting(ctx, q, "auth.login_mode")
		if err != nil {
			return err
		}
		if initialized == 0 || loginMode == "oidc_only" {
			return ErrRegistrationClosed
		}
		now := db.FormatTime(s.clock.Now())
		action := "auth.user_registered"
		if tokenHash != "" {
			invite, err := q.ConsumeInvite(ctx, sqlcgen.ConsumeInviteParams{
				UsedAt: nullStr(now), TokenHash: tokenHash, Now: now,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrInvalidAccountLink
			}
			if err != nil {
				return err
			}
			if prepared.email != "" && prepared.email != invite.Email {
				return ErrInvalidAccountLink
			}
			prepared.email = invite.Email
			action = "auth.invite_accepted"
		} else {
			registration, err := s.liveAuthSetting(ctx, q, "auth.registration_mode")
			if err != nil {
				return err
			}
			if registration != "open" {
				return ErrRegistrationClosed
			}
		}
		user, err = s.insertAccount(ctx, q, prepared, now)
		if err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, userAudit(user.ID, user, action, clientIP))
	})
	return user, err
}

func (s *Service) liveAuthSetting(ctx context.Context, q *sqlcgen.Queries, key string) (string, error) {
	setting, _ := s.cfgFn().Setting(key)
	if !setting.Locked {
		row, err := q.GetSetting(ctx, key)
		if err == nil {
			return row.Value, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return "", err
		}
	}
	return fmt.Sprint(setting.Value), nil
}

func (s *Service) CreateResetLink(ctx context.Context, p *authctx.Principal, userID string, kind ResetKind, sendEmail *bool, clientIP string) (ResetLink, error) {
	var out ResetLink
	if kind != ResetPassword && kind != ResetTOTP {
		return out, fmt.Errorf("%w: invalid reset kind", ErrValidation)
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return out, err
	}
	resetID, err := id.New(id.PrefixResetToken)
	if err != nil {
		return out, err
	}
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		user, err := findAccount(ctx, q, userID)
		if err != nil {
			return err
		}
		if user.Status != "active" {
			return ErrUserSuspended
		}
		now := s.clock.Now().UTC()
		expiry := now.Add(resetTTL)
		if err := q.InsertResetLink(ctx, sqlcgen.InsertResetLinkParams{
			ID: resetID, UserID: userID, Kind: string(kind), Source: string(ResetSourceAdmin), TokenHash: hashOpaqueToken("reset:"+string(kind), token), ExpiresAt: db.FormatTime(expiry),
		}); err != nil {
			return err
		}
		linkURL := s.accountLink(token, "reset", string(kind))
		deliveryStatus, queue := s.resolveEmailDelivery(sendEmail)
		if deliveryStatus == EmailDeliveryQueued {
			if err := queue.EnqueueResetLinkEmailTx(ctx, q, ResetLinkEmailRequest{
				ResetLinkID:    resetID,
				Kind:           kind,
				UserID:         user.ID,
				WorkspaceID:    user.WorkspaceID,
				RecipientEmail: user.Email,
				LinkURL:        linkURL,
				ExpiresAt:      expiry,
				Source:         ResetEmailSourceAdmin,
			}); err != nil {
				return err
			}
		}
		out = ResetLink{
			ID:            resetID,
			Kind:          kind,
			URL:           linkURL,
			ExpiresAt:     expiry,
			EmailDelivery: EmailDelivery{Status: deliveryStatus},
		}
		return insertAuditLog(ctx, q, db.FormatTime(now), userAudit(p.UserID, user.toPublic(), auditResetIssuedAction[kind], clientIP))
	})
	return out, err
}

func (s *Service) RequestPasswordReset(ctx context.Context, rawEmail, clientIP string) error {
	cfg := s.cfgFn()
	queue := s.emailQueue()
	if !s.IsInitialized(ctx) || cfg == nil || !cfg.BuiltInLoginEnabled() || queue == nil || !queue.SMTPConfigured() {
		return ErrPasswordResetDisabled
	}
	email, err := normalizeAndValidateEmail(rawEmail)
	if err != nil {
		return err
	}
	if allowed, retryAfter := s.resetRequestLimiter.Allow(clientIP, email); !allowed {
		return &RateLimitedError{
			RetryAfter: retryAfter,
			Message:    "too many password reset requests; please try again later",
		}
	}
	token, err := generateOpaqueToken(32)
	if err != nil {
		return err
	}
	resetID, err := id.New(id.PrefixResetToken)
	if err != nil {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		initialized, err := q.HasBootstrapRecord(ctx)
		if err != nil {
			return err
		}
		loginMode, err := s.liveAuthSetting(ctx, q, "auth.login_mode")
		if err != nil {
			return err
		}
		liveQueue := s.emailQueue()
		if initialized == 0 || loginMode == "oidc_only" || liveQueue == nil || !liveQueue.SMTPConfigured() {
			return ErrPasswordResetDisabled
		}
		row, err := q.GetUserWithWorkspaceByEmail(ctx, email)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if row.Status != "active" || !row.PasswordHash.Valid || row.PasswordHash.String == "" {
			return nil
		}
		now := s.clock.Now().UTC()
		expiry := now.Add(resetTTL)
		if err := q.InsertResetLink(ctx, sqlcgen.InsertResetLinkParams{
			ID:        resetID,
			UserID:    row.ID,
			Kind:      string(ResetPassword),
			Source:    string(ResetSourceSelf),
			TokenHash: hashOpaqueToken("reset:"+string(ResetPassword), token),
			ExpiresAt: db.FormatTime(expiry),
		}); err != nil {
			return err
		}
		linkURL := s.accountLink(token, "reset", string(ResetPassword))
		if err := liveQueue.EnqueueResetLinkEmailTx(ctx, q, ResetLinkEmailRequest{
			ResetLinkID:    resetID,
			Kind:           ResetPassword,
			UserID:         row.ID,
			WorkspaceID:    row.WorkspaceID,
			RecipientEmail: row.Email,
			LinkURL:        linkURL,
			ExpiresAt:      expiry,
			Source:         ResetEmailSourceSelf,
		}); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, db.FormatTime(now), auditEntry{
			WorkspaceID: row.WorkspaceID,
			ActorType:   "anonymous",
			ActorID:     "anonymous",
			Action:      "auth.password_reset_requested",
			TargetType:  "user",
			TargetID:    row.ID,
			ClientIP:    clientIP,
			Metadata:    map[string]any{"source": string(ResetSourceSelf)},
		})
	})
}

func (s *Service) RedeemResetLink(ctx context.Context, kind ResetKind, token, password, clientIP string) error {
	if allowed, retryAfter := s.resetRedeemLimiter.Allow(clientIP); !allowed {
		return &RateLimitedError{
			RetryAfter: retryAfter,
			Message:    "too many reset attempts; please try again later",
		}
	}
	if kind != ResetPassword && kind != ResetTOTP {
		return ErrInvalidAccountLink
	}
	hash := hashOpaqueToken("reset:"+string(kind), token)
	var passwordHash, workspaceID string
	if kind == ResetPassword {
		available, err := s.store.Queries().HasUsableResetLink(ctx, sqlcgen.HasUsableResetLinkParams{
			Kind: string(kind), TokenHash: hash, ExpiresAt: db.FormatTime(s.clock.Now()),
		})
		if err != nil {
			return err
		}
		if available == 0 {
			return ErrInvalidAccountLink
		}
		if err := ValidatePassword(password); err != nil {
			return err
		}
		passwordHash, err = HashPassword(password, s.argon2)
		if err != nil {
			return err
		}
	}
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		now := db.FormatTime(s.clock.Now())
		link, err := q.ConsumeResetLink(ctx, sqlcgen.ConsumeResetLinkParams{TokenHash: hash, Kind: string(kind), ExpiresAt: now})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrInvalidAccountLink
		}
		if err != nil {
			return err
		}
		user, err := findAccount(ctx, q, link.UserID)
		if err != nil {
			return err
		}
		if user.Status != "active" {
			return ErrInvalidAccountLink
		}
		workspaceID = user.WorkspaceID
		if err := applyAccountRecovery(ctx, q, user, kind, passwordHash, now); err != nil {
			return err
		}
		return insertAuditLog(ctx, q, now, userAudit(user.ID, user.toPublic(), auditResetRedeemedAction[kind], clientIP))
	})
	if err == nil {
		s.disconnectWorkspace(workspaceID)
	}
	return err
}

func applyAccountRecovery(ctx context.Context, q *sqlcgen.Queries, user userRecord, kind ResetKind, passwordHash, now string) error {
	switch kind {
	case ResetPassword:
		if err := q.UpdateUserPasswordHash(ctx, sqlcgen.UpdateUserPasswordHashParams{
			ID: user.ID, PasswordHash: nullStr(passwordHash), UpdatedAt: now,
		}); err != nil {
			return err
		}
	case ResetTOTP:
		if err := q.DisableUserTOTP(ctx, sqlcgen.DisableUserTOTPParams{ID: user.ID, UpdatedAt: now}); err != nil {
			return err
		}
		if err := q.DeleteUserRecoveryCodes(ctx, user.ID); err != nil {
			return err
		}
	default:
		return ErrInvalidAccountLink
	}
	return revokeAccountCredentials(ctx, q, user.ID, user.WorkspaceID, now)
}

// Put the token in the fragment so copying or opening a link does not put
// the credential in the request URL, proxy logs, or referrers.
func (s *Service) accountLink(token string, path ...string) string {
	link := s.cfgFn().ParsedPublicURL().JoinPath(path...)
	link.RawQuery, link.RawFragment = "", ""
	link.ForceQuery = false
	link.User = nil
	link.Fragment = "token=" + token
	return link.String()
}

func inviteAudit(p *authctx.Principal, inviteID, action, clientIP string) auditEntry {
	return auditEntry{WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID, TargetType: "invite", TargetID: inviteID, Action: action, ClientIP: clientIP}
}

func inviteView(row sqlcgen.Invite, now time.Time) Invite {
	created, _ := parseTimestamp(row.CreatedAt)
	expiry, _ := parseTimestamp(row.ExpiresAt)
	status := "pending"
	switch {
	case row.UsedAt.Valid:
		status = "used"
	case row.RevokedAt.Valid:
		status = "revoked"
	case !now.Before(expiry):
		status = "expired"
	}
	return Invite{ID: row.ID, Email: row.Email, Status: status, CreatedAt: created, ExpiresAt: expiry,
		UsedAt: optionalTimestamp(row.UsedAt), RevokedAt: optionalTimestamp(row.RevokedAt)}
}
