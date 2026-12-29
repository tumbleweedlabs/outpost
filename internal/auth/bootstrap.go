package auth

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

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

// IsInitialized reports whether first-run setup has completed.
func (s *Service) IsInitialized(ctx context.Context) (bool, error) {
	initialized, err := s.store.Queries().HasBootstrapRecord(ctx)
	if err != nil {
		return false, err
	}
	return initialized != 0, nil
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
		preparedSess, err = s.prepareSession(now, in.ClientIP, in.UserAgent, false)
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
	initialized, err := s.IsInitialized(ctx)
	if err != nil {
		return nil, false, err
	}
	if initialized {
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
