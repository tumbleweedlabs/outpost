package seed

import (
	"context"
	"fmt"
	"math/rand/v2"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/app"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

var (
	seedTaskVerbs = []string{
		"Review", "Finalize", "Audit", "Prepare", "Verify", "Schedule",
		"Update", "Benchmark", "Coordinate", "Publish", "Draft", "Check",
	}
	seedTaskPriorities = []string{"none", "low", "medium", "high"}
	seedTaskTags       = []string{
		"project/apollo", "project/beacon", "project/harbor", "project/meridian",
		"ops/release", "ops/deployment", "ops/backup", "team/roadmap",
		"finance/invoice", "engineering/checklist", "ops/retention",
	}
)

// seedTasks creates count deterministic non-deleted Tasks (active top-level
// Tasks across the 4 default Board Stages, 1-level Subtasks, and Archived Tasks
// with Tags, Priorities, due/start dates, and active reminders) through
// Outpost's own Tasks service so tasks_fts, tags, DAV, and workspace_changes
// stay consistent.
func seedTasks(ctx context.Context, inst *app.Instance, workspaceID string, count int, seed int64, now time.Time) error {
	if count <= 0 {
		return nil
	}
	tasksSvc := inst.Tasks()
	cols, err := tasksSvc.ListColumns(ctx, workspaceID, "UTC")
	if err != nil {
		return fmt.Errorf("list task columns: %w", err)
	}
	colByName := make(map[string]string, len(cols))
	for _, c := range cols {
		colByName[c.Name] = c.ID
	}
	stageNames := []string{"Inbox", "To Do", "In Progress", "Done"}
	for _, required := range stageNames {
		if colByName[required] == "" {
			return fmt.Errorf("missing default task column %q", required)
		}
	}

	// Partition count cleanly into active top-level, subtasks, and archived so
	// total created non-deleted rows == count. At DefaultTasks (550), this yields
	// exactly 300 active top-level, 50 subtasks, and 200 archived tasks.
	var activeTop, subtaskCount, archivedCount int
	switch {
	case count == 1:
		activeTop = 1
	case count == 2:
		activeTop = 1
		archivedCount = 1
	default:
		subtaskCount = max(1, count*50/550)
		archivedCount = max(1, count*200/550)
		activeTop = count - subtaskCount - archivedCount
		for activeTop < 1 {
			if archivedCount > 1 {
				archivedCount--
			} else if subtaskCount > 0 {
				subtaskCount--
			}
			activeTop = count - subtaskCount - archivedCount
		}
		if subtaskCount > activeTop {
			subtaskCount = activeTop
			activeTop = count - subtaskCount - archivedCount
		}
	}

	rng := rand.New(rand.NewPCG(uint64(seed)^0x6a09e667, uint64(seed)^0xbb67ae85))
	anchorDay := time.Date(now.UTC().Year(), now.UTC().Month(), now.UTC().Day(), 0, 0, 0, 0, time.UTC)
	strPtr := func(s string) *string { return &s }
	intPtr := func(n int) *int { return &n }

	// Target ~50 active reminders at 300 active top-level tasks (~38 timed
	// reminders on case 0 plus ~12 date-only reminders on case 2 where i%18==2).
	activeIDs := make([]string, 0, activeTop)
	seq := 0

	// 1. Active top-level Tasks across Inbox, To Do, In Progress, Done.
	for start := 0; start < activeTop; start += dbSeedBatchSize {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(activeTop, start+dbSeedBatchSize)
		if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for i := start; i < end; i++ {
				seq++
				stage := stageNames[i%len(stageNames)]
				project := seedProjects[i%len(seedProjects)]
				topic := seedTopics[i%len(seedTopics)]
				verb := seedTaskVerbs[i%len(seedTaskVerbs)]
				priority := seedTaskPriorities[(i/len(stageNames)+i)%len(seedTaskPriorities)]
				tag1 := seedTaskTags[i%len(seedTaskTags)]
				tag2 := seedTaskTags[(i+4)%len(seedTaskTags)]

				params := tasks.CreateTaskParams{
					Title:       fmt.Sprintf("%s %s (%s #%d)", verb, topic, project, seq),
					Description: fmt.Sprintf("Reference task ref-task-%04d for project %s covering %s roadmap and checklist.", seq, project, topic),
					ColumnID:    colByName[stage],
					Priority:    priority,
					Tags:        []string{tag1, tag2},
				}

				// Give non-Done active tasks varied schedules (overdue, today,
				// upcoming, start-date deferred) and deterministic reminders.
				if stage != "Done" {
					switch i % 6 {
					case 0: // due today with timed 15m reminder
						params.DueDate = strPtr(anchorDay.Format(time.DateOnly))
						params.DueTime = strPtr(fmt.Sprintf("%02d:30", 9+(i%8)))
						params.Reminder = &tasks.TaskReminderInput{
							Kind:          tasks.ReminderKindMinutesBefore,
							OffsetMinutes: intPtr(15),
						}
					case 1: // overdue
						params.DueDate = strPtr(anchorDay.AddDate(0, 0, -(1 + rng.IntN(5))).Format(time.DateOnly))
					case 2: // due in 1..10 days; 1 in 3 get an on_day reminder
						params.DueDate = strPtr(anchorDay.AddDate(0, 0, 1+rng.IntN(10)).Format(time.DateOnly))
						if i%18 == 2 {
							params.Reminder = &tasks.TaskReminderInput{
								Kind: tasks.ReminderKindOnDay,
								Time: strPtr("09:00"),
							}
						}
					case 3: // upcoming start_date + future due_date
						startOff := 3 + rng.IntN(14)
						params.StartDate = strPtr(anchorDay.AddDate(0, 0, startOff).Format(time.DateOnly))
						params.DueDate = strPtr(anchorDay.AddDate(0, 0, startOff+4).Format(time.DateOnly))
					case 4: // due in 2..20 days, timed
						params.DueDate = strPtr(anchorDay.AddDate(0, 0, 2+rng.IntN(19)).Format(time.DateOnly))
						params.DueTime = strPtr(fmt.Sprintf("%02d:00", 10+(i%7)))
					default: // unscheduled backlog task
					}
				}

				created, err := tasksSvc.CreateTaskTx(ctx, q, workspaceID, params)
				if err != nil {
					return fmt.Errorf("create active task #%d: %w", seq, err)
				}
				activeIDs = append(activeIDs, created.ID)
			}
			return nil
		}); err != nil {
			return err
		}
	}

	// 2. 1-level Subtasks attached to the first subtaskCount active Tasks.
	for start := 0; start < subtaskCount; start += dbSeedBatchSize {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(subtaskCount, start+dbSeedBatchSize)
		if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for i := start; i < end; i++ {
				seq++
				parentID := activeIDs[i%len(activeIDs)]
				project := seedProjects[i%len(seedProjects)]
				sub, err := tasksSvc.CreateTaskTx(ctx, q, workspaceID, tasks.CreateTaskParams{
					Title:       fmt.Sprintf("Subtask step %d for %s", i+1, project),
					Description: fmt.Sprintf("Reference subtask ref-task-%04d verifying %s deployment.", seq, project),
					ParentID:    parentID,
				})
				if err != nil {
					return fmt.Errorf("create subtask #%d: %w", seq, err)
				}
				if i%3 == 0 {
					if _, err := tasksSvc.CompleteTaskTx(ctx, q, workspaceID, sub.ID, sub.ETag, "UTC"); err != nil {
						return fmt.Errorf("complete subtask #%d: %w", seq, err)
					}
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}

	// 3. Archived Tasks (created completed in Done, then archived via ArchiveTaskTx).
	for start := 0; start < archivedCount; start += dbSeedBatchSize {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(archivedCount, start+dbSeedBatchSize)
		if err := inst.DB().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for i := start; i < end; i++ {
				seq++
				project := seedProjects[i%len(seedProjects)]
				topic := seedTopics[i%len(seedTopics)]
				tag := seedTaskTags[i%len(seedTaskTags)]
				due := anchorDay.AddDate(0, 0, -(7 + (i % 90))).Format(time.DateOnly)
				created, err := tasksSvc.CreateTaskTx(ctx, q, workspaceID, tasks.CreateTaskParams{
					Title:       fmt.Sprintf("Archived %s — %s #%d", topic, project, i+1),
					Description: fmt.Sprintf("Reference archived task ref-task-%04d for %s retention audit.", seq, project),
					ColumnID:    colByName["Done"],
					Priority:    seedTaskPriorities[i%len(seedTaskPriorities)],
					DueDate:     strPtr(due),
					Tags:        []string{tag},
				})
				if err != nil {
					return fmt.Errorf("create archived task #%d: %w", seq, err)
				}
				if _, err := tasksSvc.ArchiveTaskTx(ctx, q, workspaceID, created.ID, created.ETag); err != nil {
					return fmt.Errorf("archive task #%d: %w", seq, err)
				}
			}
			return nil
		}); err != nil {
			return err
		}
	}

	return nil
}
