package auth

import (
	"context"
	"errors"
	"maps"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var ErrMasterKeyBackupUnavailable = errors.New("no generated Master Key backup is pending for download")

func (s *Service) checkMasterKeyBackup(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
	if p.AuthKind != authctx.AuthKindSession {
		return ErrAdminRequired
	}
	if err := s.AuthorizeMutation(ctx, q, p, true, false); err != nil {
		return err
	}
	notice, err := s.crypto.MasterKeyBackupNoticeTx(ctx, q)
	if err != nil {
		return err
	}
	if !notice.ShowWarning || !s.crypto.Ring().GeneratedBackupAvailable() {
		return ErrMasterKeyBackupUnavailable
	}
	return nil
}

func (s *Service) CheckMasterKeyBackup(ctx context.Context, p *authctx.Principal) error {
	return s.checkMasterKeyBackup(ctx, s.store.Queries(), p)
}

// GrantMasterKeyDownload follows successful download-specific verification.
// Grants live only alongside the active key ring and disappear on restart.
func (s *Service) GrantMasterKeyDownload(p *authctx.Principal, expires time.Time) {
	s.masterKeyDownloadsMu.Lock()
	defer s.masterKeyDownloadsMu.Unlock()
	if s.masterKeyDownloads == nil {
		s.masterKeyDownloads = make(map[string]time.Time)
	}
	now := s.clock.Now()
	maps.DeleteFunc(s.masterKeyDownloads, func(_ string, until time.Time) bool { return !now.Before(until) })
	s.masterKeyDownloads[p.TokenID] = expires
}

// MasterKeyDownload checks the grant and, for actual downloads, audits the
// export in the same transaction that checks pending backup and session state.
func (s *Service) MasterKeyDownload(ctx context.Context, p *authctx.Principal, clientIP string, export bool) ([]byte, error) {
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.checkMasterKeyBackup(ctx, q, p); err != nil {
			return err
		}
		s.masterKeyDownloadsMu.Lock()
		expires := s.masterKeyDownloads[p.TokenID]
		s.masterKeyDownloadsMu.Unlock()
		now := s.clock.Now()
		if !now.Before(expires) {
			return ErrStepUpRequired
		}
		if !export {
			return nil
		}
		return insertAuditLog(ctx, q, db.FormatTime(now), auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
			Action: "admin.master_key_exported", TargetType: "instance", ClientIP: clientIP,
		})
	})
	if err != nil || !export {
		return nil, err
	}
	return s.crypto.Ring().GeneratedBackup(), nil
}

func (s *Service) GeneratedMasterKeyDownloadAvailable() bool {
	return s.crypto.Ring().GeneratedBackupAvailable()
}

func (s *Service) MasterKeyBackupNotice(ctx context.Context) (crypto.MasterKeyBackupNotice, error) {
	return s.crypto.MasterKeyBackupNotice(ctx)
}

func (s *Service) ConfirmMasterKeyBackup(ctx context.Context, p *authctx.Principal, clientIP string) (crypto.MasterKeyBackupNotice, error) {
	var notice crypto.MasterKeyBackupNotice
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		var err error
		notice, err = s.crypto.ConfirmMasterKeyBackupTx(ctx, q)
		if err != nil || !notice.Confirmed {
			return err
		}
		return insertAuditLog(ctx, q, db.FormatTime(s.clock.Now()), auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
			Action: "admin.master_key_backup_confirmed", TargetType: "instance", ClientIP: clientIP,
		})
	})
	return notice, err
}
