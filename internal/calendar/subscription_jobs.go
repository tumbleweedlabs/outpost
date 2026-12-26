package calendar

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// FeedKind identifies an iCalendar feed Sync Connection row.
	FeedKind = "ical_feed"
	// FeedJobKind is the durable job kind that refreshes one iCalendar feed.
	FeedJobKind = "sync.calendar_feed"
	// PollFeedsJobKind is the periodic maintenance job that enqueues due feeds.
	PollFeedsJobKind = "maintenance.poll_calendar_feeds"
	// FeedURLPurpose is the persisted AEAD encryption purpose for subscription
	// feed URLs. Must stay byte-identical across releases.
	FeedURLPurpose = "calendar_subscription_url"
)

// RegisterJobs registers all Calendar background jobs (iCalendar imports and
// feed subscription polling/refresh) on manager.
func (s *Service) RegisterJobs(manager *jobs.Manager) error {
	if manager != nil {
		manager.SetCalendarDeclinedOverrideBuilder(DeclinedOccurrenceOverrideFromTrash)
	}
	if err := s.RegisterImportJob(manager); err != nil {
		return err
	}
	return s.RegisterSubscriptionJobs(manager)
}

// RegisterSubscriptionJobs registers the iCalendar feed refresh and periodic
// polling jobs on manager.
func (s *Service) RegisterSubscriptionJobs(manager *jobs.Manager) error {
	if manager == nil {
		return errors.New("calendar: jobs manager is required")
	}
	if err := manager.Register(FeedJobKind, jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
		return s.runFeedJob(ctx, rc.Job)
	}); err != nil {
		return err
	}
	if err := manager.Register(PollFeedsJobKind, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			settings, err := q.GetSyncProviderSettings(ctx)
			if err != nil {
				return err
			}
			dueBefore := s.clock.Now().Add(-time.Duration(settings.FeedPollMinutes) * time.Minute)
			rows, err := q.ListDueCalendarSubscriptions(ctx, dueBefore.UTC().Format(db.TimestampFormat))
			if err != nil {
				return err
			}
			for _, row := range rows {
				if _, err := EnqueueFeedTx(ctx, q, manager, row.WorkspaceID, row.ID); err != nil {
					return err
				}
			}
			return nil
		})
	}); err != nil {
		return err
	}
	return manager.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        PollFeedsJobKind,
		Pool:        jobs.PoolMaintenance,
		Interval:    time.Minute,
		DedupeKey:   "periodic:" + PollFeedsJobKind,
		MaxAttempts: 1,
	})
}

// EnqueueFeedTx enqueues a feed refresh job for connectionID and links the job
// ID onto the sync_connections row inside the caller's transaction.
func EnqueueFeedTx(ctx context.Context, q *sqlcgen.Queries, manager *jobs.Manager, workspaceID, connectionID string) (jobs.Job, error) {
	payload, err := json.Marshal(connectionID)
	if err != nil {
		return jobs.Job{}, err
	}
	job, err := manager.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Kind:        FeedJobKind,
		WorkspaceID: workspaceID,
		Payload:     payload,
		DedupeKey:   FeedJobKind + ":" + connectionID,
		MaxAttempts: 1,
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return job, q.SetSyncConnectionJob(ctx, sqlcgen.SetSyncConnectionJobParams{
		ID:          connectionID,
		WorkspaceID: workspaceID,
		JobID:       sql.NullString{String: job.ID, Valid: true},
	})
}

func (s *Service) runFeedJob(ctx context.Context, job jobs.Job) error {
	var connectionID string
	if err := json.Unmarshal(job.Payload, &connectionID); err != nil {
		return jobs.Permanent(errors.New("Invalid subscription job."))
	}
	key := sqlcgen.GetCalendarSubscriptionParams{WorkspaceID: job.WorkspaceID, ID: connectionID}
	current, err := s.store.Queries().GetCalendarSubscription(ctx, key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Disconnected after enqueue.
	}
	if err != nil {
		return err
	}
	if current.UserStatus != "active" || current.SourceCipher == "" || current.JobID.String != job.ID {
		return nil
	}
	settings, err := s.store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return err
	}
	// Never hold a SQLite write transaction across network I/O.
	feed, fetchErr := s.fetchSubscription(ctx, settings, current)

	var resultErr error
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// The connection identity, job lease, account, and outbound policy must
		// still authorize this write after the potentially slow network fetch.
		fresh, err := q.GetCalendarSubscription(ctx, key)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if fresh.UserStatus != "active" || fresh.SourceCipher != current.SourceCipher || fresh.JobID.String != job.ID {
			return nil
		}
		running, err := q.GetJobByIDAndWorkspace(ctx, sqlcgen.GetJobByIDAndWorkspaceParams{
			ID:          job.ID,
			WorkspaceID: sql.NullString{String: job.WorkspaceID, Valid: true},
		})
		if err != nil {
			return err
		}
		now := s.clock.Now().UTC().Format(db.TimestampFormat)
		if running.Status != string(jobs.StatusRunning) || running.LeaseOwner.String != job.LeaseOwner || running.Attempts != job.Attempts || running.LeaseExpiresAt.String <= now {
			return jobs.ErrLeaseLost
		}
		latestSettings, err := q.GetSyncProviderSettings(ctx)
		if err != nil {
			return err
		}
		if settings.Revision != latestSettings.Revision && settings.PrivateOriginsJson != latestSettings.PrivateOriginsJson {
			fetchErr = errors.New("The Instance outbound policy changed during refresh. Try Sync now again.")
		}
		attempt := sqlcgen.FinishSyncConnectionAttemptParams{
			ID:            connectionID,
			WorkspaceID:   job.WorkspaceID,
			State:         "ready",
			LastAttemptAt: now,
			LastSuccessAt: fresh.LastSuccessAt,
		}
		var syncedItems int64
		if fetchErr != nil {
			attempt.State, attempt.Detail = "error", fetchErr.Error()
			resultErr = fetchErr
		} else {
			guarded, count, err := s.ApplySubscriptionFeedTx(ctx, q, job.WorkspaceID, fresh.CalendarID, feed)
			if err != nil {
				return err
			}
			syncedItems = count
			if guarded {
				attempt.State = "empty_guard"
				attempt.Detail = "The feed unexpectedly returned no events. Existing events were kept."
			} else {
				attempt.LastSuccessAt = now
				if err := q.UpdateSubscriptionValidators(ctx, sqlcgen.UpdateSubscriptionValidatorsParams{
					ConnectionID:     connectionID,
					ValidatorUrlHash: feed.Validators.URLHash,
					Etag:             feed.Validators.ETag,
					LastModified:     feed.Validators.LastModified,
				}); err != nil {
					return err
				}
			}
		}
		if err := q.FinishSyncConnectionAttempt(ctx, attempt); err != nil {
			return err
		}
		db.AfterCommit(ctx, func() {
			if resultErr != nil {
				s.onSyncActivity(0, 1)
			} else if syncedItems > 0 {
				s.onSyncActivity(syncedItems, 0)
			}
			s.onSyncStatus(job.WorkspaceID, connectionID, attempt.State, attempt.Detail)
		})
		return s.RecordChangeTx(ctx, q, job.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert)
	})
	if err != nil {
		return err
	}
	if resultErr != nil {
		return jobs.Permanent(resultErr)
	}
	return nil
}

func (s *Service) fetchSubscription(ctx context.Context, settings sqlcgen.SyncProviderSetting, row sqlcgen.GetCalendarSubscriptionRow) (Feed, error) {
	data, err := s.crypto.DecryptForUser(ctx, row.UserID, row.ID, FeedURLPurpose, row.SourceCipher)
	if err != nil {
		return Feed{}, errors.New("The feed URL could not be read. Disconnect and add the subscription again.")
	}
	source, err := outbound.URL(string(data))
	if err != nil {
		return Feed{}, err
	}
	policy, err := ProviderPolicy(settings, s.providerNetwork)
	if err != nil {
		return Feed{}, errors.New("The Instance outbound policy is unavailable.")
	}
	return s.feedFetcher.FetchFeed(ctx, policy, source, FeedValidators{
		URLHash:      row.ValidatorUrlHash,
		ETag:         row.Etag,
		LastModified: row.LastModified,
	})
}

// ProviderPolicy builds an outbound SSRF policy from sync provider settings.
func ProviderPolicy(row sqlcgen.SyncProviderSetting, network outbound.Network) (outbound.Policy, error) {
	policy := outbound.Policy{Network: network}
	err := json.Unmarshal([]byte(row.PrivateOriginsJson), &policy.PrivateOrigins)
	return policy, err
}

// ApplySubscriptionFeedTx reconciles one fetched iCalendar feed into
// calendarID using OriginSubscription.
func (s *Service) ApplySubscriptionFeedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string, feed Feed) (guarded bool, processed int64, err error) {
	if feed.Unchanged {
		return false, 0, nil
	}
	rows, err := q.ListSubscriptionEvents(ctx, sqlcgen.ListSubscriptionEventsParams{
		WorkspaceID: workspaceID,
		CalendarID:  calendarID,
	})
	if err != nil {
		return false, 0, err
	}
	if len(rows) > 0 && len(feed.Events) == 0 {
		return true, 0, nil
	}
	byUID := make(map[string]sqlcgen.CalendarEvent, len(rows))
	for _, row := range rows {
		byUID[row.Uid] = row
	}
	for _, payload := range feed.Events {
		current, exists := byUID[payload.UID]
		delete(byUID, payload.UID)
		if exists {
			if !SameFeedContent(current.Ical, payload.Raw) {
				if _, err := s.ReplaceEventTx(ctx, q, OriginSubscription(), current, calendarID, payload); err != nil {
					return false, 0, err
				}
				processed++
			}
			continue
		}
		entityID, err := id.New(id.PrefixEvent)
		if err != nil {
			return false, 0, err
		}
		if _, err := s.InsertEventTx(ctx, q, OriginSubscription(), workspaceID, calendarID, entityID, "", payload); err != nil {
			return false, 0, err
		}
		processed++
	}
	for _, row := range rows {
		if _, removed := byUID[row.Uid]; removed {
			if err := s.DeleteEventTx(ctx, q, OriginSubscription(), row); err != nil {
				return false, 0, err
			}
			processed++
		}
	}
	return false, processed, nil
}
