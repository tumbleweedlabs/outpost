package crypto

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

const recoveryGuidance = "if the original Master Key is permanently lost, stop Outpost and see 'outpost keys reset-unreadable --help'"

// RecoveryResult contains the redacted counts recorded for a successful reset.
type RecoveryResult struct {
	DEKs             int   `json:"deks"`
	TOTP             int64 `json:"totp_enrollments"`
	AppPasswords     int64 `json:"app_passwords"`
	OIDCClientSecret bool  `json:"oidc_client_secret_removed"`
}

// ResetUnreadableOffline removes unreadable wrapped DEKs and their dependent
// ciphertext in one transaction. The caller must hold the data directory lock.
// A nil ring means no Master Key material is available.
func ResetUnreadableOffline(ctx context.Context, store *db.Store, ring *KeyRing) (RecoveryResult, error) {
	var result RecoveryResult
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListEncryptionKeys(ctx)
		if err != nil {
			return err
		}
		now := db.FormatTime(time.Now())
		readableKeyIDs := make(map[string]bool)
		failedKeyIDs := make(map[string]bool)
		for _, row := range rows {
			if ring != nil {
				dek, err := unwrapDEK(ring, row)
				if err == nil {
					clear(dek)
					readableKeyIDs[row.KeyID] = true
					continue
				}
				if errors.Is(err, ErrDecryptFailed) {
					failedKeyIDs[row.KeyID] = true
				}
			}

			if row.OwnerID == InstanceOwnerID {
				removed, err := q.ClearStoredOIDCClientSecret(ctx)
				if err != nil {
					return err
				}
				result.OIDCClientSecret = removed > 0
				if err := q.DeleteOIDCLogoutHints(ctx); err != nil {
					return err
				}
				if err := q.ClearAllOAuthRetryEnvelopes(ctx); err != nil {
					return err
				}
			} else {
				n, err := resetUserCiphertext(ctx, q, row.OwnerID, now)
				if err != nil {
					return err
				}
				result.TOTP += n
			}
			if err := q.DeleteEncryptionKey(ctx, row.OwnerID); err != nil {
				return err
			}
			result.DEKs++
		}

		availableKeyIDs := make(map[string]bool)
		if ring != nil {
			for _, keyID := range ring.KeyIDs() {
				// A replacement can reuse a key ID. A successfully unwrapped
				// DEK distinguishes a surviving key from an isolated bad wrap.
				availableKeyIDs[keyID] = !failedKeyIDs[keyID] || readableKeyIDs[keyID]
			}
		}
		appPasswordKeyIDs, err := q.ListAppPasswordKeyIDs(ctx)
		if err != nil {
			return err
		}
		for _, keyID := range appPasswordKeyIDs {
			if availableKeyIDs[keyID] {
				continue
			}
			n, err := q.DeleteAppPasswordsForMasterKey(ctx, keyID)
			if err != nil {
				return err
			}
			result.AppPasswords += n
		}
		if result.DEKs == 0 && result.AppPasswords == 0 {
			return nil
		}
		auditID, err := id.New(id.PrefixAuditLog)
		if err != nil {
			return err
		}
		metadata, err := json.Marshal(result)
		if err != nil {
			return err
		}
		return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
			ID: auditID, ActorType: "cli", ActorID: "cli", Action: "cli.keys_reset_unreadable",
			TargetType: sql.NullString{String: "instance", Valid: true}, MetadataJson: string(metadata), CreatedAt: now,
		})
	})
	if err != nil {
		return RecoveryResult{}, fmt.Errorf("reset unreadable credentials: %w", err)
	}
	return result, nil
}

func resetUserCiphertext(ctx context.Context, q *sqlcgen.Queries, userID, now string) (int64, error) {
	n, err := q.ResetTOTPForLostDEK(ctx, sqlcgen.ResetTOTPForLostDEKParams{ID: userID, UpdatedAt: now})
	if err != nil {
		return 0, err
	}
	if n > 0 {
		if err := q.DeleteUserRecoveryCodes(ctx, userID); err != nil {
			return 0, err
		}
		if err := q.DeleteUserMFAChallenges(ctx, userID); err != nil {
			return 0, err
		}
	}
	return n, q.InvalidateIdempotencyResponsesForUser(ctx, userID)
}

// EnsureMissingUserDEKs provisions fresh DEKs at startup for Users whose lost
// DEKs were removed offline. Existing wrapped DEKs remain in place.
func (s *Service) EnsureMissingUserDEKs(ctx context.Context) error {
	users, err := s.store.Queries().ListUsersMissingDEK(ctx)
	if err != nil || len(users) == 0 {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, userID := range users {
			if err := s.EnsureUserDEKTx(ctx, q, userID); err != nil {
				return err
			}
		}
		return nil
	})
}
