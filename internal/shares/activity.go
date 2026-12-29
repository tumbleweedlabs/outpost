package shares

import (
	"context"
	"database/sql"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const activityFlushInterval = 5 * time.Second

type shareActivity struct {
	views, downloads int64
	lastAccessedAt   time.Time
}

type activityBuffer struct {
	mu      sync.Mutex
	pending map[string]shareActivity
	stop    context.CancelFunc
	done    chan struct{}
}

func (s *Service) startActivityFlusher() {
	ctx, stop := context.WithCancel(context.Background())
	s.activity = activityBuffer{
		pending: make(map[string]shareActivity),
		stop:    stop,
		done:    make(chan struct{}),
	}
	ticker := s.clock.NewTicker(activityFlushInterval)
	go func() {
		defer close(s.activity.done)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C():
				if err := s.flushActivity(ctx); err != nil && ctx.Err() == nil && s.logger != nil {
					s.logger.Warn("could not flush Share Link activity", "error", err)
				}
			}
		}
	}()
}

// Close stops the background flusher and persists pending activity.
func (s *Service) Close() error {
	s.activity.stop()
	<-s.activity.done
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return s.flushActivity(ctx)
}

// RecordView counts a successful public metadata request.
func (s *Service) RecordView(shareID string) {
	s.addActivity(shareID, shareActivity{views: 1, lastAccessedAt: s.clock.Now()})
}

// RecordDownload counts a successful full or partial public download request.
func (s *Service) RecordDownload(shareID string) {
	s.addActivity(shareID, shareActivity{downloads: 1, lastAccessedAt: s.clock.Now()})
}

func (s *Service) addActivity(shareID string, delta shareActivity) {
	s.activity.mu.Lock()
	defer s.activity.mu.Unlock()
	current := s.activity.pending[shareID]
	current.views += delta.views
	current.downloads += delta.downloads
	if delta.lastAccessedAt.After(current.lastAccessedAt) {
		current.lastAccessedAt = delta.lastAccessedAt
	}
	s.activity.pending[shareID] = current
}

func (s *Service) flushActivity(ctx context.Context) error {
	s.activity.mu.Lock()
	batch := s.activity.pending
	if len(batch) == 0 {
		s.activity.mu.Unlock()
		return nil
	}
	s.activity.pending = make(map[string]shareActivity)
	s.activity.mu.Unlock()

	// Batch-resolve affected Workspace IDs in a single read query so live SSE
	// subscribers refresh view/download counts without bloating workspace_changes
	// or consuming SSE replay slots on busy public Share Links.
	var affectedWorkspaces []string
	if s.sync != nil {
		ids := make([]any, 0, len(batch))
		placeholders := make([]string, 0, len(batch))
		for id := range batch {
			ids = append(ids, id)
			placeholders = append(placeholders, "?")
		}
		query := "SELECT DISTINCT workspace_id FROM share_links WHERE id IN (" + strings.Join(placeholders, ",") + ")"
		func() {
			rows, qErr := s.store.Reader().QueryContext(ctx, query, ids...)
			if qErr != nil {
				return
			}
			defer rows.Close()
			for rows.Next() {
				var wsID string
				if err := rows.Scan(&wsID); err == nil && wsID != "" {
					affectedWorkspaces = append(affectedWorkspaces, wsID)
				}
			}
		}()
	}

	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for id, activity := range batch {
			if err := q.AddShareActivity(ctx, sqlcgen.AddShareActivityParams{
				ID: id, Views: activity.views, Downloads: activity.downloads,
				AccessedAt: sql.NullString{String: db.FormatTime(activity.lastAccessedAt), Valid: true},
			}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		for id, activity := range batch {
			s.addActivity(id, activity)
		}
		return err
	}
	if s.sync != nil {
		for _, wsID := range affectedWorkspaces {
			s.sync.NotifyChange(wsync.Change{
				WorkspaceID:  wsID,
				Pillar:       "shares",
				ResourceType: "share_activity",
				Op:           wsync.OpUpsert,
			})
		}
	}
	return nil
}
