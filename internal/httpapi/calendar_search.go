package httpapi

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type calendarSearchInput struct {
	Cursor     string `query:"cursor" maxLength:"256"`
	Limit      int    `query:"limit" minimum:"1" maximum:"200" default:"50"`
	Query      string `query:"q" maxLength:"1024" doc:"Search event summaries, locations, attendees and descriptions. Supports prefixes, quoted phrases and exclusions."`
	CalendarID string `query:"calendar_id" maxLength:"64" doc:"Restrict results to this Calendar."`
	Start      string `query:"start" maxLength:"10" doc:"First date of an optional Calendar range (YYYY-MM-DD). Requires end."`
	End        string `query:"end" maxLength:"10" doc:"Exclusive end date (YYYY-MM-DD), at most 93 days after start. Requires start."`
	Timezone   string `query:"timezone" maxLength:"128" default:"UTC" doc:"IANA time zone in which range dates are interpreted."`
}

type calendarSearchHit struct {
	ID               string               `json:"id"`
	CalendarID       string               `json:"calendar_id"`
	Calendar         string               `json:"calendar"`
	Start            string               `json:"start" doc:"Start of the matched occurrence or series."`
	RecurrenceID     string               `json:"recurrence_id,omitempty" doc:"Original instance start, even when an exception moved to a different date."`
	SummaryHighlight fts.HighlightedText  `json:"summary_highlight"`
	Snippet          *fts.HighlightedText `json:"snippet,omitempty"`
}

type calendarSearchResults struct {
	pagination.Page[calendarSearchHit]
	Incomplete bool `json:"incomplete" doc:"An imported series could not be expanded fully while filtering this page."`
}

type calendarSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         calendarSearchResults
}

func registerCalendarSearch(api huma.API, deps Dependencies) {
	op := calendarOperation("searchCalendar", http.MethodGet, "/api/v1/calendar/search", "Search events in the authenticated Workspace")
	huma.Register(api, op, func(ctx context.Context, in *calendarSearchInput) (*calendarSearchOutput, error) {
		store, principal, err := calendarStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := searchCalendar(ctx, store, principal.WorkspaceID, deps.Clock.Now(), *in)
		return &calendarSearchOutput{privateCalendar, result}, calendarError(ctx, deps, err)
	})
}

func searchCalendar(ctx context.Context, store *db.Store, workspace string, now time.Time, in calendarSearchInput) (calendarSearchResults, error) {
	result := calendarSearchResults{Page: pagination.Page[calendarSearchHit]{Items: []calendarSearchHit{}}}
	in.Query = strings.TrimSpace(in.Query)
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(strings.Join(
		[]string{workspace, in.CalendarID, in.Start, in.End, in.Timezone, in.Query}, "\x00"))))
	cursor, err := readCalendarCursor(in.Cursor, id.PrefixEvent)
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
			return result, NewProblem(422, "invalid_cursor", "Invalid Calendar search cursor.")
		}
		source = sourceID
	}

	var window *calendar.OccurrenceWindow
	if in.Start != "" || in.End != "" {
		value, err := calendar.NewOccurrenceWindow(in.Start, in.End, in.Timezone)
		if err != nil {
			return result, NewProblem(422, "invalid_calendar_range", err.Error())
		}
		window = &value
	}
	var positive, excluded []fts.Term
	for _, lex := range fts.Lex(in.Query) {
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
	match := fts.Match(fts.WorkspaceToken(workspace), "{summary location attendees description}", positive, excluded)
	err = store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		if in.CalendarID != "" {
			if err := requireEventCalendar(ctx, q, workspace, in.CalendarID); err != nil {
				return err
			}
		}
		if len(positive)+len(excluded) == 0 && in.CalendarID == "" && window == nil {
			return nil
		}

		// Explicit snippet columns keep the indexed scope tokens out of excerpts.
		query := `WITH matches AS (
SELECT e.id, c.id AS calendar_id, c.name, calendar_fts.recurrence_id AS source,
    calendar_fts.starts_at, calendar_fts.summary,
    CASE WHEN ?1 THEN bm25(calendar_fts, 0, 0, 0, 0, 0, 12, 5, 4, 1) ELSE 0 END AS score,
    highlight(calendar_fts, 5, ?2, ?3) AS marked,
    CASE WHEN ?1 THEN snippet(calendar_fts, 6, ?2, ?3, '…', 20) ELSE '' END AS location,
    CASE WHEN ?1 THEN snippet(calendar_fts, 7, ?2, ?3, '…', 20) ELSE '' END AS attendees,
    CASE WHEN ?1 THEN snippet(calendar_fts, 8, ?2, ?3, '…', 20) ELSE '' END AS description
FROM calendar_fts
JOIN calendar_events e ON e.id = calendar_fts.event_id
JOIN calendars c ON c.workspace_id = e.workspace_id AND c.id = e.calendar_id
WHERE calendar_fts MATCH ?4 AND e.workspace_id = ?5
`
		args := []any{len(positive) > 0, fts.HighlightStart, fts.HighlightEnd, match, workspace}
		if in.CalendarID != "" {
			query += " AND e.calendar_id = ?"
			args = append(args, in.CalendarID)
		}
		if window != nil {
			// Same coarse day bounds as the Agenda. Exact overlap below
			// handles legacy ends, viewer time zones and recurring exceptions.
			query += " AND (e.recurring OR (e.starts_at < ? AND (e.ends_at >= ? OR e.ends_at = '')))"
			args = append(args, window.End.AddDate(0, 0, 2).Format(time.DateOnly),
				window.Start.AddDate(0, 0, -2).Format(time.DateOnly))
		}
		query += ") SELECT * FROM matches"
		if in.Cursor != "" {
			query += " WHERE (score, id, source) > (?, ?, ?)"
			args = append(args, rank, cursor.ID, source)
		}
		query += " ORDER BY score, id, source"
		if window == nil {
			query += " LIMIT ?"
			args = append(args, in.Limit+1)
		}
		rows, err := tx.QueryContext(ctx, query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()

		// Check actual occurrence overlap before filling the page. Cache one
		// representative per projection so several matched exception rows do
		// not expand the same series repeatedly.
		resolved := make(map[string]map[string]calendar.Occurrence)
		position := pagination.Cursor{}
		for rows.Next() {
			var hit calendarSearchHit
			var source, summary, marked, location, attendees, description string
			var score float64
			if err := rows.Scan(&hit.ID, &hit.CalendarID, &hit.Calendar, &source, &hit.Start, &summary,
				&score, &marked, &location, &attendees, &description); err != nil {
				return err
			}
			hit.RecurrenceID = source
			if window != nil {
				bySource, ok := resolved[hit.ID]
				if !ok {
					event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: hit.ID})
					if err != nil {
						return err
					}
					expansion, err := calendar.ExpandOccurrences(ctx, event.Ical, *window)
					if ctx.Err() != nil {
						return ctx.Err()
					}
					result.Incomplete = result.Incomplete || err != nil || expansion.Incomplete
					bySource = make(map[string]calendar.Occurrence)
					for _, occurrence := range expansion.Occurrences {
						if _, seen := bySource[occurrence.SearchSource]; !seen {
							bySource[occurrence.SearchSource] = occurrence
						}
					}
					if event.Recurring {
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
			if window == nil && source == "" {
				// A series hit opens its next occurrence that shows the series text.
				event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: workspace, ID: hit.ID})
				if err != nil {
					return err
				}
				if event.Recurring {
					occurrence, ok, err := calendar.NextOccurrence(ctx, event.Ical, now, "")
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
	return result, err
}
