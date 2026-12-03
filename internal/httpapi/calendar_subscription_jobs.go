package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/system"
)

const feedKind = "ical_feed"
const feedJob = "sync.calendar_feed"
const pollFeedsJob = "maintenance.poll_calendar_feeds"
const feedURLPurpose = "calendar_subscription_url"

func RegisterCalendarSubscriptionJobs(manager *jobs.Manager, deps Dependencies) error {
	if err := manager.Register(feedJob, jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
		return runFeedJob(ctx, deps, rc.Job)
	}); err != nil {
		return err
	}
	if err := manager.Register(pollFeedsJob, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		return deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			settings, err := q.GetSyncProviderSettings(ctx)
			if err != nil {
				return err
			}
			dueBefore := deps.Clock.Now().Add(-time.Duration(settings.FeedPollMinutes) * time.Minute)
			rows, err := q.ListDueCalendarSubscriptions(ctx, dueBefore.UTC().Format(db.TimestampFormat))
			if err != nil {
				return err
			}
			for _, row := range rows {
				if _, err := enqueueFeed(ctx, q, manager, row.WorkspaceID, row.ID); err != nil {
					return err
				}
			}
			return nil
		})
	}); err != nil {
		return err
	}
	if err := registerDAVJobs(manager, deps); err != nil {
		return err
	}
	return manager.SchedulePeriodic(jobs.PeriodicSpec{
		Kind: pollFeedsJob, Pool: jobs.PoolMaintenance, Interval: time.Minute,
		DedupeKey: "periodic:" + pollFeedsJob, MaxAttempts: 1,
	})
}

func enqueueFeed(ctx context.Context, q *sqlcgen.Queries, manager *jobs.Manager, workspace, connectionID string) (jobs.Job, error) {
	payload, err := json.Marshal(connectionID)
	if err != nil {
		return jobs.Job{}, err
	}
	job, err := manager.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Kind: feedJob, WorkspaceID: workspace, Payload: payload, DedupeKey: feedJob + ":" + connectionID,
		MaxAttempts: 1,
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return job, q.SetSyncConnectionJob(ctx, sqlcgen.SetSyncConnectionJobParams{
		ID: connectionID, WorkspaceID: workspace, JobID: sql.NullString{String: job.ID, Valid: true},
	})
}

func runFeedJob(ctx context.Context, deps Dependencies, job jobs.Job) error {
	var connectionID string
	if err := json.Unmarshal(job.Payload, &connectionID); err != nil {
		return jobs.Permanent(errors.New("Invalid subscription job."))
	}
	store := deps.Store()
	key := sqlcgen.GetCalendarSubscriptionParams{WorkspaceID: job.WorkspaceID, ID: connectionID}
	current, err := store.Queries().GetCalendarSubscription(ctx, key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Disconnected after enqueue.
	}
	if err != nil {
		return err
	}
	if current.UserStatus != "active" || current.SourceCipher == "" || current.JobID.String != job.ID {
		return nil
	}
	settings, err := store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return err
	}
	feed, fetchErr := fetchSubscription(ctx, deps, settings, current)

	var resultErr error
	err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// The connection identity, job lease, account and outbound policy must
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
			ID: job.ID, WorkspaceID: sql.NullString{String: job.WorkspaceID, Valid: true},
		})
		if err != nil {
			return err
		}
		now := deps.Clock.Now().UTC().Format(db.TimestampFormat)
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
			ID: connectionID, WorkspaceID: job.WorkspaceID, State: "ready", LastAttemptAt: now, LastSuccessAt: fresh.LastSuccessAt,
		}
		var syncedItems int64
		if fetchErr != nil {
			attempt.State, attempt.Detail = "error", fetchErr.Error()
			resultErr = fetchErr
		} else {
			guarded, count, err := applySubscriptionFeed(ctx, deps, q, job.WorkspaceID, fresh.CalendarID, feed)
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
					ConnectionID: connectionID, ValidatorUrlHash: feed.Validators.URLHash,
					Etag: feed.Validators.ETag, LastModified: feed.Validators.LastModified,
				}); err != nil {
					return err
				}
			}
		}
		if err := q.FinishSyncConnectionAttempt(ctx, attempt); err != nil {
			return err
		}
		db.AfterCommit(ctx, func() {
			if deps.SystemCounters != nil {
				if resultErr != nil {
					deps.SystemCounters.AddSyncErrors(1)
				} else if syncedItems > 0 {
					deps.SystemCounters.AddSyncItems(system.SyncPillarCalendar, syncedItems)
				}
			}
			if hub := deps.SSE(); hub != nil {
				hub.PublishSyncStatus(job.WorkspaceID, sse.SyncStatusEvent{
					Pillar: "calendar", ConnectionID: connectionID, State: attempt.State, Detail: attempt.Detail,
				})
			}
		})
		return recordCalendarChange(ctx, deps, q, job.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert)
	})
	if err != nil {
		return err
	}
	if resultErr != nil {
		return jobs.Permanent(resultErr)
	}
	return nil
}

func fetchSubscription(ctx context.Context, deps Dependencies, settings sqlcgen.SyncProviderSetting, row sqlcgen.GetCalendarSubscriptionRow) (providersync.Feed, error) {
	data, err := deps.Crypto().DecryptForUser(ctx, row.UserID, row.ID, feedURLPurpose, row.SourceCipher)
	if err != nil {
		return providersync.Feed{}, errors.New("The feed URL could not be read. Disconnect and add the subscription again.")
	}
	source, err := outbound.URL(string(data))
	if err != nil {
		return providersync.Feed{}, err
	}
	policy, err := providerPolicy(settings, deps.ProviderNetwork)
	if err != nil {
		return providersync.Feed{}, errors.New("The Instance outbound policy is unavailable.")
	}
	return providersync.FetchFeed(ctx, policy, source, providersync.Validators{
		URLHash: row.ValidatorUrlHash, ETag: row.Etag, LastModified: row.LastModified,
	})
}

func applySubscriptionFeed(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, workspace, calendarID string, feed providersync.Feed) (bool, int64, error) {
	if feed.Unchanged {
		return false, 0, nil
	}
	rows, err := q.ListSubscriptionEvents(ctx, sqlcgen.ListSubscriptionEventsParams{WorkspaceID: workspace, CalendarID: calendarID})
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
	var processed int64
	for _, payload := range feed.Events {
		current, exists := byUID[payload.UID]
		delete(byUID, payload.UID)
		if exists {
			if !calendar.SameFeedContent(current.Ical, payload.Raw) {
				if _, err := replaceCalendarEventTx(ctx, deps, q, current, calendarID, payload); err != nil {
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
		if _, err := createCalendarEventTx(ctx, deps, q, workspace, calendarID, entityID, "", payload); err != nil {
			return false, 0, err
		}
		processed++
	}
	for _, row := range rows {
		if _, removed := byUID[row.Uid]; removed {
			if err := deleteCalendarEventTx(ctx, deps, q, row); err != nil {
				return false, 0, err
			}
			processed++
		}
	}
	return false, processed, nil
}
