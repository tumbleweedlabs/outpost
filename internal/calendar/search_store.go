package calendar

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// SearchParams configures a Calendar FTS5 search query.
type SearchParams struct {
	Cursor     string
	Limit      int
	Query      string
	CalendarID string
	Start      string
	End        string
	Timezone   string
}

// SearchHit is one relevance-ranked event or exception match from calendar_fts
// (or calendar_trash_fts when searching with in:trash).
type SearchHit struct {
	ID               string
	CalendarID       string
	Calendar         string
	Start            string
	RecurrenceID     string
	SummaryHighlight fts.HighlightedText
	Snippet          *fts.HighlightedText
	Trashed          bool
	DeletedAt        string
}

// SearchResults is a cursor-paginated page of Calendar search hits.
type SearchResults struct {
	pagination.Page[SearchHit]
	Incomplete bool
}

// Search queries calendar_fts in workspaceID with optional Calendar and date
// range filtering.
func (s *Service) Search(ctx context.Context, workspaceID string, in SearchParams) (SearchResults, error) {
	result := SearchResults{Page: pagination.Page[SearchHit]{Items: []SearchHit{}}}
	in.Query = strings.TrimSpace(in.Query)
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(strings.Join(
		[]string{workspaceID, in.CalendarID, in.Start, in.End, in.Timezone, in.Query}, "\x00"))))
	cursor, err := ReadCursor(in.Cursor, id.PrefixEvent)
	if err != nil {
		return result, err
	}
	var rank float64
	var source string
	if in.Cursor != "" {
		raw, scoped := strings.CutPrefix(cursor.Timestamp, scope)
		score, sourceID, ok := strings.Cut(raw, ":")
		rank, err = strconv.ParseFloat(score, 64)
		if !scoped || !ok || err != nil || math.IsNaN(rank) || math.IsInf(rank, 0) {
			return result, httpx.NewProblem(422, "invalid_cursor", "Invalid Calendar search cursor.")
		}
		source = sourceID
	}

	var window *OccurrenceWindow
	if in.Start != "" || in.End != "" {
		value, err := NewOccurrenceWindow(in.Start, in.End, in.Timezone)
		if err != nil {
			return result, httpx.NewProblem(422, "invalid_calendar_range", err.Error())
		}
		window = &value
	}
	var positive, excluded []fts.Term
	inTrash := false
	for _, lex := range fts.Lex(in.Query) {
		if !lex.Quoted && strings.EqualFold(lex.Text, "in:trash") {
			if !lex.Negated {
				inTrash = true
			}
			continue
		}
		tokens := fts.Tokenize(lex.Text)
		if len(tokens) == 0 {
			continue
		}
		term := fts.Term{Tokens: tokens, Phrase: lex.Quoted}
		if lex.Negated {
			excluded = append(excluded, term)
		} else {
			positive = append(positive, term)
		}
	}
	match := fts.Match(fts.WorkspaceToken(workspaceID), "{summary location attendees description}", positive, excluded)
	now := s.clock.Now()
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		if in.CalendarID != "" {
			if err := RequireWritableCalendarTx(ctx, q, workspaceID, in.CalendarID); err != nil {
				return err
			}
		}
		if !inTrash && len(positive)+len(excluded) == 0 && in.CalendarID == "" && window == nil {
			return nil
		}

		query, args := buildCalendarSearchQuery(workspaceID, match, in.CalendarID, len(positive) > 0, inTrash, window, in.Cursor != "", rank, cursor.ID, source, in.Limit)
		rows, err := tx.QueryContext(ctx, query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()

		// Check actual occurrence overlap before filling the page. Cache one
		// representative per projection so several matched exception rows do
		// not expand the same series repeatedly.
		resolved := make(map[string]map[string]Occurrence)
		position := pagination.Cursor{}
		for rows.Next() {
			var hit SearchHit
			var source, summary, marked, location, attendees, description, deletedAt string
			var score float64
			if err := rows.Scan(&hit.ID, &hit.CalendarID, &hit.Calendar, &source, &hit.Start, &summary,
				&score, &marked, &location, &attendees, &description, &deletedAt); err != nil {
				return err
			}
			hit.RecurrenceID = source
			hit.Trashed = inTrash
			hit.DeletedAt = deletedAt
			if window != nil {
				bySource, ok := resolved[hit.ID]
				if !ok {
					var rawIcal string
					var recurring bool
					if inTrash {
						tr, err := q.GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{WorkspaceID: workspaceID, ID: hit.ID})
						if err != nil {
							return err
						}
						rawIcal, recurring = tr.Ical, tr.Recurring != 0
					} else {
						event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspaceID, ID: hit.ID})
						if err != nil {
							return err
						}
						rawIcal, recurring = event.Ical, event.Recurring
					}
					expansion, err := ExpandOccurrences(ctx, rawIcal, *window)
					if ctx.Err() != nil {
						return ctx.Err()
					}
					result.Incomplete = result.Incomplete || err != nil || expansion.Incomplete
					bySource = make(map[string]Occurrence)
					for _, occurrence := range expansion.Occurrences {
						if _, seen := bySource[occurrence.SearchSource]; !seen {
							bySource[occurrence.SearchSource] = occurrence
						}
					}
					if recurring {
						resolved[hit.ID] = bySource
					}
				}
				occurrence, ok := bySource[source]
				if !ok {
					continue
				}
				hit.Start, hit.RecurrenceID = occurrence.Start, occurrence.RecurrenceID
			}
			if len(result.Items) == in.Limit {
				next, err := pagination.EncodeCursor(position)
				if err != nil {
					return err
				}
				result.HasMore, result.NextCursor = true, &next
				break
			}
			if window == nil && source == "" && !inTrash {
				// A series hit opens its next occurrence that shows the series text.
				event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspaceID, ID: hit.ID})
				if err != nil {
					return err
				}
				if event.Recurring {
					occurrence, ok, err := NextOccurrence(ctx, event.Ical, now, "")
					if ctx.Err() != nil {
						return ctx.Err()
					}
					result.Incomplete = result.Incomplete || err != nil
					if ok {
						hit.Start, hit.RecurrenceID = occurrence.Start, occurrence.RecurrenceID
					}
				}
			}
			hit.SummaryHighlight = fts.Highlights(marked, summary)
			for _, text := range []string{location, attendees, description} {
				if hit.Snippet = fts.Snippet(text); hit.Snippet != nil {
					break
				}
			}
			result.Items = append(result.Items, hit)
			position = pagination.Cursor{ID: hit.ID, Timestamp: scope + strconv.FormatFloat(score, 'g', -1, 64) + ":" + source}
		}
		return rows.Err()
	})
	return result, MapError(err)
}

func buildCalendarSearchQuery(workspaceID, match, calendarID string, hasTerms, inTrash bool, window *OccurrenceWindow, hasCursor bool, rank float64, cursorID, source string, limit int) (string, []any) {
	ftsTable := "calendar_fts"
	eventTable := "calendar_events"
	deletedExpr := "''"
	if inTrash {
		ftsTable = "calendar_trash_fts"
		eventTable = "calendar_event_trash"
		deletedExpr = "e.deleted_at"
	}
	// Explicit snippet columns keep the indexed scope tokens out of excerpts.
	query := fmt.Sprintf(`WITH matches AS (
SELECT e.id, c.id AS calendar_id, c.name, %[1]s.recurrence_id AS source,
    %[1]s.starts_at, %[1]s.summary,
    CASE WHEN ?1 THEN bm25(%[1]s, 0, 0, 0, 0, 0, 12, 5, 4, 1) ELSE 0 END AS score,
    highlight(%[1]s, 5, ?2, ?3) AS marked,
    CASE WHEN ?1 THEN snippet(%[1]s, 6, ?2, ?3, '…', 20) ELSE '' END AS location,
    CASE WHEN ?1 THEN snippet(%[1]s, 7, ?2, ?3, '…', 20) ELSE '' END AS attendees,
    CASE WHEN ?1 THEN snippet(%[1]s, 8, ?2, ?3, '…', 20) ELSE '' END AS description,
    %[3]s AS deleted_at
FROM %[1]s
JOIN %[2]s e ON e.id = %[1]s.event_id
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
WHERE %[1]s MATCH ?4 AND e.workspace_id = ?5
`, ftsTable, eventTable, deletedExpr)
	args := []any{hasTerms, fts.HighlightStart, fts.HighlightEnd, match, workspaceID}
	if calendarID != "" {
		query += " AND e.calendar_id = ?"
		args = append(args, calendarID)
	}
	if window != nil {
		// Same coarse day bounds as the Agenda. Exact overlap below handles
		// legacy ends, viewer time zones, and recurring exceptions.
		query += " AND (e.recurring OR (e.starts_at < ? AND (e.ends_at >= ? OR e.ends_at = '')))"
		args = append(args, window.End.AddDate(0, 0, 2).Format(time.DateOnly),
			window.Start.AddDate(0, 0, -2).Format(time.DateOnly))
	}
	query += ") SELECT * FROM matches"
	if hasCursor {
		query += " WHERE (score, id, source) > (?, ?, ?)"
		args = append(args, rank, cursorID, source)
	}
	query += " ORDER BY score, id, source"
	if window == nil {
		query += " LIMIT ?"
		args = append(args, limit+1)
	}
	return query, args
}
