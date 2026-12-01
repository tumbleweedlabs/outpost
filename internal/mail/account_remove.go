package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"sync"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// activeOpTracker keeps cancel functions for in-flight background operations
// per Mail Account and Workspace so removing an account or suspending/deleting
// a User interrupts active connections right away.
type activeOpTracker struct {
	mu     sync.Mutex
	nextID uint64
	byAcct map[string]map[uint64]context.CancelFunc
	byWS   map[string]map[uint64]context.CancelFunc
}

// trackAccountOp returns a child context of parent that is cancelled if
// accountID is removed or workspaceID is revoked. Call stop when finished.
func (s *Service) trackAccountOp(parent context.Context, workspaceID, accountID string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	t := &s.ops
	t.mu.Lock()
	t.nextID++
	opID := t.nextID
	if t.byAcct == nil {
		t.byAcct = make(map[string]map[uint64]context.CancelFunc)
		t.byWS = make(map[string]map[uint64]context.CancelFunc)
	}
	if accountID != "" {
		if t.byAcct[accountID] == nil {
			t.byAcct[accountID] = make(map[uint64]context.CancelFunc)
		}
		t.byAcct[accountID][opID] = cancel
	}
	if workspaceID != "" {
		if t.byWS[workspaceID] == nil {
			t.byWS[workspaceID] = make(map[uint64]context.CancelFunc)
		}
		t.byWS[workspaceID][opID] = cancel
	}
	t.mu.Unlock()
	var once sync.Once
	return ctx, func() {
		once.Do(func() {
			cancel()
			t.mu.Lock()
			if accountID != "" {
				delete(t.byAcct[accountID], opID)
				if len(t.byAcct[accountID]) == 0 {
					delete(t.byAcct, accountID)
				}
			}
			if workspaceID != "" {
				delete(t.byWS[workspaceID], opID)
				if len(t.byWS[workspaceID]) == 0 {
					delete(t.byWS, workspaceID)
				}
			}
			t.mu.Unlock()
		})
	}
}

func (s *Service) cancelAccountOps(accountID string) {
	if s == nil || accountID == "" {
		return
	}
	t := &s.ops
	t.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(t.byAcct[accountID]))
	for _, fn := range t.byAcct[accountID] {
		cancels = append(cancels, fn)
	}
	t.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
}

func (s *Service) cancelWorkspaceOps(workspaceID string) {
	if s == nil || workspaceID == "" {
		return
	}
	t := &s.ops
	t.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(t.byWS[workspaceID]))
	for _, fn := range t.byWS[workspaceID] {
		cancels = append(cancels, fn)
	}
	t.mu.Unlock()
	for _, fn := range cancels {
		fn()
	}
}

// DeleteAccount removes a Mail Account and everything it owns inside Outpost:
// cached mail, unshared blobs, FTS5 search rows, drafts and draft attachments,
// Outbox and scheduled entries, snoozes, Sending Identities, POP3 state,
// credentials and OAuth tokens/grants, and queued jobs. Active connections are
// closed immediately. Nothing is sent, moved or deleted at the mail provider.
func (s *Service) DeleteAccount(ctx context.Context, workspaceID, userID, accountID, ifMatch string) error {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return ErrAccountNotFound
	}

	var (
		change       wsync.Change
		orphanedSHAs []string
		unpinnedAny  bool
	)

	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		orphanedSHAs = orphanedSHAs[:0]
		unpinnedAny = false

		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		existing, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		}
		if err != nil {
			return err
		}
		currentETag := mailAccountETag(existing.ID, existing.Version)
		if ifMatch != "" && !etagMatches(ifMatch, currentETag) {
			return &VersionConflictError{CurrentETag: currentETag}
		}

		// Snapshot owned blob digests and queued-job targets before cascade deletes them.
		candidateBlobs, err := q.ListMailAccountBlobDigests(ctx, sqlcgen.ListMailAccountBlobDigestsParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		})
		if err != nil {
			return err
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		if err := cancelQueuedMailJobsForAccountTx(ctx, q, workspaceID, accountID, nowStr); err != nil {
			return err
		}

		// The cascade from mail_accounts removes the account's mail,
		// folders, drafts, Outbox, snoozes, identities, POP3 state and OAuth
		// grants, and its delete triggers remove the search rows and draft
		// attachments. Drafts on other accounts that saved their server copy
		// here forget that copy.
		if err := q.ClearOtherDraftsRemoteAccount(ctx, sqlcgen.ClearOtherDraftsRemoteAccountParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		}); err != nil {
			return err
		}
		if err := q.ClearOtherOutboxRemoteAccount(ctx, sqlcgen.ClearOtherOutboxRemoteAccountParams{
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
		}); err != nil {
			return err
		}

		n, err := q.DeleteMailAccount(ctx, sqlcgen.DeleteMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if err != nil {
			return err
		}
		if n == 0 {
			return ErrAccountNotFound
		}

		// Delete mail_blobs rows that no remaining account uses, and release
		// POP3 pinning on shared blobs when only IMAP accounts remain.
		for _, sha := range candidateBlobs {
			refs, err := q.CountMailBlobReferences(ctx, sqlcgen.CountMailBlobReferencesParams{
				WorkspaceID: workspaceID,
				Sha256:      sha,
			})
			if err != nil {
				return err
			}
			if refs == 0 {
				if _, err := q.DeleteMailBlobByDigest(ctx, sqlcgen.DeleteMailBlobByDigestParams{
					WorkspaceID: workspaceID,
					Sha256:      sha,
				}); err != nil {
					return err
				}
				orphanedSHAs = append(orphanedSHAs, sha)
				continue
			}
			if existing.Protocol == protocolPOP3 {
				popRefs, err := q.CountMailBlobPOP3References(ctx, sqlcgen.CountMailBlobPOP3ReferencesParams{
					WorkspaceID: workspaceID,
					Sha256:      sha,
				})
				if err != nil {
					return err
				}
				if popRefs == 0 {
					updated, err := q.SetMailBlobPinned(ctx, sqlcgen.SetMailBlobPinnedParams{
						Pinned:      0,
						WorkspaceID: workspaceID,
						Sha256:      sha,
					})
					if err != nil {
						return err
					}
					if updated > 0 {
						unpinnedAny = true
					}
				}
			}
		}

		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   accountID,
			Op:           wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		change = ch
		return nil
	})
	if err != nil {
		return err
	}

	// Stop active connections and operations immediately after the delete commits.
	s.syncDirty.Delete(accountID)
	s.cancelAccountOps(accountID)
	s.idle.stopAccount(accountID)

	if s.syncSvc != nil {
		s.syncSvc.NotifyChange(change)
	}

	// Remove unshared blob files from disk safely under the blob cache lock.
	if len(orphanedSHAs) > 0 {
		s.removeOrphanedBlobs(context.WithoutCancel(ctx), workspaceID, orphanedSHAs)
	}
	if unpinnedAny {
		s.enforceCacheLimitLogged(context.WithoutCancel(ctx), workspaceID)
	}
	return nil
}

// cancelQueuedMailJobsForAccountTx cancels every queued mail.* job belonging
// strictly to accountID so nothing runs, dials, moves or sends after removal.
func cancelQueuedMailJobsForAccountTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID, nowStr string) error {
	queued, err := q.ListQueuedMailJobsForWorkspace(ctx, sql.NullString{String: workspaceID, Valid: true})
	if err != nil || len(queued) == 0 {
		return err
	}

	draftIDs, err := q.ListMailAccountDraftIDs(ctx, sqlcgen.ListMailAccountDraftIDsParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil {
		return err
	}
	draftSet := stringSet(draftIDs)

	outboxIDs, err := q.ListMailAccountOutboxIDs(ctx, sqlcgen.ListMailAccountOutboxIDsParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil {
		return err
	}
	outboxSet := stringSet(outboxIDs)

	snoozeIDs, err := q.ListMailAccountSnoozeIDs(ctx, sqlcgen.ListMailAccountSnoozeIDsParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil {
		return err
	}
	snoozeSet := stringSet(snoozeIDs)

	msgIDs, err := q.ListMailAccountMessageIDs(ctx, sqlcgen.ListMailAccountMessageIDsParams{
		WorkspaceID: workspaceID, MailAccountID: accountID,
	})
	if err != nil {
		return err
	}
	msgSet := stringSet(msgIDs)

	for _, job := range queued {
		if !queuedJobBelongsToAccount(job, accountID, draftSet, outboxSet, snoozeSet, msgSet) {
			continue
		}
		if _, err := q.CancelQueuedJobByID(ctx, sqlcgen.CancelQueuedJobByIDParams{
			UpdatedAt:   nowStr,
			ID:          job.ID,
			WorkspaceID: sql.NullString{String: workspaceID, Valid: true},
		}); err != nil {
			return err
		}
	}
	return nil
}

func stringSet(items []string) map[string]bool {
	out := make(map[string]bool, len(items))
	for _, s := range items {
		out[s] = true
	}
	return out
}

func queuedJobBelongsToAccount(
	job sqlcgen.ListQueuedMailJobsForWorkspaceRow,
	accountID string,
	draftSet, outboxSet, snoozeSet, msgSet map[string]bool,
) bool {
	switch job.Kind {
	case KindSyncAccount, KindSyncInbox, KindCleanupDraft, KindMoveMessages, KindDeleteMessages:
		var p struct {
			AccountID string `json:"account_id"`
		}
		return json.Unmarshal([]byte(job.PayloadJson), &p) == nil && p.AccountID == accountID
	case KindSendMessage:
		var p sendMessagePayload
		return json.Unmarshal([]byte(job.PayloadJson), &p) == nil && outboxSet[p.OutboxID]
	case KindSyncDraft:
		var p syncDraftPayload
		return json.Unmarshal([]byte(job.PayloadJson), &p) == nil && draftSet[p.DraftID]
	case KindWakeSnooze:
		var p wakeSnoozePayload
		return json.Unmarshal([]byte(job.PayloadJson), &p) == nil && snoozeSet[p.SnoozeID]
	case KindStoreFlags:
		var p storeFlagsPayload
		if err := json.Unmarshal([]byte(job.PayloadJson), &p); err == nil {
			if len(p.Items) > 0 {
				for _, it := range p.Items {
					if !msgSet[it.MessageID] {
						return false
					}
				}
				return true
			}
			if p.MessageID != "" {
				return msgSet[p.MessageID]
			}
		}
		if rest, ok := strings.CutPrefix(job.DedupeKey, KindStoreFlags+":"); ok {
			if msgID, _, _ := strings.Cut(rest, ":"); msgID != "" && msgID != "batch" {
				return msgSet[msgID]
			}
		}
		return false
	default:
		return false
	}
}

// removeOrphanedBlobs deletes the files of blobs whose rows the removal
// deleted. A blob held by a reader or writer goes when the hold is released.
func (s *Service) removeOrphanedBlobs(ctx context.Context, workspaceID string, digests []string) {
	bs, err := s.BlobStore()
	if err != nil {
		s.logger.Warn("mail: could not open blob store to clean removed account blobs", "workspace_id", workspaceID, "error", err)
		return
	}
	for _, sha := range digests {
		if err := s.removeStrayBlob(ctx, bs, workspaceID, sha); err != nil {
			s.logger.Warn("mail: could not remove orphaned blob file", "workspace_id", workspaceID, "error", err)
		}
	}
}

// removeDeletedWorkspaceBlobs removes the blob folder of a Workspace whose
// rows are gone. The database cascade removed everything else it had.
func (s *Service) removeDeletedWorkspaceBlobs(workspaceID string) {
	if workspaceID == "" || s.store == nil {
		return
	}
	present, err := s.store.Queries().MailWorkspaceExists(context.Background(), workspaceID)
	if err != nil || present != 0 {
		return
	}
	bs, err := s.BlobStore()
	if err != nil {
		return
	}
	s.clearWorkspaceBlobCache(bs, workspaceID)
}
