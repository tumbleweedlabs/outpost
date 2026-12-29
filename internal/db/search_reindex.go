package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const searchReindexBatchSize = 200

// ErrSearchReindexCancelled is returned when a cooperative cancellation
// checkpoint asks a running search reindex to stop.
var ErrSearchReindexCancelled = errors.New("search reindex cancelled")

func checkReindexStop(ctx context.Context, shouldStop func() bool) error {
	if shouldStop != nil && shouldStop() {
		return ErrSearchReindexCancelled
	}
	return ctx.Err()
}

// ReindexCalendarSearch rebuilds calendar_fts from canonical calendar_events
// rows in bounded write transactions, reusing the calendar_search_updates view
// and trigger, and sweeps orphaned or mismatched FTS rows.
func ReindexCalendarSearch(ctx context.Context, store *Store, shouldStop func() bool) (int64, error) {
	if store == nil {
		return 0, errors.New("db: store is required")
	}
	var indexed int64
	var afterID string
	for {
		if err := checkReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		ids, err := func() ([]string, error) {
			rows, err := store.Reader().QueryContext(ctx,
				`SELECT id FROM calendar_events WHERE id > ? ORDER BY id LIMIT ?`,
				afterID, searchReindexBatchSize,
			)
			if err != nil {
				return nil, fmt.Errorf("calendar search reindex: list events: %w", err)
			}
			defer rows.Close()
			ids := make([]string, 0, searchReindexBatchSize)
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err != nil {
					return nil, fmt.Errorf("calendar search reindex: scan event id: %w", err)
				}
				ids = append(ids, id)
			}
			if err := rows.Err(); err != nil {
				return nil, fmt.Errorf("calendar search reindex: iterate events: %w", err)
			}
			if err := rows.Close(); err != nil {
				return nil, fmt.Errorf("calendar search reindex: close events: %w", err)
			}
			return ids, nil
		}()
		if err != nil {
			return indexed, err
		}
		if len(ids) == 0 {
			break
		}
		rawIDs, err := json.Marshal(ids)
		if err != nil {
			return indexed, fmt.Errorf("calendar search reindex: marshal ids: %w", err)
		}
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			_, err := q.DB().ExecContext(ctx, `
INSERT INTO calendar_search_updates (id, workspace_id, ical)
SELECT id, workspace_id, ical FROM calendar_events
WHERE id IN (SELECT value FROM json_each(?))`, string(rawIDs))
			return err
		}); err != nil {
			return indexed, fmt.Errorf("calendar search reindex: commit batch: %w", err)
		}
		indexed += int64(len(ids))
		afterID = ids[len(ids)-1]
	}

	if err := checkReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM calendar_fts WHERE rowid IN (
    SELECT f.rowid FROM calendar_fts AS f
    LEFT JOIN calendar_events AS e ON e.id = f.event_id
    WHERE e.id IS NULL
       OR f.event_token <> 'evt' || lower(hex(e.id))
       OR f.ws_token <> 'ws' || lower(hex(e.workspace_id))
)`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("calendar search reindex: sweep orphans: %w", err)
	}

	// Rebuild calendar_trash_fts from canonical calendar_event_trash rows and
	// sweep orphaned trash FTS rows so in:trash search stays in sync too.
	afterID = ""
	for {
		if err := checkReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		ids, err := func() ([]string, error) {
			rows, err := store.Reader().QueryContext(ctx,
				`SELECT id FROM calendar_event_trash WHERE id > ? ORDER BY id LIMIT ?`,
				afterID, searchReindexBatchSize,
			)
			if err != nil {
				return nil, fmt.Errorf("calendar search reindex: list trashed events: %w", err)
			}
			defer rows.Close()
			ids := make([]string, 0, searchReindexBatchSize)
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err != nil {
					return nil, fmt.Errorf("calendar search reindex: scan trashed event id: %w", err)
				}
				ids = append(ids, id)
			}
			if err := rows.Err(); err != nil {
				return nil, fmt.Errorf("calendar search reindex: iterate trashed events: %w", err)
			}
			if err := rows.Close(); err != nil {
				return nil, fmt.Errorf("calendar search reindex: close trashed events: %w", err)
			}
			return ids, nil
		}()
		if err != nil {
			return indexed, err
		}
		if len(ids) == 0 {
			break
		}
		rawIDs, err := json.Marshal(ids)
		if err != nil {
			return indexed, fmt.Errorf("calendar search reindex: marshal trashed ids: %w", err)
		}
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			if _, err := q.DB().ExecContext(ctx, `
DELETE FROM calendar_trash_fts WHERE rowid IN (
    SELECT rowid FROM calendar_trash_fts
    WHERE event_id IN (SELECT value FROM json_each(?))
)`, string(rawIDs)); err != nil {
				return err
			}
			_, err := q.DB().ExecContext(ctx, `
INSERT INTO calendar_trash_fts (ws_token, event_token, event_id, recurrence_id, starts_at, summary, location, attendees, description)
SELECT 'ws' || lower(hex(e.workspace_id)), 'evt' || lower(hex(e.id)), e.id,
    doc.value->>'Source', doc.value->>'Start', doc.value->>'Summary',
    doc.value->>'Location', doc.value->>'Attendees', doc.value->>'Description'
FROM calendar_event_trash AS e, json_each(outpost_calendar_search_documents(e.ical)) AS doc
WHERE e.id IN (SELECT value FROM json_each(?))
  AND doc.type = 'object'`, string(rawIDs))
			return err
		}); err != nil {
			return indexed, fmt.Errorf("calendar search reindex: commit trashed batch: %w", err)
		}
		indexed += int64(len(ids))
		afterID = ids[len(ids)-1]
	}

	if err := checkReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM calendar_trash_fts WHERE rowid IN (
    SELECT f.rowid FROM calendar_trash_fts AS f
    LEFT JOIN calendar_event_trash AS e ON e.id = f.event_id
    WHERE e.id IS NULL
       OR f.event_token <> 'evt' || lower(hex(e.id))
       OR f.ws_token <> 'ws' || lower(hex(e.workspace_id))
)`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("calendar search reindex: sweep trashed orphans: %w", err)
	}
	return indexed, nil
}

// ReindexContactsSearch rebuilds contacts_fts and contacts_fts_entries from
// canonical contacts rows in bounded write transactions, reusing IndexContacts,
// and sweeps orphaned FTS rows.
func ReindexContactsSearch(ctx context.Context, store *Store, shouldStop func() bool) (int64, error) {
	if store == nil {
		return 0, errors.New("db: store is required")
	}
	type contactKey struct {
		workspaceID string
		id          string
	}
	var indexed int64
	var afterWorkspace, afterID string
	for {
		if err := checkReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		batch, err := func() ([]contactKey, error) {
			rows, err := store.Reader().QueryContext(ctx, `
SELECT workspace_id, id FROM contacts
WHERE (workspace_id, id) > (?, ?)
ORDER BY workspace_id, id
LIMIT ?`, afterWorkspace, afterID, searchReindexBatchSize)
			if err != nil {
				return nil, fmt.Errorf("contacts search reindex: list contacts: %w", err)
			}
			defer rows.Close()
			batch := make([]contactKey, 0, searchReindexBatchSize)
			for rows.Next() {
				var k contactKey
				if err := rows.Scan(&k.workspaceID, &k.id); err != nil {
					return nil, fmt.Errorf("contacts search reindex: scan contact: %w", err)
				}
				batch = append(batch, k)
			}
			if err := rows.Err(); err != nil {
				return nil, fmt.Errorf("contacts search reindex: iterate contacts: %w", err)
			}
			if err := rows.Close(); err != nil {
				return nil, fmt.Errorf("contacts search reindex: close contacts: %w", err)
			}
			return batch, nil
		}()
		if err != nil {
			return indexed, err
		}
		if len(batch) == 0 {
			break
		}

		// Group contiguous workspace slices (batch is ordered by workspace_id, id).
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			for i := 0; i < len(batch); {
				wsID := batch[i].workspaceID
				j := i + 1
				for j < len(batch) && batch[j].workspaceID == wsID {
					j++
				}
				ids := make([]string, 0, j-i)
				for _, item := range batch[i:j] {
					ids = append(ids, item.id)
				}
				if err := IndexContacts(ctx, q, wsID, ids...); err != nil {
					return err
				}
				i = j
			}
			return nil
		}); err != nil {
			return indexed, fmt.Errorf("contacts search reindex: commit batch: %w", err)
		}
		indexed += int64(len(batch))
		last := batch[len(batch)-1]
		afterWorkspace = last.workspaceID
		afterID = last.id
	}

	if err := checkReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM contacts_fts_entries
WHERE NOT EXISTS (SELECT 1 FROM contacts AS c WHERE c.id = contacts_fts_entries.contact_id)`); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM contacts_fts
WHERE rowid NOT IN (SELECT fts_rowid FROM contacts_fts_entries)`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("contacts search reindex: sweep orphans: %w", err)
	}

	// Rebuild contact_trash_fts from canonical contact_trash rows and sweep
	// orphaned trash FTS rows so in:trash search stays in sync too.
	var afterTrashID string
	for {
		if err := checkReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		ids, err := func() ([]string, error) {
			rows, err := store.Reader().QueryContext(ctx,
				`SELECT id FROM contact_trash WHERE id > ? ORDER BY id LIMIT ?`,
				afterTrashID, searchReindexBatchSize,
			)
			if err != nil {
				return nil, fmt.Errorf("contacts search reindex: list trashed contacts: %w", err)
			}
			defer rows.Close()
			ids := make([]string, 0, searchReindexBatchSize)
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err != nil {
					return nil, fmt.Errorf("contacts search reindex: scan trashed contact id: %w", err)
				}
				ids = append(ids, id)
			}
			if err := rows.Err(); err != nil {
				return nil, fmt.Errorf("contacts search reindex: iterate trashed contacts: %w", err)
			}
			if err := rows.Close(); err != nil {
				return nil, fmt.Errorf("contacts search reindex: close trashed contacts: %w", err)
			}
			return ids, nil
		}()
		if err != nil {
			return indexed, err
		}
		if len(ids) == 0 {
			break
		}
		rawIDs, err := json.Marshal(ids)
		if err != nil {
			return indexed, fmt.Errorf("contacts search reindex: marshal trashed ids: %w", err)
		}
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			if _, err := q.DB().ExecContext(ctx, `
DELETE FROM contact_trash_fts WHERE rowid IN (
    SELECT rowid FROM contact_trash_fts
    WHERE contact_id IN (SELECT value FROM json_each(?))
)`, string(rawIDs)); err != nil {
				return err
			}
			_, err := q.DB().ExecContext(ctx, `
INSERT INTO contact_trash_fts (ws_token, contact_token, contact_id, display_name, aliases, emails, phones, org_title, "groups", categories, notes)
SELECT 'ws' || lower(hex(c.workspace_id)), 'cnt' || lower(hex(c.id)), c.id,
    c.fields->>'Name', c.fields->>'Aliases', c.fields->>'Emails', c.fields->>'Phones',
    c.fields->>'OrgTitle', c.groups_text, c.fields->>'Categories', c.fields->>'Notes'
FROM (
    SELECT id, workspace_id, groups_text, outpost_contact_search_fields(card) AS fields
    FROM contact_trash
    WHERE id IN (SELECT value FROM json_each(?))
) AS c`, string(rawIDs))
			return err
		}); err != nil {
			return indexed, fmt.Errorf("contacts search reindex: commit trashed batch: %w", err)
		}
		indexed += int64(len(ids))
		afterTrashID = ids[len(ids)-1]
	}

	if err := checkReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM contact_trash_fts WHERE rowid IN (
    SELECT f.rowid FROM contact_trash_fts AS f
    LEFT JOIN contact_trash AS c ON c.id = f.contact_id
    WHERE c.id IS NULL
       OR f.contact_token <> 'cnt' || lower(hex(c.id))
       OR f.ws_token <> 'ws' || lower(hex(c.workspace_id))
)`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("contacts search reindex: sweep trashed orphans: %w", err)
	}
	return indexed, nil
}

// ReindexTasksSearch rebuilds tasks_fts and tasks_fts_entries from canonical
// tasks, task_tag_paths, task_waiting_on, and contacts rows in bounded write
// transactions, matching internal/tasks's synchronous indexing, and sweeps
// orphaned FTS rows.
func ReindexTasksSearch(ctx context.Context, store *Store, shouldStop func() bool) (int64, error) {
	if store == nil {
		return 0, errors.New("db: store is required")
	}
	if taskDescriptionPlainTextFn.Load() == nil {
		return 0, errors.New("db: task description plain-text function not registered; import internal/tasks")
	}
	type taskKey struct {
		workspaceID string
		id          string
	}
	var indexed int64
	var afterWorkspace, afterID string
	for {
		if err := checkReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		batch, err := func() ([]taskKey, error) {
			rows, err := store.Reader().QueryContext(ctx, `
SELECT workspace_id, id FROM tasks
WHERE (workspace_id, id) > (?, ?)
ORDER BY workspace_id, id
LIMIT ?`, afterWorkspace, afterID, searchReindexBatchSize)
			if err != nil {
				return nil, fmt.Errorf("tasks search reindex: list tasks: %w", err)
			}
			defer rows.Close()
			batch := make([]taskKey, 0, searchReindexBatchSize)
			for rows.Next() {
				var k taskKey
				if err := rows.Scan(&k.workspaceID, &k.id); err != nil {
					return nil, fmt.Errorf("tasks search reindex: scan task: %w", err)
				}
				batch = append(batch, k)
			}
			if err := rows.Err(); err != nil {
				return nil, fmt.Errorf("tasks search reindex: iterate tasks: %w", err)
			}
			if err := rows.Close(); err != nil {
				return nil, fmt.Errorf("tasks search reindex: close tasks: %w", err)
			}
			return batch, nil
		}()
		if err != nil {
			return indexed, err
		}
		if len(batch) == 0 {
			break
		}

		var batchIndexed int64
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkReindexStop(ctx, shouldStop); err != nil {
				return err
			}
			batchIndexed = 0
			for i := 0; i < len(batch); {
				wsID := batch[i].workspaceID
				j := i + 1
				for j < len(batch) && batch[j].workspaceID == wsID {
					j++
				}
				ids := make([]string, 0, j-i)
				for _, item := range batch[i:j] {
					ids = append(ids, item.id)
				}
				n, err := reindexWorkspaceTasksTx(ctx, q, wsID, ids)
				if err != nil {
					return err
				}
				batchIndexed += n
				i = j
			}
			return nil
		}); err != nil {
			return indexed, fmt.Errorf("tasks search reindex: commit batch: %w", err)
		}
		indexed += batchIndexed
		last := batch[len(batch)-1]
		afterWorkspace = last.workspaceID
		afterID = last.id
	}

	if err := checkReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM tasks_fts_entries
WHERE NOT EXISTS (SELECT 1 FROM tasks AS t WHERE t.id = tasks_fts_entries.task_id)`); err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM tasks_fts
WHERE rowid NOT IN (SELECT fts_rowid FROM tasks_fts_entries)`); err != nil {
			return err
		}
		// Rebuild the FTS5 inverted index from tasks_fts_content so corrupted
		// shadow segments (e.g. damaged tasks_fts_data) are fully repaired.
		_, err := q.DB().ExecContext(ctx, `INSERT INTO tasks_fts(tasks_fts) VALUES('rebuild')`)
		return err
	}); err != nil {
		return indexed, fmt.Errorf("tasks search reindex: sweep orphans: %w", err)
	}
	return indexed, nil
}

func reindexWorkspaceTasksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs []string) (int64, error) {
	if len(taskIDs) == 0 {
		return 0, nil
	}
	idsJSON, err := json.Marshal(taskIDs)
	if err != nil {
		return 0, err
	}
	tasksRows, err := q.ListTasksByIDsInWorkspace(ctx, sqlcgen.ListTasksByIDsInWorkspaceParams{
		WorkspaceID: workspaceID,
		TaskIdsJson: string(idsJSON),
	})
	if err != nil {
		return 0, fmt.Errorf("load tasks: %w", err)
	}
	if len(tasksRows) == 0 {
		return 0, nil
	}

	tagRows, err := q.ListTaskExplicitTagsByTaskIDs(ctx, sqlcgen.ListTaskExplicitTagsByTaskIDsParams{
		WorkspaceID: workspaceID,
		IdsJson:     string(idsJSON),
	})
	if err != nil {
		return 0, fmt.Errorf("load task tags: %w", err)
	}
	tagsByTask := make(map[string][]string, len(tasksRows))
	for _, tr := range tagRows {
		tagsByTask[tr.TaskID] = append(tagsByTask[tr.TaskID], tr.Path)
	}

	waitingRows, err := q.ListTaskWaitingOnByTaskIDs(ctx, sqlcgen.ListTaskWaitingOnByTaskIDsParams{
		WorkspaceID: workspaceID,
		TaskIdsJson: string(idsJSON),
	})
	if err != nil {
		return 0, fmt.Errorf("load task waiting_on: %w", err)
	}
	waitingByTask := make(map[string][]sqlcgen.TaskWaitingOn, len(tasksRows))
	contactIDSet := make(map[string]struct{})
	contactIDs := make([]string, 0)
	for _, wr := range waitingRows {
		waitingByTask[wr.TaskID] = append(waitingByTask[wr.TaskID], wr)
		if wr.Kind == "contact" && wr.TargetID != "" {
			if _, seen := contactIDSet[wr.TargetID]; !seen {
				contactIDSet[wr.TargetID] = struct{}{}
				contactIDs = append(contactIDs, wr.TargetID)
			}
		}
	}

	contactsByID := make(map[string]sqlcgen.ListContactsByIDsInWorkspaceRow, len(contactIDs))
	if len(contactIDs) > 0 {
		cJSON, err := json.Marshal(contactIDs)
		if err != nil {
			return 0, err
		}
		cRows, err := q.ListContactsByIDsInWorkspace(ctx, sqlcgen.ListContactsByIDsInWorkspaceParams{
			WorkspaceID:    workspaceID,
			ContactIdsJson: string(cJSON),
		})
		if err != nil {
			return 0, fmt.Errorf("load waiting_on contacts: %w", err)
		}
		for _, c := range cRows {
			contactsByID[c.ID] = c
		}
	}

	plainDesc := taskDescriptionPlainTextFn.Load()
	wsToken := fts.WorkspaceToken(workspaceID)

	for _, task := range tasksRows {
		rowID, err := q.EnsureTaskFTSEntry(ctx, task.ID)
		if err != nil {
			return 0, fmt.Errorf("ensure fts entry %s: %w", task.ID, err)
		}
		if _, err := q.DB().ExecContext(ctx, `DELETE FROM tasks_fts WHERE rowid = ?`, rowID); err != nil {
			return 0, fmt.Errorf("clear fts row %s: %w", task.ID, err)
		}
		desc := task.Description
		if plainDesc != nil {
			desc = (*plainDesc)(desc)
		}
		tagsText := strings.TrimSpace(strings.Join(tagsByTask[task.ID], " "))
		waitingText := formatTaskWaitingOnSearch(waitingByTask[task.ID], contactsByID)

		if _, err := q.DB().ExecContext(ctx, `
INSERT INTO tasks_fts (rowid, ws_token, task_id, task_ref, title, tags, description, waiting_on)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			rowID,
			wsToken,
			task.ID,
			formatTaskRefIndex(task.TaskNumber),
			task.Title,
			tagsText,
			desc,
			waitingText,
		); err != nil {
			return 0, fmt.Errorf("insert fts row %s: %w", task.ID, err)
		}
	}
	return int64(len(tasksRows)), nil
}

func formatTaskRefIndex(taskNumber int64) string {
	var formatted string
	if taskNumber < 100 {
		formatted = fmt.Sprintf("T-%02d", taskNumber)
	} else {
		formatted = fmt.Sprintf("T-%d", taskNumber)
	}
	if taskNumber > 0 && taskNumber < 10 {
		return fmt.Sprintf("%s T-%d", formatted, taskNumber)
	}
	return formatted
}

func formatTaskWaitingOnSearch(rows []sqlcgen.TaskWaitingOn, contactsByID map[string]sqlcgen.ListContactsByIDsInWorkspaceRow) string {
	if len(rows) == 0 {
		return ""
	}
	parts := make([]string, 0, len(rows))
	for _, r := range rows {
		switch r.Kind {
		case "text":
			if v := firstNonEmptyTrimmed(r.LastKnownLabel, r.TargetID); v != "" {
				parts = append(parts, v)
			}
		case "contact":
			label := r.LastKnownLabel
			if c, ok := contactsByID[r.TargetID]; ok {
				label = firstNonEmptyTrimmed(taskContactDisplayTitle(c.FirstName, c.LastName, c.Organization, c.Card), label)
			}
			if v := strings.TrimSpace(label); v != "" {
				parts = append(parts, v)
			}
		}
	}
	return strings.TrimSpace(strings.Join(parts, " "))
}

func taskContactDisplayTitle(firstName, lastName, organization, card string) string {
	if fn := strings.TrimSpace(vcardFormattedName(card)); fn != "" {
		return fn
	}
	if full := strings.TrimSpace(strings.TrimSpace(firstName) + " " + strings.TrimSpace(lastName)); full != "" {
		return full
	}
	return strings.TrimSpace(organization)
}

var (
	vcardUnfold   = strings.NewReplacer("\r\n ", "", "\r\n\t", "", "\n ", "", "\n\t", "")
	vcardUnescape = strings.NewReplacer(`\n`, "\n", `\N`, "\n", `\,`, ",", `\;`, ";", `\\`, `\`)
)

// vcardFormattedName mirrors contacts.FormattedName so ReindexTasksSearch
// resolves live Contact Waiting On labels identically to internal/tasks without
// creating an import cycle.
func vcardFormattedName(card string) string {
	start, end := 0, 0
	for line := range strings.SplitAfterSeq(card, "\n") {
		if line == "" {
			break
		}
		if end > start && line[0] != ' ' && line[0] != '\t' {
			if fn := extractVCardFN(card[start:end]); fn != "" {
				return fn
			}
			start = end
		}
		end += len(line)
	}
	if end > start {
		return extractVCardFN(card[start:end])
	}
	return ""
}

func extractVCardFN(line string) string {
	if !strings.HasSuffix(line, "\n") {
		return ""
	}
	line = strings.TrimSuffix(strings.TrimSuffix(line, "\n"), "\r")
	line = vcardUnfold.Replace(line)
	var head, value string
	quoted := false
	for i, r := range line {
		if r == '"' {
			quoted = !quoted
		}
		if r == ':' && !quoted {
			head, value = line[:i], line[i+1:]
			break
		}
	}
	if value == "" {
		return ""
	}
	name, _, _ := strings.Cut(head, ";")
	if _, rest, ok := strings.Cut(name, "."); ok {
		name = rest
	}
	if strings.ToUpper(name) != "FN" {
		return ""
	}
	return vcardUnescape.Replace(value)
}

func firstNonEmptyTrimmed(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
