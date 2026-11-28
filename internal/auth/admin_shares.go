package auth

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// RevokeUserShareLinks permanently revokes all of a User's Share Links without
// reading Share Link secrets or Workspace contents.
func (s *Service) RevokeUserShareLinks(ctx context.Context, p *authctx.Principal, userID, clientIP string) error {
	var changes []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.AuthorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		user, err := findAccount(ctx, q, userID)
		if err != nil {
			return err
		}
		now := db.FormatTime(s.clock.Now())
		links, err := q.RevokeUserShareLinks(ctx, sqlcgen.RevokeUserShareLinksParams{
			RevokedAt: nullStr(now), UpdatedAt: now, UserID: user.ID, WorkspaceID: user.WorkspaceID,
		})
		if err != nil || len(links) == 0 {
			return err
		}
		changes = make([]wsync.Change, 0, len(links))
		for _, link := range links {
			change, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID: user.WorkspaceID, Pillar: "shares", ResourceType: "share_link",
				ResourceID: link.ID, ParentID: link.ItemID, Op: wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			changes = append(changes, change)
			if err := insertAuditLog(ctx, q, now, auditEntry{
				WorkspaceID: user.WorkspaceID, ActorType: "user", ActorID: p.UserID,
				Action: "share.revoked", TargetType: "share_link", TargetID: link.ID,
				Metadata: map[string]any{"reason": "admin_revoked"},
			}); err != nil {
				return err
			}
		}
		return insertAuditLog(ctx, q, now, auditEntry{
			WorkspaceID: p.WorkspaceID, ActorType: "user", ActorID: p.UserID,
			Action: "admin.user_share_links_revoked", TargetType: "user", TargetID: user.ID, ClientIP: clientIP,
			Metadata: map[string]any{"revoked_count": len(links)},
		})
	})
	if err == nil && s.onWorkspaceChange != nil {
		for _, change := range changes {
			s.onWorkspaceChange(change)
		}
	}
	return err
}
