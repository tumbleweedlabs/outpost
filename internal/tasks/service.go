package tasks

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const PillarName = "tasks"

// Options wires runtime dependencies into the Tasks domain Service.
type Options struct {
	Store             *db.Store
	Crypto            httpx.IdempotencyCipher
	Clock             clock.Clock
	Logger            *slog.Logger
	AuthorizeMutation httpx.AuthorizeMutationFunc
	OnWorkspaceChange func(wsync.Change)
	Timezone          func(ctx context.Context, workspaceID string) (string, error)
	WeekStart         func(ctx context.Context, workspaceID string) (string, error)
	ReminderDefaults  func(ctx context.Context, workspaceID string) (ReminderDefaults, error)
}

// Service owns core Tasks storage, ordering, completion sync, and change-log emission.
type Service struct {
	store                 *db.Store
	crypto                httpx.IdempotencyCipher
	clock                 clock.Clock
	logger                *slog.Logger
	authorizeMutation     httpx.AuthorizeMutationFunc
	onWorkspaceChange     func(wsync.Change)
	timezone              func(ctx context.Context, workspaceID string) (string, error)
	weekStart             func(ctx context.Context, workspaceID string) (string, error)
	reminderDefaults      func(ctx context.Context, workspaceID string) (ReminderDefaults, error)
	ftsEnabled            bool
	taskTagsEnabled       bool
	taskWaitingEnabled    bool
	noteTagsEnabled       bool
	reminderPushesEnabled bool
}

// NewService constructs a Tasks domain Service.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("tasks: store is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	bgCtx := context.Background()
	reminderPushesEnabled := detectTableOrView(bgCtx, opts.Store, "table", "task_reminder_pushes")
	if !reminderPushesEnabled {
		logger.InfoContext(bgCtx, "tasks: task_reminder_pushes table not present; reminder push clearing disabled until migrated")
	}
	return &Service{
		store:                 opts.Store,
		crypto:                opts.Crypto,
		clock:                 clk,
		logger:                logger,
		authorizeMutation:     opts.AuthorizeMutation,
		onWorkspaceChange:     opts.OnWorkspaceChange,
		timezone:              opts.Timezone,
		weekStart:             opts.WeekStart,
		reminderDefaults:      opts.ReminderDefaults,
		ftsEnabled:            detectTasksSearch(bgCtx, opts.Store, logger),
		taskTagsEnabled:       detectTableOrView(bgCtx, opts.Store, "table", "task_tag_paths"),
		taskWaitingEnabled:    detectTableOrView(bgCtx, opts.Store, "table", "task_waiting_on"),
		noteTagsEnabled:       detectTableOrView(bgCtx, opts.Store, "view", "indexed_note_metadata"),
		reminderPushesEnabled: reminderPushesEnabled,
	}, nil
}

// Store returns the underlying SQLite Store.
func (s *Service) Store() *db.Store { return s.store }

// Crypto returns the per-user AEAD cipher for idempotency storage.
func (s *Service) Crypto() httpx.IdempotencyCipher { return s.crypto }

// Clock returns the configured Clock.
func (s *Service) Clock() clock.Clock { return s.clock }

func (s *Service) notifyChange(ch wsync.Change) {
	if s.onWorkspaceChange != nil {
		s.onWorkspaceChange(ch)
	}
}

func (s *Service) authorizeMutationTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal) error {
	if s.authorizeMutation == nil {
		return nil
	}
	return s.authorizeMutation(ctx, q, p, false, false)
}

func (s *Service) resolveToday(ctx context.Context, workspaceID, queryTZ string) (string, *time.Location) {
	candidates := make([]string, 0, 2)
	if s.timezone != nil {
		if tz, err := s.timezone(ctx, workspaceID); err == nil && strings.TrimSpace(tz) != "" {
			candidates = append(candidates, strings.TrimSpace(tz))
		}
	}
	if tz := strings.TrimSpace(queryTZ); tz != "" {
		candidates = append(candidates, tz)
	}
	for _, name := range candidates {
		if loc, err := time.LoadLocation(name); err == nil {
			return s.clock.Now().In(loc).Format("2006-01-02"), loc
		}
	}
	return s.clock.Now().UTC().Format("2006-01-02"), time.UTC
}

// ListColumns returns all Board Columns for workspaceID in display order,
// along with each Column's active Board task count.
func (s *Service) ListColumns(ctx context.Context, workspaceID, queryTZ string) ([]ColumnResource, error) {
	today, _ := s.resolveToday(ctx, workspaceID, queryTZ)
	var out []ColumnResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cols, err := q.ListTaskColumns(ctx, workspaceID)
		if err != nil {
			return err
		}
		counts, err := q.CountBoardTasksByColumn(ctx, sqlcgen.CountBoardTasksByColumnParams{
			WorkspaceID: workspaceID,
			Today:       sql.NullString{String: today, Valid: true},
		})
		if err != nil {
			return err
		}
		countByCol := make(map[string]int64, len(counts))
		for _, c := range counts {
			countByCol[c.ColumnID] = c.TaskCount
		}
		out = make([]ColumnResource, 0, len(cols))
		for _, row := range cols {
			res, err := columnResourceFromRow(row, countByCol[row.ID])
			if err != nil {
				return err
			}
			out = append(out, res)
		}
		return nil
	})
	return out, err
}

// GetCounts returns the Today / Overdue / Upcoming task counts for the Rail badge and sidebar.
func (s *Service) GetCounts(ctx context.Context, workspaceID, queryTZ string) (CountsResource, error) {
	today, _ := s.resolveToday(ctx, workspaceID, queryTZ)
	var out CountsResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.CountTasksToday(ctx, sqlcgen.CountTasksTodayParams{
			Today:       sql.NullString{String: today, Valid: true},
			WorkspaceID: workspaceID,
		})
		if err != nil {
			return err
		}
		upcomingCount, err := q.CountTasksUpcoming(ctx, sqlcgen.CountTasksUpcomingParams{
			WorkspaceID: workspaceID,
			Today:       sql.NullString{String: today, Valid: true},
		})
		if err != nil {
			return err
		}
		out = CountsResource{
			TodayCount:    row.OverdueCount + row.DueTodayCount,
			OverdueCount:  row.OverdueCount,
			DueTodayCount: row.DueTodayCount,
			UpcomingCount: upcomingCount,
		}
		return nil
	})
	return out, err
}

// GetTask looks up a single Task or Subtask by tsk_ ID or T- ref.
func (s *Service) GetTask(ctx context.Context, workspaceID, idOrRef string) (TaskResource, error) {
	return s.GetTaskInTimezone(ctx, workspaceID, idOrRef, "")
}

// GetTaskInTimezone looks up a single Task or Subtask by tsk_ ID or T- ref,
// projecting returned recurring tasks (and their Subtasks) at read time using
// calendar_timezone or the optional browser timezone fallback.
func (s *Service) GetTaskInTimezone(ctx context.Context, workspaceID, idOrRef, queryTZ string) (TaskResource, error) {
	today, _ := s.resolveToday(ctx, workspaceID, queryTZ)
	var out TaskResource
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
		if err != nil {
			return err
		}
		out, err = taskResourceFromRow(row)
		if err != nil {
			return err
		}
		rowReturned := IsReturnedRecurring(row, today)
		if rowReturned && !row.ParentID.Valid {
			restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
			if rErr != nil {
				return rErr
			}
			out.ColumnID = restoredColID
			out.PreviousColumnID = nil
			out.CompletedAt = nil
			out.ReturnDate = nil
		} else if rowReturned {
			out.PreviousColumnID = nil
			out.CompletedAt = nil
			out.ReturnDate = nil
		}

		if row.ParentID.Valid {
			if parent, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          row.ParentID.String,
			}); err == nil {
				pt := parent.Title
				out.ParentTitle = &pt
				if IsReturnedRecurring(parent, today) {
					if restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, parent.PreviousColumnID); rErr == nil {
						out.ColumnID = restoredColID
					}
					out.CompletedAt = nil
					out.ReturnDate = nil
					out.PreviousColumnID = nil
				}
			}
		} else {
			subRows, err := q.ListAllTasksByParent(ctx, sqlcgen.ListAllTasksByParentParams{
				WorkspaceID: workspaceID,
				ParentID:    sql.NullString{String: row.ID, Valid: true},
			})
			if err != nil {
				return err
			}
			if len(subRows) > 0 {
				subs := make([]TaskResource, 0, len(subRows))
				for _, sr := range subRows {
					switch {
					case row.DeletedAt.Valid:
						if !sr.DeletedAt.Valid {
							continue
						}
					case row.ArchivedAt.Valid:
						if sr.DeletedAt.Valid || !sr.ArchivedAt.Valid {
							continue
						}
					default:
						if sr.DeletedAt.Valid || sr.ArchivedAt.Valid {
							continue
						}
					}
					subRes, err := taskResourceFromRow(sr)
					if err != nil {
						return err
					}
					if rowReturned || IsReturnedRecurring(sr, today) {
						subRes.CompletedAt = nil
						subRes.ReturnDate = nil
						subRes.PreviousColumnID = nil
						subRes.ColumnID = out.ColumnID
					}
					pt := out.Title
					subRes.ParentTitle = &pt
					subs = append(subs, subRes)
				}
				if len(subs) > 0 {
					out.Subtasks = subs
				}
			}
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
			return err
		}
		return nil
	})
	return out, err
}

// ListTasks returns a cursor-paginated page of tasks filtered by view, column_id, or parent_id.
func (s *Service) ListTasks(ctx context.Context, workspaceID string, params ListTasksParams) (pagination.Page[TaskResource], error) {
	limit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return pagination.Page[TaskResource]{}, fmt.Errorf("%w: %v", ErrValidation, err)
	}
	var cursor pagination.Cursor
	if strings.TrimSpace(params.After) != "" {
		cursor, err = pagination.DecodeCursor(params.After)
		if err == nil {
			_, err = id.Parse(id.PrefixTask, cursor.ID)
		}
		if err != nil {
			return pagination.Page[TaskResource]{}, ErrInvalidCursor
		}
	}

	view := strings.ToLower(strings.TrimSpace(params.View))
	switch view {
	case "", "board", "today", "upcoming", "archive", "trash":
	default:
		return pagination.Page[TaskResource]{}, fmt.Errorf("%w: unknown view %q", ErrValidation, params.View)
	}

	var dueFrom, dueTo string
	if raw := strings.TrimSpace(params.DueFrom); raw != "" {
		dueFrom, err = validateDate(raw)
		if err != nil {
			return pagination.Page[TaskResource]{}, err
		}
	}
	if raw := strings.TrimSpace(params.DueTo); raw != "" {
		dueTo, err = validateDate(raw)
		if err != nil {
			return pagination.Page[TaskResource]{}, err
		}
	}
	if dueFrom != "" && dueTo != "" && dueFrom > dueTo {
		return pagination.Page[TaskResource]{}, fmt.Errorf("%w: due_from must not be after due_to", ErrValidation)
	}
	hasDueRange := dueFrom != "" || dueTo != ""

	filterTags, err := normalizeTagFilter(params.Tags)
	if err != nil {
		return pagination.Page[TaskResource]{}, err
	}

	today, loc := s.resolveToday(ctx, workspaceID, params.Timezone)

	var page pagination.Page[TaskResource]
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// Validate explicit column_id / parent_id ownership first so cross-Workspace IDs 404.
		var filterColID string
		if raw := strings.TrimSpace(params.ColumnID); raw != "" {
			col, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{WorkspaceID: workspaceID, ID: raw})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return err
			}
			filterColID = col.ID
		}
		var filterParentID string
		if raw := strings.TrimSpace(params.ParentID); raw != "" {
			parent, err := resolveTaskTx(ctx, q, workspaceID, raw)
			if err != nil {
				return err
			}
			filterParentID = parent.ID
		}

		cols, err := q.ListTaskColumns(ctx, workspaceID)
		if err != nil {
			return err
		}
		colIndex := make(map[string]int, len(cols))
		colByID := make(map[string]sqlcgen.TaskColumn, len(cols))
		doneColID := ""
		inboxColID := ""
		for i, c := range cols {
			colIndex[c.ID] = i
			colByID[c.ID] = c
			if c.Role == ColumnRoleDone {
				doneColID = c.ID
			}
			if c.Role == ColumnRoleInbox {
				inboxColID = c.ID
			}
		}

		var rows []sqlcgen.Task
		switch {
		case filterParentID != "" && (view == "archive" || view == "trash"):
			allChildren, cErr := q.ListAllTasksByParent(ctx, sqlcgen.ListAllTasksByParentParams{
				WorkspaceID: workspaceID,
				ParentID:    sql.NullString{String: filterParentID, Valid: true},
			})
			err = cErr
			for _, child := range allChildren {
				if view == "archive" && child.ArchivedAt.Valid && !child.DeletedAt.Valid {
					rows = append(rows, child)
				} else if view == "trash" && child.DeletedAt.Valid {
					rows = append(rows, child)
				}
			}
		case filterParentID != "":
			rows, err = q.ListActiveTasksByParent(ctx, sqlcgen.ListActiveTasksByParentParams{
				WorkspaceID: workspaceID,
				ParentID:    sql.NullString{String: filterParentID, Valid: true},
			})
		case view == "archive":
			rows, err = q.ListWorkspaceArchivedTasks(ctx, workspaceID)
		case view == "trash":
			rows, err = q.ListWorkspaceTrashedTasks(ctx, workspaceID)
		case view == "" && hasDueRange:
			rows, err = q.ListWorkspaceTasksByDueRange(ctx, sqlcgen.ListWorkspaceTasksByDueRangeParams{
				WorkspaceID: workspaceID,
				DueFrom:     dueFrom,
				DueTo:       dueTo,
			})
		default:
			rows, err = q.ListWorkspaceActiveTasks(ctx, workspaceID)
		}
		if err != nil {
			return err
		}

		presentIDs := make(map[string]struct{}, len(rows))
		if (view == "archive" || view == "trash") && filterParentID == "" {
			for _, r := range rows {
				if !r.ParentID.Valid {
					presentIDs[r.ID] = struct{}{}
				}
			}
		}

		returnedParents := returnedParentColumns(rows, today, colByID, inboxColID)
		effCol := func(r sqlcgen.Task) string {
			if parentColID, ok := isSubtaskOfReturnedParent(r, returnedParents); ok {
				return parentColID
			}
			return effectiveColumnIDForRow(r, today, colByID, inboxColID)
		}

		var matchingTagTaskIDs map[string]struct{}
		var parentsWithMatchingSubtask map[string]bool
		if len(filterTags) > 0 {
			matchingTagTaskIDs, err = s.listTaskIDsByTagPathsTx(ctx, q, workspaceID, filterTags)
			if err != nil {
				return err
			}
			if view == "board" && filterParentID == "" && len(matchingTagTaskIDs) > 0 {
				parentsWithMatchingSubtask = make(map[string]bool)
				for _, r := range rows {
					if r.ParentID.Valid && !r.DeletedAt.Valid && !r.ArchivedAt.Valid {
						if _, ok := matchingTagTaskIDs[r.ID]; ok {
							parentsWithMatchingSubtask[r.ParentID.String] = true
						}
					}
				}
			}
		}

		// Apply view, column, tag, and due-date range filters.
		filtered := make([]sqlcgen.Task, 0, len(rows))
		for _, r := range rows {
			if filterColID != "" && effCol(r) != filterColID {
				continue
			}
			if len(filterTags) > 0 {
				_, selfMatch := matchingTagTaskIDs[r.ID]
				subMatch := view == "board" && filterParentID == "" && parentsWithMatchingSubtask[r.ID]
				if !selfMatch && !subMatch {
					continue
				}
			}
			if hasDueRange {
				if !r.DueDate.Valid {
					continue
				}
				if dueFrom != "" && r.DueDate.String < dueFrom {
					continue
				}
				if dueTo != "" && r.DueDate.String > dueTo {
					continue
				}
			}
			switch view {
			case "board":
				if filterParentID == "" && r.ParentID.Valid {
					continue
				}
				if !r.CompletedAt.Valid && r.StartDate.Valid && r.StartDate.String > today {
					continue
				}
				if r.ReturnDate.Valid && r.ReturnDate.String > today && r.ColumnID != doneColID {
					continue
				}
			case "today":
				if !isTodayTask(r, today, loc, returnedParents) {
					continue
				}
			case "upcoming":
				if !IsUpcomingTask(r, today) {
					continue
				}
			case "archive", "trash":
				if filterParentID == "" && r.ParentID.Valid {
					if _, parentPresent := presentIDs[r.ParentID.String]; parentPresent {
						continue
					}
				}
			}
			filtered = append(filtered, r)
		}

		// Sort canonically for the requested view.
		switch {
		case view == "" && hasDueRange:
			slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
				if c := cmp.Compare(a.DueDate.String, b.DueDate.String); c != 0 {
					return c
				}
				if c := cmp.Compare(a.DueTime.String, b.DueTime.String); c != 0 {
					return c
				}
				if c := cmp.Compare(a.Position, b.Position); c != 0 {
					return c
				}
				return cmp.Compare(a.ID, b.ID)
			})
		case view == "board" || view == "":
			slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
				aCol := effCol(a)
				bCol := effCol(b)
				if c := cmp.Compare(colIndex[aCol], colIndex[bCol]); c != 0 {
					return c
				}
				if aCol == doneColID && bCol == doneColID {
					if c := cmp.Compare(b.CompletedAt.String, a.CompletedAt.String); c != 0 {
						return c
					}
					return cmp.Compare(b.ID, a.ID)
				}
				if view == "board" {
					aArr, aArrDate := FreshArrivalDate(a, today, loc)
					bArr, bArrDate := FreshArrivalDate(b, today, loc)
					if aArr != bArr {
						if aArr {
							return -1
						}
						return 1
					}
					if aArr && aArrDate != bArrDate {
						return cmp.Compare(bArrDate, aArrDate)
					}
				}
				if c := cmp.Compare(a.Position, b.Position); c != 0 {
					return c
				}
				return cmp.Compare(a.ID, b.ID)
			})
		case view == "today":
			slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
				_, aParentRet := isSubtaskOfReturnedParent(a, returnedParents)
				_, bParentRet := isSubtaskOfReturnedParent(b, returnedParents)
				aDone := !IsTaskEffectivelyOpen(a, today) && !aParentRet
				bDone := !IsTaskEffectivelyOpen(b, today) && !bParentRet
				if aDone != bDone {
					if aDone {
						return 1
					}
					return -1
				}
				if aDone {
					if c := cmp.Compare(b.CompletedAt.String, a.CompletedAt.String); c != 0 {
						return c
					}
					return cmp.Compare(b.ID, a.ID)
				}
				if c := cmp.Compare(a.DueDate.String, b.DueDate.String); c != 0 {
					return c
				}
				if c := cmp.Compare(a.DueTime.String, b.DueTime.String); c != 0 {
					return c
				}
				if c := cmp.Compare(a.Position, b.Position); c != 0 {
					return c
				}
				return cmp.Compare(a.ID, b.ID)
			})
		case view == "upcoming":
			slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
				aShow := EffectiveShowDate(a, today)
				bShow := EffectiveShowDate(b, today)
				if c := cmp.Compare(aShow, bShow); c != 0 {
					return c
				}
				if a.DueDate.Valid != b.DueDate.Valid {
					if a.DueDate.Valid {
						return -1
					}
					return 1
				}
				if c := cmp.Compare(a.DueDate.String, b.DueDate.String); c != 0 {
					return c
				}
				if c := cmp.Compare(a.DueTime.String, b.DueTime.String); c != 0 {
					return c
				}
				if c := cmp.Compare(a.Position, b.Position); c != 0 {
					return c
				}
				return cmp.Compare(a.ID, b.ID)
			})
		case view == "archive":
			slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
				if c := cmp.Compare(archiveSortKey(b), archiveSortKey(a)); c != 0 {
					return c
				}
				if c := cmp.Compare(b.ArchivedAt.String, a.ArchivedAt.String); c != 0 {
					return c
				}
				return cmp.Compare(b.ID, a.ID)
			})
		case view == "trash":
			slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
				if c := cmp.Compare(b.DeletedAt.String, a.DeletedAt.String); c != 0 {
					return c
				}
				return cmp.Compare(b.ID, a.ID)
			})
		}

		// Apply opaque cursor seek (if supplied).
		start := 0
		if cursor.ID != "" {
			if idx := slices.IndexFunc(filtered, func(r sqlcgen.Task) bool { return r.ID == cursor.ID }); idx >= 0 {
				start = idx + 1
			} else if view == "archive" || view == "trash" {
				// If the anchor item was restored/purged between pages, seek past its sort key.
				start = len(filtered)
				cursorPrimary, cursorSecondary, _ := strings.Cut(cursor.Timestamp, "|")
				for i, r := range filtered {
					if view == "archive" {
						rk := archiveSortKey(r)
						ra := r.ArchivedAt.String
						if rk < cursorPrimary ||
							(rk == cursorPrimary && ra < cursorSecondary) ||
							(rk == cursorPrimary && ra == cursorSecondary && r.ID < cursor.ID) {
							start = i
							break
						}
					} else {
						rd := r.DeletedAt.String
						if rd < cursorPrimary || (rd == cursorPrimary && r.ID < cursor.ID) {
							start = i
							break
						}
					}
				}
			}
		}
		window := filtered[start:]
		if len(window) > limit+1 {
			window = window[:limit+1]
		}
		resources := make([]TaskResource, 0, len(window))
		for _, r := range window {
			res, err := taskResourceFromRow(r)
			if err != nil {
				return err
			}
			projectReturnedTaskResource(&res, r, today, colByID, inboxColID)
			if parentColID, ok := isSubtaskOfReturnedParent(r, returnedParents); ok {
				res.ColumnID = parentColID
				res.CompletedAt = nil
				res.ReturnDate = nil
				res.PreviousColumnID = nil
			}
			resources = append(resources, res)
		}
		embedSubtasks := filterParentID == "" && (view == "board" || view == "archive" || view == "trash")
		if err := attachSubtasksAndParentTitles(rows, resources, embedSubtasks, view, today, returnedParents); err != nil {
			return err
		}
		// Resolve missing ParentTitle for Subtasks whose parent fell outside the query window
		// (e.g. a dated Subtask returned by due_from/due_to whose parent has no due date).
		missingParents := make(map[string]string)
		for i := range resources {
			if resources[i].ParentID == nil || resources[i].ParentTitle != nil {
				continue
			}
			pid := *resources[i].ParentID
			if title, cached := missingParents[pid]; cached {
				if title != "" {
					t := title
					resources[i].ParentTitle = &t
				}
				continue
			}
			parentRow, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
				WorkspaceID: workspaceID,
				ID:          pid,
			})
			if err == nil {
				missingParents[pid] = parentRow.Title
				t := parentRow.Title
				resources[i].ParentTitle = &t
			} else {
				missingParents[pid] = ""
			}
		}
		linkTargets := make([]*TaskResource, len(resources))
		for i := range resources {
			linkTargets[i] = &resources[i]
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, linkTargets...); err != nil {
			return err
		}
		page, err = pagination.BuildPage(resources, limit, func(t TaskResource) pagination.Cursor {
			var key string
			switch view {
			case "archive":
				var primary, secondary string
				if t.ArchivedAt != nil {
					secondary = db.FormatTime(*t.ArchivedAt)
				}
				if t.CompletedAt != nil {
					primary = db.FormatTime(*t.CompletedAt)
				} else {
					primary = secondary
				}
				if primary != "" {
					key = primary + "|" + secondary
				}
			case "trash":
				if t.DeletedAt != nil {
					key = db.FormatTime(*t.DeletedAt)
				}
			default:
				key = t.Position
			}
			if key == "" {
				key = t.UpdatedAt.Format(db.TimestampFormat)
			}
			return pagination.Cursor{Timestamp: key, ID: t.ID}
		})
		return err
	})
	return page, err
}

func archiveSortKey(r sqlcgen.Task) string {
	if r.CompletedAt.Valid && r.CompletedAt.String != "" {
		return r.CompletedAt.String
	}
	return r.ArchivedAt.String
}

func isTodayTask(r sqlcgen.Task, today string, loc *time.Location, returnedParents map[string]string) bool {
	_, parentReturned := isSubtaskOfReturnedParent(r, returnedParents)
	if IsTaskEffectivelyOpen(r, today) || parentReturned {
		return r.DueDate.Valid && r.DueDate.String <= today
	}
	// Checked off today stays visible and crossed out until tomorrow.
	ts, err := time.Parse(time.RFC3339Nano, r.CompletedAt.String)
	if err != nil {
		return false
	}
	return ts.In(loc).Format("2006-01-02") == today
}

// CreateTaskTx creates a Task or 1-level Subtask inside the caller's write transaction,
// allocates a monotonic T- number, appends workspace_changes, and schedules SSE fan-out after commit.
func (s *Service) CreateTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, params CreateTaskParams) (TaskResource, error) {
	title := strings.TrimSpace(params.Title)
	if title == "" {
		return TaskResource{}, fmt.Errorf("%w: title is required", ErrValidation)
	}
	if len(title) > 500 {
		return TaskResource{}, fmt.Errorf("%w: title exceeds 500 characters", ErrValidation)
	}
	priority, err := validatePriority(params.Priority)
	if err != nil {
		return TaskResource{}, err
	}

	var dueDate, dueTime, startDate sql.NullString
	if params.DueDate != nil && strings.TrimSpace(*params.DueDate) != "" {
		d, err := validateDate(*params.DueDate)
		if err != nil {
			return TaskResource{}, err
		}
		dueDate = sql.NullString{String: d, Valid: true}
	}
	if params.DueTime != nil && strings.TrimSpace(*params.DueTime) != "" {
		if !dueDate.Valid {
			return TaskResource{}, fmt.Errorf("%w: due_time requires due_date", ErrValidation)
		}
		tm, err := validateTime(*params.DueTime)
		if err != nil {
			return TaskResource{}, err
		}
		dueTime = sql.NullString{String: tm, Valid: true}
	}
	if params.StartDate != nil && strings.TrimSpace(*params.StartDate) != "" {
		sd, err := validateDate(*params.StartDate)
		if err != nil {
			return TaskResource{}, err
		}
		startDate = sql.NullString{String: sd, Valid: true}
	}

	var rule *TaskRecurrence
	if params.Recurrence != nil {
		rule, err = NormalizeRecurrence(*params.Recurrence)
		if err != nil {
			return TaskResource{}, err
		}
		if rule != nil {
			if strings.TrimSpace(params.ParentID) != "" {
				return TaskResource{}, fmt.Errorf("%w: subtasks cannot repeat", ErrValidation)
			}
			if !dueDate.Valid {
				return TaskResource{}, fmt.Errorf("%w: recurring tasks require a due_date", ErrValidation)
			}
			if startDate.Valid {
				return TaskResource{}, fmt.Errorf("%w: recurring tasks cannot set start_date", ErrValidation)
			}
		}
	}
	recFreq, recInterval, recWeekdays, showDays := recurrenceToRowColumns(rule)
	var recAnchor sql.NullString
	if rule != nil {
		recAnchor = dueDate
	}

	var (
		followKind           string
		followEventID        sql.NullString
		followEventUID       sql.NullString
		followContactID      sql.NullString
		followShowDaysBefore sql.NullInt64
		followTimezone       string
		autoLinkEventID      string
		autoLinkContactID    string
	)
	if params.Follow != nil {
		kind := strings.ToLower(strings.TrimSpace(params.Follow.Kind))
		if kind != "" && kind != FollowKindNone {
			if strings.TrimSpace(params.ParentID) != "" {
				return TaskResource{}, fmt.Errorf("%w: subtasks cannot follow events or birthdays", ErrValidation)
			}
			if rule != nil {
				return TaskResource{}, fmt.Errorf("%w: following tasks cannot set manual recurrence", ErrValidation)
			}
			today, loc, storedTZ := s.resolveFollowTodayAndLoc(ctx, workspaceID, "", params.Timezone)
			switch kind {
			case FollowKindEvent:
				resolved, fErr := s.resolveEventFollowInputTx(ctx, q, workspaceID, *params.Follow, today, loc)
				if fErr != nil {
					return TaskResource{}, fErr
				}
				if resolved != nil {
					followKind = FollowKindEvent
					followEventID = sql.NullString{String: resolved.Event.ID, Valid: true}
					followEventUID = nullStrIfNonEmpty(resolved.Event.Uid)
					followShowDaysBefore = resolved.ShowDaysBefore
					followTimezone = storedTZ
					dueDate = resolved.DueDate
					dueTime = resolved.DueTime
					startDate = resolved.StartDate
					autoLinkEventID = resolved.Event.ID
				}
			case FollowKindBirthday:
				resolved, fErr := s.resolveBirthdayFollowInputTx(ctx, q, workspaceID, *params.Follow, today, loc)
				if fErr != nil {
					return TaskResource{}, fErr
				}
				if resolved != nil {
					followKind = FollowKindBirthday
					followContactID = sql.NullString{String: resolved.Contact.ID, Valid: true}
					followShowDaysBefore = resolved.ShowDaysBefore
					followTimezone = storedTZ
					dueDate = resolved.DueDate
					dueTime = sql.NullString{}
					startDate = resolved.StartDate
					autoLinkContactID = resolved.Contact.ID
				}
			default:
				return TaskResource{}, fmt.Errorf("%w: unsupported follow kind %q", ErrValidation, params.Follow.Kind)
			}
		}
	}

	var parentID sql.NullString
	var targetCol sqlcgen.TaskColumn
	if rawParent := strings.TrimSpace(params.ParentID); rawParent != "" {
		parent, err := resolveTaskTx(ctx, q, workspaceID, rawParent)
		if err != nil {
			return TaskResource{}, err
		}
		if parent.DeletedAt.Valid || parent.ArchivedAt.Valid {
			return TaskResource{}, ErrNotFound
		}
		if parent.ParentID.Valid {
			return TaskResource{}, ErrNestingTooDeep
		}
		parentID = sql.NullString{String: parent.ID, Valid: true}
		targetCol, err = q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{WorkspaceID: workspaceID, ID: parent.ColumnID})
		if err != nil {
			return TaskResource{}, err
		}
	} else if rawCol := strings.TrimSpace(params.ColumnID); rawCol != "" {
		targetCol, err = q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{WorkspaceID: workspaceID, ID: rawCol})
		if errors.Is(err, sql.ErrNoRows) {
			return TaskResource{}, ErrNotFound
		}
		if err != nil {
			return TaskResource{}, err
		}
	} else {
		targetCol, err = q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
			WorkspaceID: workspaceID,
			Role:        ColumnRoleInbox,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return TaskResource{}, ErrNotFound
		}
		if err != nil {
			return TaskResource{}, err
		}
	}

	placement := strings.ToLower(strings.TrimSpace(params.Placement))
	if placement == "" {
		if parentID.Valid {
			placement = "bottom"
		} else {
			placement = "top"
		}
	}
	if placement != "top" && placement != "bottom" {
		return TaskResource{}, fmt.Errorf("%w: position must be top or bottom", ErrValidation)
	}

	normalizedTags, err := normalizeTaskTags(params.Tags)
	if err != nil {
		return TaskResource{}, err
	}

	incomingLinks := params.Links
	if autoLinkEventID != "" {
		hasLink := false
		for _, l := range incomingLinks {
			if strings.EqualFold(strings.TrimSpace(l.Kind), LinkKindEvent) && strings.TrimSpace(l.TargetID) == autoLinkEventID {
				hasLink = true
				break
			}
		}
		if !hasLink {
			incomingLinks = append(append([]TaskLinkInput(nil), incomingLinks...), TaskLinkInput{
				Kind:     LinkKindEvent,
				TargetID: autoLinkEventID,
			})
		}
	}
	if autoLinkContactID != "" {
		hasLink := false
		for _, l := range incomingLinks {
			if strings.EqualFold(strings.TrimSpace(l.Kind), LinkKindContact) && strings.TrimSpace(l.TargetID) == autoLinkContactID {
				hasLink = true
				break
			}
		}
		if !hasLink {
			incomingLinks = append(append([]TaskLinkInput(nil), incomingLinks...), TaskLinkInput{
				Kind:     LinkKindContact,
				TargetID: autoLinkContactID,
			})
		}
	}

	var preparedLinks []preparedTaskLink
	if len(incomingLinks) > 0 {
		preparedLinks, err = prepareTaskLinksTx(ctx, q, workspaceID, "", incomingLinks, nil)
		if err != nil {
			return TaskResource{}, err
		}
	}

	var preparedWaiting []preparedTaskWaitingOn
	if len(params.WaitingOn) > 0 && s.taskWaitingEnabled {
		preparedWaiting, err = prepareTaskWaitingOnTx(ctx, q, workspaceID, "", params.WaitingOn, nil)
		if err != nil {
			return TaskResource{}, err
		}
	}

	pos, err := s.computePositionTx(ctx, q, workspaceID, targetCol.ID, parentID.String, "", params.BeforeID, params.AfterID, placement)
	if err != nil {
		return TaskResource{}, err
	}

	taskID, err := id.New(id.PrefixTask)
	if err != nil {
		return TaskResource{}, err
	}
	taskNumber, err := q.AllocateTaskNumber(ctx, workspaceID)
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: allocate task number: %w", err)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var completedAt sql.NullString
	if !parentID.Valid && targetCol.Role == ColumnRoleDone {
		completedAt = sql.NullString{String: nowStr, Valid: true}
	}

	var (
		reminderKind   string
		reminderOffset sql.NullInt64
		reminderTime   sql.NullString
	)
	if params.Reminder != nil {
		reminderKind, reminderOffset, reminderTime, err = NormalizeReminder(*params.Reminder, dueDate.Valid, dueTime.Valid)
		if err != nil {
			return TaskResource{}, err
		}
	} else {
		defaults := s.resolveReminderDefaults(ctx, workspaceID)
		reminderKind, reminderOffset, reminderTime = DefaultReminderColumns(defaults, dueDate.Valid, dueTime.Valid)
	}

	row, err := q.InsertTask(ctx, sqlcgen.InsertTaskParams{
		ID:                    taskID,
		WorkspaceID:           workspaceID,
		TaskNumber:            taskNumber,
		ParentID:              parentID,
		ColumnID:              targetCol.ID,
		Position:              pos,
		Title:                 title,
		Description:           params.Description,
		Priority:              priority,
		DueDate:               dueDate,
		DueTime:               dueTime,
		ScheduledDueDate:      dueDate,
		ScheduledDueTime:      dueTime,
		StartDate:             startDate,
		RecurrenceFreq:        recFreq,
		RecurrenceInterval:    recInterval,
		RecurrenceWeekdays:    recWeekdays,
		ShowDaysBeforeDue:     showDays,
		RecurrenceAnchorDate:  recAnchor,
		ReminderKind:          reminderKind,
		ReminderOffsetMinutes: reminderOffset,
		ReminderTime:          reminderTime,
		FollowKind:            followKind,
		FollowEventID:         followEventID,
		FollowEventUid:        followEventUID,
		FollowContactID:       followContactID,
		FollowShowDaysBefore:  followShowDaysBefore,
		CompletedAt:           completedAt,
		CreatedAt:             nowStr,
		UpdatedAt:             nowStr,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: insert task: %w", err)
	}
	if followKind != "" && followTimezone != "" {
		row, err = q.UpdateTaskFollowFields(ctx, sqlcgen.UpdateTaskFollowFieldsParams{
			FollowKind:           followKind,
			FollowEventID:        followEventID,
			FollowEventUid:       followEventUID,
			FollowContactID:      followContactID,
			FollowShowDaysBefore: followShowDaysBefore,
			FollowEventDeleted:   0,
			FollowTimezone:       followTimezone,
			WorkspaceID:          workspaceID,
			ID:                   row.ID,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: persist follow timezone: %w", err)
		}
	}
	if len(normalizedTags) > 0 {
		if _, err := s.replaceTaskTagsTx(ctx, q, workspaceID, row.ID, normalizedTags, nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedLinks) > 0 {
		if err := replaceTaskLinksTx(ctx, q, workspaceID, row.ID, preparedLinks, nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedWaiting) > 0 {
		if err := replaceTaskWaitingOnTx(ctx, q, workspaceID, row.ID, preparedWaiting, nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if err := s.indexTaskTx(ctx, q, row); err != nil {
		return TaskResource{}, err
	}
	res, err := taskResourceFromRow(row)
	if err != nil {
		return TaskResource{}, err
	}
	if len(normalizedTags) > 0 {
		if err := s.attachTaskTagsTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedLinks) > 0 {
		if err := s.attachTaskLinksTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if len(preparedWaiting) > 0 {
		if err := s.attachTaskWaitingOnTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if followKind != "" {
		if err := s.attachTaskFollowInfoTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, row.ID, row.ParentID.String, res.ETag, wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	return res, nil
}

// UpdateTask applies partial updates to a task, requiring If-Match.
func (s *Service) UpdateTask(ctx context.Context, principal *authctx.Principal, idOrRef string, params UpdateTaskParams) (TaskResource, error) {
	var out TaskResource
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutationTx(ctx, q, principal); err != nil {
			return err
		}
		row, err := resolveTaskTx(ctx, q, principal.WorkspaceID, idOrRef)
		if err != nil {
			return err
		}
		if row.DeletedAt.Valid {
			return ErrNotFound
		}
		// Check Workspace ownership above before If-Match to avoid existence oracles.
		if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), true); err != nil {
			return err
		}

		title := row.Title
		if params.Title != nil {
			trimmed := strings.TrimSpace(*params.Title)
			if trimmed == "" {
				return fmt.Errorf("%w: title cannot be empty", ErrValidation)
			}
			if len(trimmed) > 500 {
				return fmt.Errorf("%w: title exceeds 500 characters", ErrValidation)
			}
			title = trimmed
		}
		description := row.Description
		if params.Description != nil {
			description = *params.Description
		}
		priority := row.Priority
		if params.Priority != nil {
			priority, err = validatePriority(*params.Priority)
			if err != nil {
				return err
			}
		}

		dueDate := row.DueDate
		dueTime := row.DueTime
		schedDueDate := row.ScheduledDueDate
		schedDueTime := row.ScheduledDueTime
		if params.DueDate != nil {
			raw := strings.TrimSpace(*params.DueDate)
			if raw == "" {
				dueDate = sql.NullString{}
				dueTime = sql.NullString{}
				schedDueDate = sql.NullString{}
				schedDueTime = sql.NullString{}
			} else {
				d, err := validateDate(raw)
				if err != nil {
					return err
				}
				dueDate = sql.NullString{String: d, Valid: true}
				schedDueDate = dueDate
			}
		}
		if params.DueTime != nil {
			raw := strings.TrimSpace(*params.DueTime)
			if raw == "" {
				dueTime = sql.NullString{}
				schedDueTime = sql.NullString{}
			} else {
				if !dueDate.Valid {
					return fmt.Errorf("%w: due_time requires due_date", ErrValidation)
				}
				tm, err := validateTime(raw)
				if err != nil {
					return err
				}
				dueTime = sql.NullString{String: tm, Valid: true}
				schedDueTime = dueTime
			}
		}

		startDate := row.StartDate
		if params.StartDate != nil {
			raw := strings.TrimSpace(*params.StartDate)
			if raw == "" {
				startDate = sql.NullString{}
			} else {
				sd, err := validateDate(raw)
				if err != nil {
					return err
				}
				startDate = sql.NullString{String: sd, Valid: true}
			}
		}

		today, loc, resolvedFollowTZ := s.resolveFollowTodayAndLoc(ctx, principal.WorkspaceID, row.FollowTimezone, params.Timezone)
		wasReturned := IsReturnedRecurring(row, today)

		recFreq := row.RecurrenceFreq
		recInterval := row.RecurrenceInterval
		recWeekdays := row.RecurrenceWeekdays
		showDays := row.ShowDaysBeforeDue
		returnDate := row.ReturnDate
		recAnchor := row.RecurrenceAnchorDate
		if params.Recurrence != nil {
			rule, rErr := NormalizeRecurrence(*params.Recurrence)
			if rErr != nil {
				return rErr
			}
			if rule != nil && row.ParentID.Valid {
				return fmt.Errorf("%w: subtasks cannot repeat", ErrValidation)
			}
			recFreq, recInterval, recWeekdays, showDays = recurrenceToRowColumns(rule)
			if rule == nil {
				returnDate = sql.NullString{}
				recAnchor = sql.NullString{}
			} else {
				recAnchor = schedDueDate
				// Enabling recurrence switches "Show on Board from" to the repeat return schedule;
				// clear any previously stored one-off start_date unless caller explicitly passed one.
				if params.StartDate == nil {
					startDate = sql.NullString{}
				}
			}
		} else if params.DueDate != nil && recFreq.Valid && strings.TrimSpace(recFreq.String) != "" {
			recAnchor = schedDueDate
		}
		if recFreq.Valid && strings.TrimSpace(recFreq.String) != "" {
			if !dueDate.Valid {
				return fmt.Errorf("%w: recurring tasks require a due_date", ErrValidation)
			}
			if startDate.Valid {
				return fmt.Errorf("%w: recurring tasks cannot set start_date", ErrValidation)
			}
		}

		followKind := row.FollowKind
		followEventID := row.FollowEventID
		followEventUID := row.FollowEventUid
		followContactID := row.FollowContactID
		followShowDaysBefore := row.FollowShowDaysBefore
		followEventDeleted := row.FollowEventDeleted
		followTimezone := row.FollowTimezone
		autoLinkEventID := ""
		autoLinkContactID := ""

		if params.Follow != nil {
			kind := strings.ToLower(strings.TrimSpace(params.Follow.Kind))
			if kind == "" || kind == FollowKindNone {
				followKind = ""
				followEventID = sql.NullString{}
				followEventUID = sql.NullString{}
				followContactID = sql.NullString{}
				followShowDaysBefore = sql.NullInt64{}
				followEventDeleted = 0
				followTimezone = ""
				if !recFreq.Valid || strings.TrimSpace(recFreq.String) == "" {
					returnDate = sql.NullString{}
				}
			} else {
				if row.ParentID.Valid {
					return fmt.Errorf("%w: subtasks cannot follow events or birthdays", ErrValidation)
				}
				if params.Recurrence != nil && recFreq.Valid && strings.TrimSpace(recFreq.String) != "" {
					return fmt.Errorf("%w: following tasks cannot set manual recurrence", ErrValidation)
				}
				switch kind {
				case FollowKindEvent:
					resolved, fErr := s.resolveEventFollowInputTx(ctx, q, principal.WorkspaceID, *params.Follow, today, loc)
					if fErr != nil {
						return fErr
					}
					if resolved != nil {
						sameFollowedEvent := row.FollowKind == FollowKindEvent &&
							row.FollowEventID.Valid && row.FollowEventID.String == resolved.Event.ID &&
							row.DueDate.Valid &&
							params.DueDate == nil && params.DueTime == nil
						// Switching to event-following replaces any manual recurrence.
						recFreq = sql.NullString{}
						recInterval = 1
						recWeekdays = ""
						showDays = sql.NullInt64{}
						recAnchor = sql.NullString{}
						followKind = FollowKindEvent
						followEventID = sql.NullString{String: resolved.Event.ID, Valid: true}
						followEventUID = nullStrIfNonEmpty(resolved.Event.Uid)
						followContactID = sql.NullString{}
						followShowDaysBefore = resolved.ShowDaysBefore
						followEventDeleted = 0
						followTimezone = resolvedFollowTZ
						if sameFollowedEvent {
							// Only lead-time changed on the same followed event: preserve snooze & cycle.
							baseDue := schedDueDate
							if !baseDue.Valid || strings.TrimSpace(baseDue.String) == "" {
								baseDue = dueDate
							}
							if !row.CompletedAt.Valid || wasReturned {
								startDate = computeFollowStartDate(baseDue.String, followShowDaysBefore)
							}
						} else {
							dueDate = resolved.DueDate
							dueTime = resolved.DueTime
							schedDueDate = resolved.DueDate
							schedDueTime = resolved.DueTime
							startDate = resolved.StartDate
							autoLinkEventID = resolved.Event.ID
						}
					}
				case FollowKindBirthday:
					resolved, fErr := s.resolveBirthdayFollowInputTx(ctx, q, principal.WorkspaceID, *params.Follow, today, loc)
					if fErr != nil {
						return fErr
					}
					if resolved != nil {
						sameFollowedBirthday := row.FollowKind == FollowKindBirthday &&
							row.FollowContactID.Valid && row.FollowContactID.String == resolved.Contact.ID &&
							row.DueDate.Valid &&
							params.DueDate == nil && params.DueTime == nil
						// Switching to birthday-following replaces any manual recurrence.
						recFreq = sql.NullString{}
						recInterval = 1
						recWeekdays = ""
						showDays = sql.NullInt64{}
						recAnchor = sql.NullString{}
						followKind = FollowKindBirthday
						followEventID = sql.NullString{}
						followEventUID = sql.NullString{}
						followContactID = sql.NullString{String: resolved.Contact.ID, Valid: true}
						followShowDaysBefore = resolved.ShowDaysBefore
						followEventDeleted = 0
						followTimezone = resolvedFollowTZ
						if sameFollowedBirthday {
							baseDue := schedDueDate
							if !baseDue.Valid || strings.TrimSpace(baseDue.String) == "" {
								baseDue = dueDate
							}
							if !row.CompletedAt.Valid || wasReturned {
								startDate = computeFollowStartDate(baseDue.String, followShowDaysBefore)
							}
						} else {
							dueDate = resolved.DueDate
							dueTime = sql.NullString{}
							schedDueDate = resolved.DueDate
							schedDueTime = sql.NullString{}
							startDate = resolved.StartDate
							autoLinkContactID = resolved.Contact.ID
						}
					}
				default:
					return fmt.Errorf("%w: unsupported follow kind %q", ErrValidation, params.Follow.Kind)
				}
			}
		} else if row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday || row.FollowEventDeleted != 0 {
			if params.DueDate != nil || params.DueTime != nil || (params.Recurrence != nil && recFreq.Valid && strings.TrimSpace(recFreq.String) != "") {
				// Story 70 & heal-safety: editing a following or event-deleted task's due date
				// or setting a manual repeat permanently clears follow state and prevents future
				// UID re-attaches from overriding the user's own schedule.
				followKind = ""
				followEventID = sql.NullString{}
				followEventUID = sql.NullString{}
				followContactID = sql.NullString{}
				followShowDaysBefore = sql.NullInt64{}
				followEventDeleted = 0
				followTimezone = ""
				if !recFreq.Valid || strings.TrimSpace(recFreq.String) == "" {
					returnDate = sql.NullString{}
				}
			}
		}
		followChanged := followKind != row.FollowKind ||
			followEventID != row.FollowEventID ||
			followEventUID != row.FollowEventUid ||
			followContactID != row.FollowContactID ||
			followShowDaysBefore != row.FollowShowDaysBefore ||
			followEventDeleted != row.FollowEventDeleted ||
			followTimezone != row.FollowTimezone

		columnID := row.ColumnID
		previousColumnID := row.PreviousColumnID
		position := row.Position
		completedAt := row.CompletedAt
		nowStr := db.FormatTime(s.clock.Now().UTC())
		movedIntoDone := false

		if wasReturned {
			completedAt = sql.NullString{}
			returnDate = sql.NullString{}
			previousColumnID = sql.NullString{}
			if !row.ParentID.Valid {
				columnID, err = resolveRestoredColumnIDTx(ctx, q, principal.WorkspaceID, row.PreviousColumnID)
				if err != nil {
					return err
				}
				if params.ColumnID == nil || strings.TrimSpace(*params.ColumnID) == "" || strings.TrimSpace(*params.ColumnID) == columnID {
					position, err = s.computePositionTx(ctx, q, principal.WorkspaceID, columnID, "", row.ID, "", "", "top")
					if err != nil {
						return err
					}
				}
			}
		}

		if params.ColumnID != nil && strings.TrimSpace(*params.ColumnID) != "" && strings.TrimSpace(*params.ColumnID) != columnID {
			if row.ParentID.Valid {
				return fmt.Errorf("%w: subtasks inherit their parent's Column", ErrValidation)
			}
			destCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
				WorkspaceID: principal.WorkspaceID,
				ID:          strings.TrimSpace(*params.ColumnID),
			})
			if errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return err
			}
			oldCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
				WorkspaceID: principal.WorkspaceID,
				ID:          columnID,
			})
			if err != nil {
				return err
			}
			position, err = s.computePositionTx(ctx, q, principal.WorkspaceID, destCol.ID, "", row.ID, "", "", "top")
			if err != nil {
				return err
			}
			columnID = destCol.ID
			if destCol.Role == ColumnRoleDone && oldCol.Role != ColumnRoleDone {
				movedIntoDone = true
				previousColumnID = sql.NullString{String: oldCol.ID, Valid: true}
				if !completedAt.Valid {
					completedAt = sql.NullString{String: nowStr, Valid: true}
				}
				if recFreq.Valid && strings.TrimSpace(recFreq.String) != "" {
					cand := row
					cand.DueDate = dueDate
					cand.DueTime = dueTime
					cand.ScheduledDueDate = schedDueDate
					cand.ScheduledDueTime = schedDueTime
					cand.RecurrenceFreq = recFreq
					cand.RecurrenceInterval = recInterval
					cand.RecurrenceWeekdays = recWeekdays
					cand.ShowDaysBeforeDue = showDays
					cand.RecurrenceAnchorDate = recAnchor
					dueDate, dueTime, schedDueDate, schedDueTime, returnDate, err = s.applyRecurringCompletionTx(ctx, q, principal.WorkspaceID, cand, today, nowStr)
					if err != nil {
						return err
					}
				} else if followKind == FollowKindEvent {
					cand := row
					cand.DueDate = dueDate
					cand.DueTime = dueTime
					cand.ScheduledDueDate = schedDueDate
					cand.ScheduledDueTime = schedDueTime
					cand.StartDate = startDate
					cand.FollowKind = followKind
					cand.FollowEventID = followEventID
					cand.FollowEventUid = followEventUID
					cand.FollowShowDaysBefore = followShowDaysBefore
					dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyEventFollowCompletionTx(ctx, q, principal.WorkspaceID, cand, today, loc, nowStr)
					if err != nil {
						return err
					}
				} else if followKind == FollowKindBirthday {
					cand := row
					cand.DueDate = dueDate
					cand.DueTime = dueTime
					cand.ScheduledDueDate = schedDueDate
					cand.ScheduledDueTime = schedDueTime
					cand.StartDate = startDate
					cand.FollowKind = followKind
					cand.FollowContactID = followContactID
					cand.FollowShowDaysBefore = followShowDaysBefore
					dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyBirthdayFollowCompletionTx(ctx, q, principal.WorkspaceID, cand, today, nowStr)
					if err != nil {
						return err
					}
				}
			} else if destCol.Role != ColumnRoleDone && oldCol.Role == ColumnRoleDone && !wasReturned {
				wasRepeating := recurrenceFromRow(row) != nil || row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday
				if row.CompletedAt.Valid && wasRepeating && params.DueDate == nil && params.Follow == nil {
					dueDate, dueTime, schedDueDate, schedDueTime, err = revertRecurringCompletionTx(ctx, q, principal.WorkspaceID, row)
					if err != nil {
						return err
					}
					if (row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday) && params.StartDate == nil {
						baseDue := schedDueDate
						if !baseDue.Valid {
							baseDue = dueDate
						}
						startDate = computeFollowStartDate(baseDue.String, followShowDaysBefore)
					}
				} else if row.CompletedAt.Valid && wasRepeating {
					_, _, _, _, err = revertRecurringCompletionTx(ctx, q, principal.WorkspaceID, row)
					if err != nil {
						return err
					}
				}
				previousColumnID = sql.NullString{}
				completedAt = sql.NullString{}
				returnDate = sql.NullString{}
			}
		} else if completedAt.Valid && returnDate.Valid && recFreq.Valid && (params.Recurrence != nil || params.DueDate != nil) {
			// Task is resting in Done waiting to return, and user adjusted its
			// recurrence rule or next due date: recompute return_date to stay consistent.
			cand := row
			cand.RecurrenceFreq = recFreq
			cand.RecurrenceInterval = recInterval
			cand.RecurrenceWeekdays = recWeekdays
			cand.ShowDaysBeforeDue = showDays
			if rule := recurrenceFromRow(cand); rule != nil && dueDate.Valid {
				completedDay := today
				if ts, pErr := time.Parse(time.RFC3339Nano, completedAt.String); pErr == nil {
					completedDay = ts.In(loc).Format("2006-01-02")
				}
				weekStart := s.resolveWeekStart(ctx, principal.WorkspaceID)
				if newRet, cErr := ComputeReturnDate(dueDate.String, completedDay, *rule, weekStart); cErr == nil {
					returnDate = sql.NullString{String: newRet, Valid: true}
				}
			}
		} else if completedAt.Valid && returnDate.Valid && (followKind == FollowKindEvent || followKind == FollowKindBirthday) && params.Follow != nil && dueDate.Valid {
			completedDay := today
			if ts, pErr := time.Parse(time.RFC3339Nano, completedAt.String); pErr == nil {
				completedDay = ts.In(loc).Format("2006-01-02")
			}
			weekStart := s.resolveWeekStart(ctx, principal.WorkspaceID)
			if newRet, cErr := computeFollowReturnDate(dueDate.String, completedDay, followShowDaysBefore, weekStart); cErr == nil {
				returnDate = sql.NullString{String: newRet, Valid: true}
			}
		}

		var normalizedTags []string
		if params.Tags != nil {
			normalizedTags, err = normalizeTaskTags(*params.Tags)
			if err != nil {
				return err
			}
		}

		var preparedLinks []preparedTaskLink
		replaceLinks := params.Links != nil
		if params.Links != nil || autoLinkEventID != "" || autoLinkContactID != "" {
			existingLinks, lErr := q.ListTaskLinksByTask(ctx, sqlcgen.ListTaskLinksByTaskParams{
				WorkspaceID: principal.WorkspaceID,
				TaskID:      row.ID,
			})
			if lErr != nil {
				return fmt.Errorf("tasks: list existing links: %w", lErr)
			}
			if params.Links != nil {
				incoming := append([]TaskLinkInput(nil), *params.Links...)
				if autoLinkEventID != "" {
					hasLink := false
					for _, l := range incoming {
						if strings.EqualFold(strings.TrimSpace(l.Kind), LinkKindEvent) && strings.TrimSpace(l.TargetID) == autoLinkEventID {
							hasLink = true
							break
						}
					}
					if !hasLink {
						incoming = append(incoming, TaskLinkInput{Kind: LinkKindEvent, TargetID: autoLinkEventID})
					}
				}
				if autoLinkContactID != "" {
					hasLink := false
					for _, l := range incoming {
						if strings.EqualFold(strings.TrimSpace(l.Kind), LinkKindContact) && strings.TrimSpace(l.TargetID) == autoLinkContactID {
							hasLink = true
							break
						}
					}
					if !hasLink {
						incoming = append(incoming, TaskLinkInput{Kind: LinkKindContact, TargetID: autoLinkContactID})
					}
				}
				preparedLinks, err = prepareTaskLinksTx(ctx, q, principal.WorkspaceID, row.ID, incoming, existingLinks)
				if err != nil {
					return err
				}
			} else if autoLinkEventID != "" || autoLinkContactID != "" {
				var missing []TaskLinkInput
				if autoLinkEventID != "" {
					hasLink := false
					for _, el := range existingLinks {
						if el.TargetKind == LinkKindEvent && (el.TargetID == autoLinkEventID || (followEventUID.Valid && el.CalendarEventUid == followEventUID.String)) {
							hasLink = true
							break
						}
					}
					if !hasLink {
						missing = append(missing, TaskLinkInput{Kind: LinkKindEvent, TargetID: autoLinkEventID})
					}
				}
				if autoLinkContactID != "" {
					hasLink := false
					for _, el := range existingLinks {
						if el.TargetKind == LinkKindContact && el.TargetID == autoLinkContactID {
							hasLink = true
							break
						}
					}
					if !hasLink {
						missing = append(missing, TaskLinkInput{Kind: LinkKindContact, TargetID: autoLinkContactID})
					}
				}
				if len(missing) > 0 {
					incoming := make([]TaskLinkInput, 0, len(existingLinks)+len(missing))
					for _, el := range existingLinks {
						incoming = append(incoming, TaskLinkInput{Kind: el.TargetKind, TargetID: el.TargetID})
					}
					incoming = append(incoming, missing...)
					preparedLinks, err = prepareTaskLinksTx(ctx, q, principal.WorkspaceID, row.ID, incoming, existingLinks)
					if err != nil {
						return err
					}
					replaceLinks = true
				}
			}
		}

		var preparedWaiting []preparedTaskWaitingOn
		replaceWaiting := params.WaitingOn != nil && s.taskWaitingEnabled
		if replaceWaiting {
			existingWaiting, wErr := q.ListTaskWaitingOnByTask(ctx, sqlcgen.ListTaskWaitingOnByTaskParams{
				WorkspaceID: principal.WorkspaceID,
				TaskID:      row.ID,
			})
			if wErr != nil {
				return fmt.Errorf("tasks: list existing waiting_on: %w", wErr)
			}
			preparedWaiting, err = prepareTaskWaitingOnTx(ctx, q, principal.WorkspaceID, row.ID, *params.WaitingOn, existingWaiting)
			if err != nil {
				return err
			}
		}

		reminderKind, reminderOffset, reminderTime, err := resolveReminderOnScheduleChange(
			s.resolveReminderDefaults(ctx, principal.WorkspaceID),
			row.DueDate, row.DueTime,
			row.ReminderKind, row.ReminderOffsetMinutes, row.ReminderTime,
			dueDate, dueTime,
			params.Reminder,
		)
		if err != nil {
			return err
		}
		reminderChanged := reminderKind != row.ReminderKind ||
			reminderOffset != row.ReminderOffsetMinutes ||
			reminderTime != row.ReminderTime
		scheduleChanged := dueDate != row.DueDate ||
			dueTime != row.DueTime ||
			movedIntoDone ||
			(!wasReturned && (completedAt != row.CompletedAt || returnDate != row.ReturnDate))

		updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
			ColumnID:             columnID,
			PreviousColumnID:     previousColumnID,
			Position:             position,
			Title:                title,
			Description:          description,
			Priority:             priority,
			DueDate:              dueDate,
			DueTime:              dueTime,
			ScheduledDueDate:     schedDueDate,
			ScheduledDueTime:     schedDueTime,
			StartDate:            startDate,
			RecurrenceFreq:       recFreq,
			RecurrenceInterval:   recInterval,
			RecurrenceWeekdays:   recWeekdays,
			ShowDaysBeforeDue:    showDays,
			ReturnDate:           returnDate,
			RecurrenceAnchorDate: recAnchor,
			CompletedAt:          completedAt,
			UpdatedAt:            nowStr,
			WorkspaceID:          principal.WorkspaceID,
			ID:                   row.ID,
		})
		if err != nil {
			return fmt.Errorf("tasks: update task: %w", err)
		}
		if reminderChanged {
			updated, err = q.UpdateTaskReminder(ctx, sqlcgen.UpdateTaskReminderParams{
				ReminderKind:          reminderKind,
				ReminderOffsetMinutes: reminderOffset,
				ReminderTime:          reminderTime,
				WorkspaceID:           principal.WorkspaceID,
				ID:                    row.ID,
			})
			if err != nil {
				return fmt.Errorf("tasks: update task reminder: %w", err)
			}
		}
		if followChanged {
			updated, err = q.UpdateTaskFollowFields(ctx, sqlcgen.UpdateTaskFollowFieldsParams{
				FollowKind:           followKind,
				FollowEventID:        followEventID,
				FollowEventUid:       followEventUID,
				FollowContactID:      followContactID,
				FollowShowDaysBefore: followShowDaysBefore,
				FollowEventDeleted:   followEventDeleted,
				FollowTimezone:       followTimezone,
				WorkspaceID:          principal.WorkspaceID,
				ID:                   row.ID,
			})
			if err != nil {
				return fmt.Errorf("tasks: update task follow fields: %w", err)
			}
		}
		if reminderChanged || scheduleChanged {
			if err := s.clearTaskReminderPushesTx(ctx, q, principal.WorkspaceID, row.ID); err != nil {
				return err
			}
		}
		if params.Tags != nil {
			if _, err := s.replaceTaskTagsTx(ctx, q, principal.WorkspaceID, updated.ID, normalizedTags, nowStr); err != nil {
				return err
			}
		}
		if replaceLinks {
			if err := replaceTaskLinksTx(ctx, q, principal.WorkspaceID, updated.ID, preparedLinks, nowStr); err != nil {
				return err
			}
		}
		if replaceWaiting {
			if err := replaceTaskWaitingOnTx(ctx, q, principal.WorkspaceID, updated.ID, preparedWaiting, nowStr); err != nil {
				return err
			}
		}
		if err := s.indexTaskTx(ctx, q, updated); err != nil {
			return err
		}
		if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
			return err
		}
		if !row.ParentID.Valid && wasReturned {
			if err := s.resetSubtasksOnReturnTx(ctx, q, principal.WorkspaceID, row.ID, columnID, nowStr); err != nil {
				return err
			}
		}
		if !row.ParentID.Valid && movedIntoDone {
			cascaded, err := s.cascadeCompleteSubtasksTx(ctx, q, principal.WorkspaceID, row.ID, columnID, nowStr)
			if err != nil {
				return err
			}
			if err := s.clearTaskReminderPushesTx(ctx, q, principal.WorkspaceID, cascaded...); err != nil {
				return err
			}
			completedIDs := append([]string{row.ID}, cascaded...)
			touched, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, principal.WorkspaceID, nowStr, completedIDs...)
			if err != nil {
				return err
			}
			if tRow, ok := touched[updated.ID]; ok {
				updated = tRow
			}
		}
		if !row.ParentID.Valid && columnID != row.ColumnID {
			if err := s.syncSubtaskColumnsTx(ctx, q, principal.WorkspaceID, row.ID, columnID, nowStr); err != nil {
				return err
			}
		}
		out, err = taskResourceFromRow(updated)
		if err != nil {
			return err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, principal.WorkspaceID, &out); err != nil {
			return err
		}
		return nil
	})
	return out, err
}

// DeleteTask soft-deletes a task and its Subtasks (moves to Trash).
func (s *Service) DeleteTask(ctx context.Context, principal *authctx.Principal, idOrRef, ifMatch string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutationTx(ctx, q, principal); err != nil {
			return err
		}
		row, err := resolveTaskTx(ctx, q, principal.WorkspaceID, idOrRef)
		if err != nil {
			return err
		}
		if row.DeletedAt.Valid {
			return ErrNotFound
		}
		if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		deleted, err := q.SoftDeleteTaskTree(ctx, sqlcgen.SoftDeleteTaskTreeParams{
			DeletedAt:   sql.NullString{String: nowStr, Valid: true},
			UpdatedAt:   nowStr,
			WorkspaceID: principal.WorkspaceID,
			ID:          row.ID,
			ParentID:    sql.NullString{String: row.ID, Valid: true},
		})
		if err != nil {
			return fmt.Errorf("tasks: soft delete: %w", err)
		}
		deletedIDs := make([]string, 0, len(deleted))
		for _, item := range deleted {
			deletedIDs = append(deletedIDs, item.ID)
			if err := s.clearTaskReminderPushesTx(ctx, q, principal.WorkspaceID, item.ID); err != nil {
				return err
			}
			if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpDelete); err != nil {
				return err
			}
		}
		if _, err := s.notifyWaitingTasksForBlockersTx(ctx, q, principal.WorkspaceID, nowStr, deletedIDs...); err != nil {
			return err
		}
		return nil
	})
}

// CompleteTaskTx checks off a task inside the caller's write transaction, moving top-level
// tasks into Done while remembering previous_column_id, cascading check-off to open Subtasks,
// and advancing schedule-based recurring tasks with completion history and return_date.
func (s *Service) CompleteTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch, queryTZ string) (CompleteTaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return CompleteTaskResource{}, err
	}
	doneCol, err := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
		WorkspaceID: workspaceID,
		Role:        ColumnRoleDone,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err != nil {
		return CompleteTaskResource{}, err
	}

	today, loc, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, queryTZ)
	wasReturned := IsReturnedRecurring(row, today)

	if row.CompletedAt.Valid && !wasReturned && (row.ParentID.Valid || row.ColumnID == doneCol.ID) {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return CompleteTaskResource{}, err
		}
		return CompleteTaskResource{TaskResource: res}, nil
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	columnID := row.ColumnID
	previousColumnID := row.PreviousColumnID
	position := row.Position

	if !row.ParentID.Valid {
		if wasReturned {
			restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
			if rErr != nil {
				return CompleteTaskResource{}, rErr
			}
			previousColumnID = sql.NullString{String: restoredColID, Valid: true}
			columnID = doneCol.ID
		} else if row.ColumnID != doneCol.ID {
			previousColumnID = sql.NullString{String: row.ColumnID, Valid: true}
			columnID = doneCol.ID
		}
	}

	dueDate := row.DueDate
	dueTime := row.DueTime
	schedDueDate := row.ScheduledDueDate
	schedDueTime := row.ScheduledDueTime
	startDate := row.StartDate
	returnDate := row.ReturnDate
	if recurrenceFromRow(row) != nil {
		dueDate, dueTime, schedDueDate, schedDueTime, returnDate, err = s.applyRecurringCompletionTx(ctx, q, workspaceID, row, today, nowStr)
		if err != nil {
			return CompleteTaskResource{}, err
		}
	} else if row.FollowKind == FollowKindEvent {
		dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyEventFollowCompletionTx(ctx, q, workspaceID, row, today, loc, nowStr)
		if err != nil {
			return CompleteTaskResource{}, err
		}
	} else if row.FollowKind == FollowKindBirthday {
		dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyBirthdayFollowCompletionTx(ctx, q, workspaceID, row, today, nowStr)
		if err != nil {
			return CompleteTaskResource{}, err
		}
	}

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             columnID,
		PreviousColumnID:     previousColumnID,
		Position:             position,
		Title:                row.Title,
		Description:          row.Description,
		Priority:             row.Priority,
		DueDate:              dueDate,
		DueTime:              dueTime,
		ScheduledDueDate:     schedDueDate,
		ScheduledDueTime:     schedDueTime,
		StartDate:            startDate,
		RecurrenceFreq:       row.RecurrenceFreq,
		RecurrenceInterval:   row.RecurrenceInterval,
		RecurrenceWeekdays:   row.RecurrenceWeekdays,
		ShowDaysBeforeDue:    row.ShowDaysBeforeDue,
		ReturnDate:           returnDate,
		RecurrenceAnchorDate: row.RecurrenceAnchorDate,
		CompletedAt:          sql.NullString{String: nowStr, Valid: true},
		UpdatedAt:            nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return CompleteTaskResource{}, fmt.Errorf("tasks: complete task: %w", err)
	}
	if dueTime.Valid != row.DueTime.Valid {
		remKind, remOff, remTime, rErr := resolveReminderOnScheduleChange(
			s.resolveReminderDefaults(ctx, workspaceID),
			row.DueDate, row.DueTime,
			row.ReminderKind, row.ReminderOffsetMinutes, row.ReminderTime,
			dueDate, dueTime,
			nil,
		)
		if rErr != nil {
			return CompleteTaskResource{}, rErr
		}
		if remKind != updated.ReminderKind || remOff != updated.ReminderOffsetMinutes || remTime != updated.ReminderTime {
			updated, err = q.UpdateTaskReminder(ctx, sqlcgen.UpdateTaskReminderParams{
				ReminderKind:          remKind,
				ReminderOffsetMinutes: remOff,
				ReminderTime:          remTime,
				WorkspaceID:           workspaceID,
				ID:                    row.ID,
			})
			if err != nil {
				return CompleteTaskResource{}, fmt.Errorf("tasks: update reminder on complete: %w", err)
			}
		}
	}
	if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
		return CompleteTaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return CompleteTaskResource{}, err
	}
	var cascaded []string
	if !row.ParentID.Valid {
		if wasReturned {
			// Subtasks were effectively open upon return; reopen them first so
			// cascadeCompleteSubtasksTx records them cleanly for Undo.
			if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return CompleteTaskResource{}, err
			}
		}
		cascaded, err = s.cascadeCompleteSubtasksTx(ctx, q, workspaceID, row.ID, columnID, nowStr)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, cascaded...); err != nil {
			return CompleteTaskResource{}, err
		}
		if columnID != row.ColumnID {
			if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return CompleteTaskResource{}, err
			}
		}
	}
	completedIDs := append([]string{row.ID}, cascaded...)
	touched, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, completedIDs...)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if tRow, ok := touched[updated.ID]; ok {
		updated = tRow
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return CompleteTaskResource{}, err
	}
	return CompleteTaskResource{
		TaskResource:       out,
		CascadedSubtaskIDs: cascaded,
	}, nil
}

// UncompleteTaskTx unchecks a task inside the caller's write transaction, restoring top-level
// tasks to previous_column_id (or Inbox if that Column was deleted), cleanly removing any
// completion history entry for a waiting recurring task, and optionally reopening
// cascaded Subtasks on Undo.
func (s *Service) UncompleteTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string, params UncompleteTaskParams) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}
	if row.ParentID.Valid && len(params.RestoreSubtaskIDs) > 0 {
		return TaskResource{}, fmt.Errorf("%w: subtasks cannot restore child subtasks", ErrValidation)
	}
	doneCol, err := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
		WorkspaceID: workspaceID,
		Role:        ColumnRoleDone,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return TaskResource{}, ErrNotFound
	}
	if err != nil {
		return TaskResource{}, err
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	today, _, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, params.Timezone)

	if IsReturnedRecurring(row, today) {
		// Already effectively open for the next occurrence: materialize return
		// without deleting prior completion history.
		updated, _, err := s.materializeReturnIfDueTx(ctx, q, workspaceID, row, today, true)
		if err != nil {
			return TaskResource{}, err
		}
		out, err := taskResourceFromRow(updated)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
			return TaskResource{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, out.ETag, wsync.OpUpsert); err != nil {
			return TaskResource{}, err
		}
		return out, nil
	}

	if !row.CompletedAt.Valid && (row.ParentID.Valid || row.ColumnID != doneCol.ID) {
		if len(params.RestoreSubtaskIDs) > 0 {
			if err := s.restoreCascadedSubtasksTx(ctx, q, workspaceID, row.ID, params.RestoreSubtaskIDs, nowStr); err != nil {
				return TaskResource{}, err
			}
		}
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	columnID := row.ColumnID
	position := row.Position

	if !row.ParentID.Valid {
		restoredColID, rErr := resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
		if rErr != nil {
			return TaskResource{}, rErr
		}
		if restoredColID != row.ColumnID {
			columnID = restoredColID
			if !IsValidOrderKey(position) {
				position, err = s.computePositionTx(ctx, q, workspaceID, columnID, "", row.ID, "", "", "top")
				if err != nil {
					return TaskResource{}, err
				}
			}
		}
	}

	dueDate, dueTime, schedDueDate, schedDueTime, err := revertRecurringCompletionTx(ctx, q, workspaceID, row)
	if err != nil {
		return TaskResource{}, err
	}
	startDate := row.StartDate
	if row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday {
		baseDue := schedDueDate
		if !baseDue.Valid {
			baseDue = dueDate
		}
		startDate = computeFollowStartDate(baseDue.String, row.FollowShowDaysBefore)
	}

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             columnID,
		PreviousColumnID:     sql.NullString{},
		Position:             position,
		Title:                row.Title,
		Description:          row.Description,
		Priority:             row.Priority,
		DueDate:              dueDate,
		DueTime:              dueTime,
		ScheduledDueDate:     schedDueDate,
		ScheduledDueTime:     schedDueTime,
		StartDate:            startDate,
		RecurrenceFreq:       row.RecurrenceFreq,
		RecurrenceInterval:   row.RecurrenceInterval,
		RecurrenceWeekdays:   row.RecurrenceWeekdays,
		ShowDaysBeforeDue:    row.ShowDaysBeforeDue,
		ReturnDate:           sql.NullString{},
		RecurrenceAnchorDate: row.RecurrenceAnchorDate,
		CompletedAt:          sql.NullString{},
		UpdatedAt:            nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: uncomplete task: %w", err)
	}
	if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
		return TaskResource{}, err
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return TaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, out.ETag, wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	if !row.ParentID.Valid {
		if columnID != row.ColumnID {
			if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, columnID, nowStr); err != nil {
				return TaskResource{}, err
			}
		}
		if len(params.RestoreSubtaskIDs) > 0 {
			if err := s.restoreCascadedSubtasksTx(ctx, q, workspaceID, row.ID, params.RestoreSubtaskIDs, nowStr); err != nil {
				return TaskResource{}, err
			}
		}
	}
	return out, nil
}

// MoveTaskTx reorders a task within its Column, moves it to another Column, or
// reparents it (nesting at most 1 level deep or promoting a Subtask), syncing
// completion state when crossing into or out of Done and returning any
// cascaded Subtask IDs for Undo.
func (s *Service) MoveTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string, params MoveTaskParams) (CompleteTaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return CompleteTaskResource{}, err
	}

	today, loc, _ := s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, params.Timezone)
	wasReturned := IsReturnedRecurring(row, today)

	beforeID := ""
	if params.BeforeID != nil {
		beforeID = strings.TrimSpace(*params.BeforeID)
	}
	afterID := ""
	if params.AfterID != nil {
		afterID = strings.TrimSpace(*params.AfterID)
	}

	// Only enter reparenting when nesting under a parent or promoting an actual Subtask.
	// A top-level task sending parent_id="" falls through to the normal move path so
	// subtask column sync, Done cascade, and previous_column_id rules apply.
	if params.ParentID != nil && (row.ParentID.Valid || strings.TrimSpace(*params.ParentID) != "") {
		if wasReturned {
			row, _, err = s.materializeReturnIfDueTx(ctx, q, workspaceID, row, today, false)
			if err != nil {
				return CompleteTaskResource{}, err
			}
		}
		moved, err := s.moveTaskParentTx(ctx, q, workspaceID, row, *params.ParentID, params.ColumnID, beforeID, afterID)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		return CompleteTaskResource{TaskResource: moved}, nil
	}

	if row.ParentID.Valid && params.ColumnID != nil && *params.ColumnID != "" && *params.ColumnID != row.ColumnID {
		return CompleteTaskResource{}, fmt.Errorf("%w: subtasks belong to their parent's Column", ErrValidation)
	}

	effectiveOldColID := row.ColumnID
	if !row.ParentID.Valid && wasReturned {
		effectiveOldColID, err = resolveRestoredColumnIDTx(ctx, q, workspaceID, row.PreviousColumnID)
		if err != nil {
			return CompleteTaskResource{}, err
		}
	}

	targetColID := effectiveOldColID
	if params.ColumnID != nil && strings.TrimSpace(*params.ColumnID) != "" {
		targetColID = strings.TrimSpace(*params.ColumnID)
	}
	destCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
		WorkspaceID: workspaceID,
		ID:          targetColID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return CompleteTaskResource{}, ErrNotFound
	}
	if err != nil {
		return CompleteTaskResource{}, err
	}
	oldCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
		WorkspaceID: workspaceID,
		ID:          effectiveOldColID,
	})
	if err != nil {
		return CompleteTaskResource{}, err
	}

	placement := "bottom"
	if destCol.ID != effectiveOldColID {
		placement = "top"
	}
	newPos, err := s.computePositionTx(ctx, q, workspaceID, destCol.ID, row.ParentID.String, row.ID, beforeID, afterID, placement)
	if err != nil {
		return CompleteTaskResource{}, err
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	previousColumnID := row.PreviousColumnID
	completedAt := row.CompletedAt
	dueDate := row.DueDate
	dueTime := row.DueTime
	schedDueDate := row.ScheduledDueDate
	schedDueTime := row.ScheduledDueTime
	startDate := row.StartDate
	returnDate := row.ReturnDate
	if wasReturned {
		completedAt = sql.NullString{}
		returnDate = sql.NullString{}
		previousColumnID = sql.NullString{}
	}
	movedIntoDone := false
	if !row.ParentID.Valid {
		if destCol.Role == ColumnRoleDone && oldCol.Role != ColumnRoleDone {
			movedIntoDone = true
			previousColumnID = sql.NullString{String: oldCol.ID, Valid: true}
			if !completedAt.Valid {
				completedAt = sql.NullString{String: nowStr, Valid: true}
			}
			if recurrenceFromRow(row) != nil {
				dueDate, dueTime, schedDueDate, schedDueTime, returnDate, err = s.applyRecurringCompletionTx(ctx, q, workspaceID, row, today, nowStr)
				if err != nil {
					return CompleteTaskResource{}, err
				}
			} else if row.FollowKind == FollowKindEvent {
				dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyEventFollowCompletionTx(ctx, q, workspaceID, row, today, loc, nowStr)
				if err != nil {
					return CompleteTaskResource{}, err
				}
			} else if row.FollowKind == FollowKindBirthday {
				dueDate, dueTime, schedDueDate, schedDueTime, startDate, returnDate, err = s.applyBirthdayFollowCompletionTx(ctx, q, workspaceID, row, today, nowStr)
				if err != nil {
					return CompleteTaskResource{}, err
				}
			}
		} else if destCol.Role != ColumnRoleDone && oldCol.Role == ColumnRoleDone && !wasReturned {
			if row.CompletedAt.Valid && (recurrenceFromRow(row) != nil || row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday) {
				dueDate, dueTime, schedDueDate, schedDueTime, err = revertRecurringCompletionTx(ctx, q, workspaceID, row)
				if err != nil {
					return CompleteTaskResource{}, err
				}
				if row.FollowKind == FollowKindEvent || row.FollowKind == FollowKindBirthday {
					baseDue := schedDueDate
					if !baseDue.Valid {
						baseDue = dueDate
					}
					startDate = computeFollowStartDate(baseDue.String, row.FollowShowDaysBefore)
				}
			}
			previousColumnID = sql.NullString{}
			completedAt = sql.NullString{}
			returnDate = sql.NullString{}
		}
	}

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             destCol.ID,
		PreviousColumnID:     previousColumnID,
		Position:             newPos,
		Title:                row.Title,
		Description:          row.Description,
		Priority:             row.Priority,
		DueDate:              dueDate,
		DueTime:              dueTime,
		ScheduledDueDate:     schedDueDate,
		ScheduledDueTime:     schedDueTime,
		StartDate:            startDate,
		RecurrenceFreq:       row.RecurrenceFreq,
		RecurrenceInterval:   row.RecurrenceInterval,
		RecurrenceWeekdays:   row.RecurrenceWeekdays,
		ShowDaysBeforeDue:    row.ShowDaysBeforeDue,
		ReturnDate:           returnDate,
		RecurrenceAnchorDate: row.RecurrenceAnchorDate,
		CompletedAt:          completedAt,
		UpdatedAt:            nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return CompleteTaskResource{}, fmt.Errorf("tasks: move task: %w", err)
	}
	if dueDate != row.DueDate || dueTime != row.DueTime || movedIntoDone ||
		(!wasReturned && (completedAt != row.CompletedAt || returnDate != row.ReturnDate)) {
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
			return CompleteTaskResource{}, err
		}
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return CompleteTaskResource{}, err
	}
	var cascaded []string
	if !row.ParentID.Valid && wasReturned {
		if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr); err != nil {
			return CompleteTaskResource{}, err
		}
	}
	if !row.ParentID.Valid && movedIntoDone {
		cascaded, err = s.cascadeCompleteSubtasksTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, cascaded...); err != nil {
			return CompleteTaskResource{}, err
		}
		completedIDs := append([]string{row.ID}, cascaded...)
		touched, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, completedIDs...)
		if err != nil {
			return CompleteTaskResource{}, err
		}
		if tRow, ok := touched[updated.ID]; ok {
			updated = tRow
		}
	}
	if !row.ParentID.Valid && destCol.ID != row.ColumnID {
		if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, destCol.ID, nowStr); err != nil {
			return CompleteTaskResource{}, err
		}
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return CompleteTaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return CompleteTaskResource{}, err
	}
	return CompleteTaskResource{
		TaskResource:       out,
		CascadedSubtaskIDs: cascaded,
	}, nil
}

func (s *Service) syncSubtaskColumnsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, parentID, newColumnID, nowStr string) error {
	moved, err := q.UpdateSubtasksColumnByParent(ctx, sqlcgen.UpdateSubtasksColumnByParentParams{
		ColumnID:    newColumnID,
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ParentID:    sql.NullString{String: parentID, Valid: true},
		ColumnID_2:  newColumnID,
	})
	if err != nil {
		return fmt.Errorf("tasks: sync subtask columns: %w", err)
	}
	for _, sub := range moved {
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) recordTaskChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, taskID, parentID, etag string, op wsync.Op) error {
	ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       PillarName,
		ResourceType: "task",
		ResourceID:   taskID,
		ParentID:     parentID,
		Op:           op,
		ETag:         etag,
	})
	if err != nil {
		return err
	}
	db.AfterCommit(ctx, func() { s.notifyChange(ch) })
	return nil
}

func resolveTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string) (sqlcgen.Task, error) {
	taskID, taskNum, ok := ParseLookup(idOrRef)
	if !ok {
		return sqlcgen.Task{}, ErrNotFound
	}
	var (
		row sqlcgen.Task
		err error
	)
	if taskID != "" {
		row, err = q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{WorkspaceID: workspaceID, ID: taskID})
	} else {
		row, err = q.GetTaskByNumber(ctx, sqlcgen.GetTaskByNumberParams{WorkspaceID: workspaceID, TaskNumber: taskNum})
	}
	if errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.Task{}, ErrNotFound
	}
	return row, err
}

func (s *Service) computePositionTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, columnID, parentID, excludeTaskID, beforeRef, afterRef, placement string,
) (string, error) {
	var rawSiblings []sqlcgen.Task
	var err error
	if parentID != "" {
		rawSiblings, err = q.ListActiveTasksByParent(ctx, sqlcgen.ListActiveTasksByParentParams{
			WorkspaceID: workspaceID,
			ParentID:    sql.NullString{String: parentID, Valid: true},
		})
	} else {
		rawSiblings, err = q.ListActiveTasksInColumn(ctx, sqlcgen.ListActiveTasksInColumnParams{
			WorkspaceID: workspaceID,
			ColumnID:    columnID,
		})
	}
	if err != nil {
		return "", err
	}

	siblings := make([]sqlcgen.Task, 0, len(rawSiblings))
	seenSiblings := make(map[string]struct{}, len(rawSiblings))
	for _, s := range rawSiblings {
		if s.ID == excludeTaskID {
			continue
		}
		siblings = append(siblings, s)
		seenSiblings[s.ID] = struct{}{}
	}

	var beforeID, afterID string
	var beforeRow, afterRow sqlcgen.Task
	if beforeRef != "" {
		t, err := resolveTaskTx(ctx, q, workspaceID, beforeRef)
		if err != nil {
			return "", err
		}
		beforeID = t.ID
		beforeRow = t
	}
	if afterRef != "" {
		t, err := resolveTaskTx(ctx, q, workspaceID, afterRef)
		if err != nil {
			return "", err
		}
		afterID = t.ID
		afterRow = t
	}
	if beforeID != "" && afterID != "" && beforeID == afterID {
		return "", fmt.Errorf("%w: before_id and after_id cannot be the same task", ErrValidation)
	}

	// For top-level Column placement, align sibling ordering with the on-screen
	// Board order so freshly arrived Start-date and returned recurring cards sit
	// at the top and any move or insert relative to them materializes their top
	// position and returned Column permanently.
	// Use realToday for DB materialization so placing a card next to a future
	// Start-date neighbour never prematurely returns a waiting recurring task.
	anyFreshArrival := false
	freshByID := make(map[string]bool)
	returnedByID := make(map[string]bool)
	if parentID == "" {
		realToday, loc := s.resolveToday(ctx, workspaceID, "")
		sortToday := realToday
		if beforeRow.StartDate.Valid && beforeRow.StartDate.String > sortToday {
			sortToday = beforeRow.StartDate.String
		}
		if afterRow.StartDate.Valid && afterRow.StartDate.String > sortToday {
			sortToday = afterRow.StartDate.String
		}
		if beforeRow.ReturnDate.Valid && beforeRow.ReturnDate.String > sortToday {
			sortToday = beforeRow.ReturnDate.String
		}
		if afterRow.ReturnDate.Valid && afterRow.ReturnDate.String > sortToday {
			sortToday = afterRow.ReturnDate.String
		}
		returnedRows, rErr := q.ListReturnedRecurringTasks(ctx, sqlcgen.ListReturnedRecurringTasksParams{
			WorkspaceID: workspaceID,
			Today:       sql.NullString{String: realToday, Valid: true},
		})
		if rErr != nil {
			return "", rErr
		}
		if len(returnedRows) > 0 {
			cols, cErr := q.ListTaskColumns(ctx, workspaceID)
			if cErr != nil {
				return "", cErr
			}
			colByID := make(map[string]sqlcgen.TaskColumn, len(cols))
			inboxColID := ""
			for _, c := range cols {
				colByID[c.ID] = c
				if c.Role == ColumnRoleInbox {
					inboxColID = c.ID
				}
			}
			for _, rr := range returnedRows {
				if rr.ID == excludeTaskID {
					continue
				}
				if effectiveColumnIDForRow(rr, realToday, colByID, inboxColID) != columnID {
					continue
				}
				returnedByID[rr.ID] = true
				if _, exists := seenSiblings[rr.ID]; !exists {
					siblings = append(siblings, rr)
					seenSiblings[rr.ID] = struct{}{}
				}
			}
		}
		if len(siblings) > 0 {
			for _, sib := range siblings {
				if ok, _ := FreshArrivalDate(sib, sortToday, loc); ok {
					freshByID[sib.ID] = true
					anyFreshArrival = true
				}
				if returnedByID[sib.ID] {
					anyFreshArrival = true
				}
			}
			if anyFreshArrival {
				slices.SortFunc(siblings, func(a, b sqlcgen.Task) int {
					aArr, aArrDate := FreshArrivalDate(a, sortToday, loc)
					bArr, bArrDate := FreshArrivalDate(b, sortToday, loc)
					if aArr != bArr {
						if aArr {
							return -1
						}
						return 1
					}
					if aArr && aArrDate != bArrDate {
						return cmp.Compare(bArrDate, aArrDate)
					}
					if c := cmp.Compare(a.Position, b.Position); c != 0 {
						return c
					}
					return cmp.Compare(a.ID, b.ID)
				})
			}
		}
	}

	insertIdx := 0
	if placement == "bottom" {
		insertIdx = len(siblings)
	}
	if beforeID != "" || afterID != "" {
		beforeIdx, afterIdx := -1, -1
		if beforeID != "" {
			beforeIdx = slices.IndexFunc(siblings, func(s sqlcgen.Task) bool { return s.ID == beforeID })
			if beforeIdx < 0 {
				return "", fmt.Errorf("%w: before_id is not in the target Column", ErrValidation)
			}
		}
		if afterID != "" {
			afterIdx = slices.IndexFunc(siblings, func(s sqlcgen.Task) bool { return s.ID == afterID })
			if afterIdx < 0 {
				return "", fmt.Errorf("%w: after_id is not in the target Column", ErrValidation)
			}
		}
		switch {
		case beforeIdx >= 0 && afterIdx >= 0:
			if afterIdx >= beforeIdx {
				return "", fmt.Errorf("%w: after_id must precede before_id", ErrValidation)
			}
			insertIdx = beforeIdx
		case beforeIdx >= 0:
			insertIdx = beforeIdx
		default:
			insertIdx = afterIdx + 1
		}
	}

	if !anyFreshArrival {
		prevPos := ""
		if insertIdx > 0 {
			prevPos = siblings[insertIdx-1].Position
		}
		nextPos := ""
		if insertIdx < len(siblings) {
			nextPos = siblings[insertIdx].Position
		}

		key, err := KeyBetween(prevPos, nextPos)
		if err == nil && !NeedsRebalance(key) {
			return key, nil
		}
	}

	// Rebalance the sibling list cleanly inside the current transaction, bumping
	// versions and recording workspace_changes so delta-sync and SSE clients see the new order.
	nowStr := db.FormatTime(s.clock.Now().UTC())
	rebalanced := InitialKeys(len(siblings) + 1)
	for i, sib := range siblings {
		slot := i
		if i >= insertIdx {
			slot = i + 1
		}
		if returnedByID[sib.ID] {
			upd, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
				ColumnID:             columnID,
				PreviousColumnID:     sql.NullString{},
				Position:             rebalanced[slot],
				Title:                sib.Title,
				Description:          sib.Description,
				Priority:             sib.Priority,
				DueDate:              sib.DueDate,
				DueTime:              sib.DueTime,
				ScheduledDueDate:     sib.ScheduledDueDate,
				ScheduledDueTime:     sib.ScheduledDueTime,
				StartDate:            sib.StartDate,
				RecurrenceFreq:       sib.RecurrenceFreq,
				RecurrenceInterval:   sib.RecurrenceInterval,
				RecurrenceWeekdays:   sib.RecurrenceWeekdays,
				ShowDaysBeforeDue:    sib.ShowDaysBeforeDue,
				ReturnDate:           sql.NullString{},
				RecurrenceAnchorDate: sib.RecurrenceAnchorDate,
				CompletedAt:          sql.NullString{},
				UpdatedAt:            nowStr,
				WorkspaceID:          workspaceID,
				ID:                   sib.ID,
			})
			if err != nil {
				return "", fmt.Errorf("tasks: materialize returned sibling position: %w", err)
			}
			if err := s.recordTaskChangeTx(ctx, q, workspaceID, upd.ID, upd.ParentID.String, TaskETag(upd.ID, upd.Version), wsync.OpUpsert); err != nil {
				return "", err
			}
			if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, sib.ID, columnID, nowStr); err != nil {
				return "", err
			}
			continue
		}
		if sib.Position == rebalanced[slot] && !freshByID[sib.ID] {
			continue
		}
		upd, err := q.RebalanceTaskPosition(ctx, sqlcgen.RebalanceTaskPositionParams{
			Position:    rebalanced[slot],
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          sib.ID,
		})
		if err != nil {
			return "", fmt.Errorf("tasks: rebalance position: %w", err)
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, upd.ID, upd.ParentID.String, TaskETag(upd.ID, upd.Version), wsync.OpUpsert); err != nil {
			return "", err
		}
	}
	return rebalanced[insertIdx], nil
}

func checkETag(ifMatch, current string, required bool) error {
	match := strings.TrimSpace(ifMatch)
	if match == "" {
		if required {
			return ErrPreconditionRequired
		}
		return nil
	}
	if match != current {
		return &VersionConflictError{CurrentETag: current}
	}
	return nil
}

func columnResourceFromRow(row sqlcgen.TaskColumn, taskCount int64) (ColumnResource, error) {
	createdAt, err := time.Parse(time.RFC3339Nano, row.CreatedAt)
	if err != nil {
		return ColumnResource{}, err
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, row.UpdatedAt)
	if err != nil {
		return ColumnResource{}, err
	}
	return ColumnResource{
		ID:        row.ID,
		Name:      row.Name,
		Role:      row.Role,
		Position:  row.Position,
		TaskCount: taskCount,
		ETag:      ColumnETag(row.ID, row.Version),
		CreatedAt: createdAt.UTC(),
		UpdatedAt: updatedAt.UTC(),
	}, nil
}

func taskResourceFromRow(row sqlcgen.Task) (TaskResource, error) {
	createdAt, err := time.Parse(time.RFC3339Nano, row.CreatedAt)
	if err != nil {
		return TaskResource{}, err
	}
	updatedAt, err := time.Parse(time.RFC3339Nano, row.UpdatedAt)
	if err != nil {
		return TaskResource{}, err
	}
	res := TaskResource{
		ID:                 row.ID,
		TaskNumber:         row.TaskNumber,
		Ref:                FormatRef(row.TaskNumber),
		ParentID:           nullStringPtr(row.ParentID),
		ColumnID:           row.ColumnID,
		PreviousColumnID:   nullStringPtr(row.PreviousColumnID),
		Position:           row.Position,
		Title:              row.Title,
		Description:        row.Description,
		Priority:           row.Priority,
		DueDate:            nullStringPtr(row.DueDate),
		DueTime:            nullStringPtr(row.DueTime),
		ScheduledDueDate:   nullStringPtr(row.ScheduledDueDate),
		ScheduledDueTime:   nullStringPtr(row.ScheduledDueTime),
		StartDate:          nullStringPtr(row.StartDate),
		ReturnDate:         nullStringPtr(row.ReturnDate),
		HasRecurrence:      (row.RecurrenceFreq.Valid && row.RecurrenceFreq.String != "") || row.FollowKind == FollowKindBirthday,
		Recurrence:         recurrenceFromRow(row),
		Reminder:           reminderFromRow(row),
		Follow:             followFromRow(row),
		FollowEventDeleted: row.FollowEventDeleted != 0,
		Version:            row.Version,
		ETag:               TaskETag(row.ID, row.Version),
		CreatedAt:          createdAt.UTC(),
		UpdatedAt:          updatedAt.UTC(),
	}
	if row.CompletedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.CompletedAt.String)
		if err != nil {
			return TaskResource{}, err
		}
		u := ts.UTC()
		res.CompletedAt = &u
	}
	if row.ArchivedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.ArchivedAt.String)
		if err != nil {
			return TaskResource{}, err
		}
		u := ts.UTC()
		res.ArchivedAt = &u
	}
	if row.DeletedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.DeletedAt.String)
		if err != nil {
			return TaskResource{}, err
		}
		u := ts.UTC()
		res.DeletedAt = &u
	}
	return res, nil
}

func nullStringPtr(s sql.NullString) *string {
	if !s.Valid || s.String == "" {
		return nil
	}
	v := s.String
	return &v
}
