package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

const (
	// KindWakeSnooze brings a snoozed conversation back to the Inbox at its
	// wake time.
	KindWakeSnooze = "mail.wake_snooze"

	wakeJobMaxAttempts = 20
)

func (s *Service) registerSnoozeJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	return mgr.Register(KindWakeSnooze, jobs.PoolIO, s.runWakeSnoozeJob)
}

// runWakeSnoozeJob wakes one snooze. The local change and the queued server
// move commit with the job's completion, so a wake runs once: a retry after
// a crash finds the snooze gone and stops.
func (s *Service) runWakeSnoozeJob(ctx context.Context, rc jobs.RunContext) error {
	var p wakeSnoozePayload
	if err := json.Unmarshal(rc.Job.Payload, &p); err != nil || p.SnoozeID == "" || p.WakeAt == "" {
		return jobs.Permanent(errors.New("invalid wake snooze payload"))
	}
	ws := rc.Job.WorkspaceID
	var run *triageRun
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		run = nil
		sn, err := q.GetMailSnooze(ctx, sqlcgen.GetMailSnoozeParams{WorkspaceID: ws, ID: p.SnoozeID})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && sn.WakeAt != p.WakeAt) {
			// Woken by hand, rescheduled, or the account is gone.
			return rc.CompleteTx(ctx, q, nil)
		}
		if err != nil {
			return err
		}
		run = s.newTriageRun(q, ws)
		if err := run.wakeThread(ctx, sn.ThreadID, sn.MailAccountID, true); err != nil {
			return err
		}
		return rc.CompleteTx(ctx, q, nil)
	})
	if err != nil {
		return err
	}
	if run != nil {
		run.publishCounts(ctx)
		if run.last.Seq != 0 && s.syncSvc != nil {
			s.syncSvc.NotifyChange(run.last)
		}
	}
	return nil
}

// wakeEarlyTx wakes, now, any snoozed conversation that newly stored
// messages joined after it was snoozed: a reply brings it back early. Mail
// stored in Sent, Drafts, Trash, Spam or Snoozed does not count.
func (s *Service) wakeEarlyTx(ctx context.Context, q *sqlcgen.Queries, ws, folderRole string, messageIDs []string, nowStr string) error {
	switch folderRole {
	case RoleSent, RoleDrafts, RoleTrash, RoleSpam, RoleSnoozed:
		return nil
	}
	if len(messageIDs) == 0 {
		return nil
	}
	for _, chunk := range chunks(messageIDs) {
		woken, err := q.ListMailSnoozesWokenByMessages(ctx, sqlcgen.ListMailSnoozesWokenByMessagesParams{WorkspaceID: ws, MessageIds: chunk})
		if err != nil {
			return err
		}
		for _, sn := range woken {
			if sn.WakeAt <= nowStr {
				continue // Already due.
			}
			if err := s.cancelWakeTx(ctx, q, sn); err != nil {
				return err
			}
			if err := q.SetMailSnoozeWakeAt(ctx, sqlcgen.SetMailSnoozeWakeAtParams{
				WakeAt: nowStr, UpdatedAt: nowStr, WorkspaceID: ws, ID: sn.ID,
			}); err != nil {
				return err
			}
			sn.WakeAt = nowStr
			if err := s.scheduleWakeTx(ctx, q, sn); err != nil {
				return err
			}
		}
	}
	return nil
}

// repointSnoozesTx moves a snooze to the conversation its own merged into.
// When both were snoozed the target's wake time stands and the other goes;
// its wake job finds nothing and ends.
func repointSnoozesTx(ctx context.Context, q *sqlcgen.Queries, ws, oldThreadID, newThreadID string) error {
	if err := q.RepointMailSnoozes(ctx, sqlcgen.RepointMailSnoozesParams{
		NewThreadID: newThreadID, WorkspaceID: ws, OldThreadID: oldThreadID,
	}); err != nil {
		return err
	}
	return q.DeleteMailSnoozeByThread(ctx, sqlcgen.DeleteMailSnoozeByThreadParams{WorkspaceID: ws, ThreadID: oldThreadID})
}
