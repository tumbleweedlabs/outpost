package webpush

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

const (
	JobKindPollCalendarReminders = "webpush.poll_calendar_reminders"

	// CalendarReminderPollInterval controls how often the Instance scans for due
	// Calendar reminders to push to signed-up browsers.
	CalendarReminderPollInterval = 30 * time.Second

	// CalendarReminderLookback is the rolling window scanned on each tick so
	// brief restarts or delayed ticks still deliver reminders due moments ago,
	// while calendar_reminder_pushes guarantees each due reminder fires once.
	CalendarReminderLookback = 15 * time.Minute

	// CalendarReminderPushRetention keeps sent reminder records well beyond
	// CalendarReminderLookback before pruning them so table growth stays bounded.
	CalendarReminderPushRetention = 24 * time.Hour
)

// CalendarReminderPreferences supplies the Workspace settings needed to evaluate
// and gate Calendar reminder Web Push notifications.
type CalendarReminderPreferences struct {
	DesktopNotifications bool
	Timezone             string
}

type reminderPushKey struct {
	eventID      string
	recurrenceID string
	dueAt        string
}

type pendingCalendarReminder struct {
	key     reminderPushKey
	payload Payload
}

type timezoneSubGroup struct {
	zone   *time.Location
	subIDs map[string]struct{}
	subs   []sqlcgen.PushSubscription
}

func (s *Service) runPollCalendarRemindersJob(ctx context.Context, _ jobs.RunContext) error {
	_, err := s.PollCalendarReminders(ctx)
	return err
}

// PollCalendarReminders scans Workspaces with active Web Push subscriptions and
// Calendar desktop notifications enabled, records each newly due reminder once
// in SQLite, and enqueues zero-content Web Push delivery jobs atomically. It
// also prunes expired reminder send records older than
// CalendarReminderPushRetention.
func (s *Service) PollCalendarReminders(ctx context.Context) (int, error) {
	if !s.Enabled() || s.jobs == nil || s.calendarPrefsFn == nil {
		return 0, nil
	}

	now := s.clock.Now().UTC()
	from := now.Add(-CalendarReminderLookback)

	workspaces, err := s.store.Queries().ListWorkspacesWithActivePushSubscriptions(ctx)
	if err != nil {
		return 0, fmt.Errorf("webpush: list workspaces with push subscriptions: %w", err)
	}

	totalEnqueued := 0
	for _, wsID := range workspaces {
		if ctx.Err() != nil {
			return totalEnqueued, ctx.Err()
		}
		n, err := s.pollWorkspaceCalendarReminders(ctx, wsID, from, now)
		if err != nil {
			if ctx.Err() != nil {
				return totalEnqueued, ctx.Err()
			}
			s.logger.WarnContext(ctx, "webpush: calendar reminder poll failed for workspace",
				"workspace_id", wsID, "error", err)
			continue
		}
		totalEnqueued += n
	}

	if err := s.pruneExpiredCalendarReminderPushes(ctx, now); err != nil && ctx.Err() == nil {
		s.logger.WarnContext(ctx, "webpush: prune expired calendar reminder pushes failed", "error", err)
	}
	return totalEnqueued, nil
}

func (s *Service) pollWorkspaceCalendarReminders(ctx context.Context, workspaceID string, from, now time.Time) (int, error) {
	prefs, err := s.calendarPrefsFn(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("load preferences: %w", err)
	}
	if !prefs.DesktopNotifications {
		return 0, nil
	}

	subs, err := s.store.Queries().ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("list active subscriptions: %w", err)
	}
	if len(subs) == 0 {
		return 0, nil
	}

	groups := groupSubscriptionsByZone(prefs.Timezone, subs)
	fromStr := db.FormatTime(from)
	nowStr := db.FormatTime(now)
	sentRows, err := s.store.Queries().ListCalendarReminderPushesInWindow(ctx, sqlcgen.ListCalendarReminderPushesInWindowParams{
		WorkspaceID:  workspaceID,
		FromDueAt:    fromStr,
		ThroughDueAt: nowStr,
	})
	if err != nil {
		return 0, fmt.Errorf("list sent calendar reminders: %w", err)
	}
	sent := make(map[reminderPushKey]struct{}, len(sentRows))
	for _, row := range sentRows {
		sent[reminderPushKey{
			eventID:      row.EventID,
			recurrenceID: row.RecurrenceID,
			dueAt:        row.DueAt,
		}] = struct{}{}
	}

	totalEnqueued := 0
	for _, group := range groups {
		n, err := s.pollWorkspaceZoneGroup(ctx, workspaceID, group, from, now, nowStr, sent)
		if err != nil {
			return totalEnqueued, err
		}
		totalEnqueued += n
	}
	return totalEnqueued, nil
}

func (s *Service) pollWorkspaceZoneGroup(
	ctx context.Context,
	workspaceID string,
	group timezoneSubGroup,
	from, now time.Time,
	nowStr string,
	sent map[reminderPushKey]struct{},
) (int, error) {
	window := calendar.ReminderWindow{
		From:    from,
		Through: now,
		Zone:    group.zone,
	}
	dueList, err := calendar.ListWorkspaceDueReminders(ctx, s.store.Queries(), workspaceID, window)
	if err != nil {
		return 0, fmt.Errorf("list due reminders: %w", err)
	}
	if len(dueList) == 0 {
		return 0, nil
	}

	// Only consider reminders that became due at or after at least one active
	// subscription in this group existed, so signing up a fresh browser never
	// replays reminders missed in the preceding 15-minute lookback window.
	earliestSubCreatedAt := group.subs[0].CreatedAt
	for _, sub := range group.subs[1:] {
		if sub.CreatedAt < earliestSubCreatedAt {
			earliestSubCreatedAt = sub.CreatedAt
		}
	}

	pending := make([]pendingCalendarReminder, 0, len(dueList))
	seen := make(map[reminderPushKey]struct{}, len(dueList))
	for _, item := range dueList {
		for _, at := range item.DueAt {
			dueAtStr := db.FormatTime(at)
			if dueAtStr < earliestSubCreatedAt {
				continue
			}
			key := reminderPushKey{
				eventID:      item.EventID,
				recurrenceID: item.RecurrenceID,
				dueAt:        dueAtStr,
			}
			if _, alreadySent := sent[key]; alreadySent {
				continue
			}
			if _, dup := seen[key]; dup {
				continue
			}
			payload := Payload{
				Type:       EventTypeCalendarReminder,
				ID:         item.EventID,
				Occurrence: item.RecurrenceID,
			}
			if err := payload.Validate(); err != nil {
				continue
			}
			seen[key] = struct{}{}
			pending = append(pending, pendingCalendarReminder{
				key:     key,
				payload: payload,
			})
		}
	}
	if len(pending) == 0 {
		return 0, nil
	}

	slices.SortFunc(pending, func(a, b pendingCalendarReminder) int {
		if c := strings.Compare(a.key.dueAt, b.key.dueAt); c != 0 {
			return c
		}
		if c := strings.Compare(a.key.eventID, b.key.eventID); c != 0 {
			return c
		}
		return strings.Compare(a.key.recurrenceID, b.key.recurrenceID)
	})

	enqueued := 0
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if !s.Enabled() {
			return nil
		}
		freshSubs, err := q.ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
		if err != nil {
			return fmt.Errorf("list active subscriptions: %w", err)
		}
		activeGroupSubs := make([]sqlcgen.PushSubscription, 0, len(group.subs))
		for _, sub := range freshSubs {
			if _, ok := group.subIDs[sub.ID]; ok {
				activeGroupSubs = append(activeGroupSubs, sub)
			}
		}
		if len(activeGroupSubs) == 0 {
			return nil
		}
		for _, item := range pending {
			eligible := make([]sqlcgen.PushSubscription, 0, len(activeGroupSubs))
			for _, sub := range activeGroupSubs {
				if item.key.dueAt >= sub.CreatedAt {
					eligible = append(eligible, sub)
				}
			}
			if len(eligible) == 0 {
				continue
			}
			inserted, err := q.RecordCalendarReminderPush(ctx, sqlcgen.RecordCalendarReminderPushParams{
				WorkspaceID:  workspaceID,
				EventID:      item.key.eventID,
				RecurrenceID: item.key.recurrenceID,
				DueAt:        item.key.dueAt,
				SentAt:       nowStr,
			})
			if err != nil {
				return fmt.Errorf("record calendar reminder push: %w", err)
			}
			if inserted == 0 {
				continue
			}
			sent[item.key] = struct{}{}
			for _, sub := range eligible {
				raw, err := json.Marshal(deliverJobPayload{
					SubscriptionID: sub.ID,
					Payload:        item.payload,
				})
				if err != nil {
					return fmt.Errorf("marshal deliver job payload: %w", err)
				}
				jobDedupe := fmt.Sprintf("webpush:%s:cal:%s:%s:%s", sub.ID, item.key.eventID, item.key.recurrenceID, item.key.dueAt)
				if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
					WorkspaceID: workspaceID,
					Pool:        jobs.PoolIO,
					Kind:        JobKindDeliverPush,
					DedupeKey:   jobDedupe,
					Payload:     raw,
					MaxAttempts: defaultMaxAttempts,
				}); err != nil {
					return fmt.Errorf("enqueue calendar reminder push: %w", err)
				}
				enqueued++
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return enqueued, nil
}

// groupSubscriptionsByZone maps each active subscription to its effective IANA
// time zone: an explicit Workspace calendar_timezone preference always wins;
// when left on the default empty value ("Browser time zone"), each browser uses
// its own recorded IANA time zone (falling back to the newest browser's zone or
// UTC if none has been recorded yet).
func groupSubscriptionsByZone(prefTimezone string, subs []sqlcgen.PushSubscription) []timezoneSubGroup {
	trimmedPref := strings.TrimSpace(prefTimezone)
	if trimmedPref != "" {
		subIDs := make(map[string]struct{}, len(subs))
		for _, sub := range subs {
			subIDs[sub.ID] = struct{}{}
		}
		return []timezoneSubGroup{{
			zone:   calendar.ResolveReminderZone(trimmedPref),
			subIDs: subIDs,
			subs:   subs,
		}}
	}

	fallbackZone := ""
	for _, sub := range subs {
		if tz := normalizeSubscriptionTimezone(sub.Timezone); tz != "" {
			fallbackZone = tz
			break
		}
	}

	byZone := make(map[string]*timezoneSubGroup, 1)
	order := make([]string, 0, 1)
	for _, sub := range subs {
		tzName := normalizeSubscriptionTimezone(sub.Timezone)
		if tzName == "" {
			tzName = fallbackZone
		}
		loc := calendar.ResolveReminderZone(tzName)
		key := loc.String()
		g, ok := byZone[key]
		if !ok {
			g = &timezoneSubGroup{
				zone:   loc,
				subIDs: make(map[string]struct{}, 1),
			}
			byZone[key] = g
			order = append(order, key)
		}
		g.subIDs[sub.ID] = struct{}{}
		g.subs = append(g.subs, sub)
	}
	out := make([]timezoneSubGroup, 0, len(order))
	for _, key := range order {
		out = append(out, *byZone[key])
	}
	return out
}

func (s *Service) pruneExpiredCalendarReminderPushes(ctx context.Context, now time.Time) error {
	cutoffStr := db.FormatTime(now.Add(-CalendarReminderPushRetention))
	hasExpired, err := s.store.Queries().HasExpiredCalendarReminderPushes(ctx, cutoffStr)
	if err != nil || !hasExpired {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.PruneExpiredCalendarReminderPushes(ctx, cutoffStr)
		return err
	})
}
