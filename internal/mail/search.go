package mail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

var (
	// ErrInvalidSearch reports a search request the server cannot run.
	ErrInvalidSearch = errors.New("mail: invalid search")
	// ErrInvalidSearchCursor reports a cursor from another search or a corrupted one.
	ErrInvalidSearchCursor = errors.New("mail: invalid search cursor")
)

const (
	defaultSearchLimit = 25
	maxSearchLimit     = 100
)

// SearchParams is one page of a mail search.
type SearchParams struct {
	Query    string
	Timezone string
	Cursor   string
	Limit    int
}

// MailSearchHit is one message that matched a mail search.
type MailSearchHit struct {
	MailMessageSummary
	FolderName       string               `json:"folder_name" doc:"Display name of the folder that holds the message."`
	FolderRole       string               `json:"folder_role" doc:"Role of that folder, such as inbox, trash or spam, or empty."`
	SubjectHighlight fts.HighlightedText  `json:"subject_highlight"`
	Excerpt          *fts.HighlightedText `json:"excerpt,omitempty" doc:"Matching text from the body, sender, recipients or attachment names."`
}

// MailSearchResults is a page of mail search hits.
type MailSearchResults struct {
	pagination.Page[MailSearchHit]
	TotalCount int `json:"total_count" doc:"Total matching messages in the authenticated Workspace."`
}

// Search finds messages in one Workspace. Words match the subject, sender,
// recipients, attachment names and body text; operators filter by sender,
// recipient, flags, account, folder and date. Trash and Spam are left out
// unless the query names a folder or says in:anywhere.
//
// Results rank by field-weighted BM25 with a gentle boost for recent mail.
// A query with operators but no words lists the newest matches first.
func (s *Service) Search(ctx context.Context, workspaceID string, params SearchParams) (MailSearchResults, error) {
	result := MailSearchResults{Page: pagination.Page[MailSearchHit]{Items: []MailSearchHit{}}}
	raw := strings.TrimSpace(params.Query)
	tz := params.Timezone
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return result, fmt.Errorf("%w: unknown timezone", ErrInvalidSearch)
	}
	limit := params.Limit
	if limit == 0 {
		limit = defaultSearchLimit
	}
	if limit < 1 || limit > maxSearchLimit {
		return result, fmt.Errorf("%w: limit out of range", ErrInvalidSearch)
	}
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(workspaceID+"\x00"+tz+"\x00"+raw)))
	ref := s.clock.Now().UTC()
	var after *searchCursor
	if params.Cursor != "" {
		c, err := decodeSearchCursor(params.Cursor, scope)
		if err != nil {
			return result, err
		}
		ref, after = c.ref, &c
	}
	query := parseMailSearch(raw, loc)
	if query.empty() {
		return result, nil
	}

	from := `
FROM mail_messages m`
	var whereArgs []any
	if query.hasText() {
		from = `
FROM mail_fts
JOIN mail_fts_entries e ON e.fts_rowid = mail_fts.rowid
JOIN mail_messages m ON m.id = e.message_id AND m.id = mail_fts.message_id`
	}
	from += `
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
JOIN mail_accounts a ON a.id = m.mail_account_id AND a.workspace_id = m.workspace_id
WHERE m.workspace_id = ?`
	whereArgs = append(whereArgs, workspaceID)
	if query.hasText() {
		from += " AND mail_fts MATCH ?"
		whereArgs = append(whereArgs, fts.MatchColumns(fts.WorkspaceToken(workspaceID), query.positive, query.excluded))
	}
	for _, p := range query.conditions() {
		from += " AND " + p.sql
		whereArgs = append(whereArgs, p.args...)
	}

	// Rank: lower sorts first. BM25 is negative, so the recency factor,
	// between 1 and 1.25, lifts newer matches a little without burying an
	// older message that matches much better.
	age := "(julianday(?) - julianday(m.received_at))"
	refArg := db.FormatTime(ref)
	selectList := "m.id, f.display_name, f.role, "
	var selectArgs []any
	if len(query.positive) > 0 {
		selectList += "bm25(mail_fts, 0, 0, 10, 5, 3, 4, 1) * (1 + 0.25 / (1 + max(0, " + age + ") / 30.0)) AS score"
	} else {
		selectList += age + " AS score"
	}
	selectArgs = append(selectArgs, refArg)
	if query.hasText() {
		selectList += `,
    highlight(mail_fts, 2, ?, ?),
    snippet(mail_fts, 6, ?, ?, '…', 16),
    snippet(mail_fts, 3, ?, ?, '…', 16),
    snippet(mail_fts, 4, ?, ?, '…', 16),
    snippet(mail_fts, 5, ?, ?, '…', 16)`
		for range 5 {
			selectArgs = append(selectArgs, fts.HighlightStart, fts.HighlightEnd)
		}
	} else {
		selectList += ", '', '', '', '', ''"
	}
	sqlText := "WITH matched (id, folder_name, folder_role, score, subject_marked, body, sender, recipients, attachments) AS (\nSELECT " +
		selectList + from + "\n)\nSELECT id, folder_name, folder_role, score, subject_marked, body, sender, recipients, attachments FROM matched"
	args := append(selectArgs, whereArgs...)
	if after != nil {
		sqlText += " WHERE (score, id) > (?, ?)"
		args = append(args, after.rank, after.id)
	}
	sqlText += " ORDER BY score, id LIMIT ?"
	args = append(args, limit+1)

	type rankedHit struct {
		hit  MailSearchHit
		rank float64
	}
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, "SELECT count(*)"+from, whereArgs...).Scan(&result.TotalCount); err != nil {
			return fmt.Errorf("count mail search: %w", err)
		}
		rows, err := tx.QueryContext(ctx, sqlText, args...)
		if err != nil {
			return fmt.Errorf("mail search: %w", err)
		}
		var ranked []rankedHit
		var subjects []string
		for rows.Next() {
			var row rankedHit
			var subjectMarked string
			var excerpts [4]string
			if err := rows.Scan(&row.hit.ID, &row.hit.FolderName, &row.hit.FolderRole, &row.rank, &subjectMarked,
				&excerpts[0], &excerpts[1], &excerpts[2], &excerpts[3]); err != nil {
				rows.Close()
				return err
			}
			for _, marked := range excerpts {
				if row.hit.Excerpt = fts.Snippet(marked); row.hit.Excerpt != nil {
					break
				}
			}
			ranked = append(ranked, row)
			subjects = append(subjects, subjectMarked)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for i := range ranked {
			msg, err := loadSearchSummaryRow(ctx, tx, workspaceID, ranked[i].hit.ID)
			if err != nil {
				return fmt.Errorf("load mail search hit: %w", err)
			}
			ranked[i].hit.MailMessageSummary = messageSummaryFromRow(msg)
			ranked[i].hit.SubjectHighlight = fts.Highlights(subjects[i], msg.Subject)
		}
		page, err := pagination.BuildPage(ranked, limit, func(row rankedHit) pagination.Cursor {
			return encodeSearchCursor(scope, ref, row.rank, row.hit.ID)
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			result.Items = append(result.Items, row.hit)
		}
		return nil
	})
	return result, err
}

// loadSearchSummaryRow reads only the columns a result summary shows. The
// stored body and MIME structure stay in the database, so a page of large
// messages costs no more than a page of small ones.
func loadSearchSummaryRow(ctx context.Context, tx *sql.Tx, workspaceID, messageID string) (sqlcgen.MailMessage, error) {
	var m sqlcgen.MailMessage
	err := tx.QueryRowContext(ctx, `
SELECT id, mail_account_id, folder_id, thread_id, uid, subject, from_name, from_address, to_json, snippet,
    sent_at, received_at, is_read, is_flagged, is_answered, is_draft, has_attachments, has_html,
    size_bytes, version
FROM mail_messages WHERE workspace_id = ? AND id = ?`, workspaceID, messageID).Scan(
		&m.ID, &m.MailAccountID, &m.FolderID, &m.ThreadID, &m.Uid, &m.Subject, &m.FromName, &m.FromAddress, &m.ToJson, &m.Snippet,
		&m.SentAt, &m.ReceivedAt, &m.IsRead, &m.IsFlagged, &m.IsAnswered, &m.IsDraft, &m.HasAttachments, &m.HasHtml,
		&m.SizeBytes, &m.Version)
	return m, err
}

// searchCursor is where the next page starts. It keeps the time the first
// page ranked against, so recency does not shift between pages.
type searchCursor struct {
	ref  time.Time
	rank float64
	id   string
}

func encodeSearchCursor(scope string, ref time.Time, rank float64, messageID string) pagination.Cursor {
	return pagination.Cursor{
		Timestamp: scope + db.FormatTime(ref) + "|" + strconv.FormatFloat(rank, 'g', -1, 64),
		ID:        messageID,
	}
}

func decodeSearchCursor(raw, scope string) (searchCursor, error) {
	c, err := pagination.DecodeCursor(raw)
	if err != nil || !id.IsValid(id.PrefixMessage, c.ID) {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	rest, ok := strings.CutPrefix(c.Timestamp, scope)
	if !ok {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	refText, rankText, ok := strings.Cut(rest, "|")
	if !ok {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	ref, err := time.Parse(db.TimestampFormat, refText)
	if err != nil {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	rank, err := strconv.ParseFloat(rankText, 64)
	if err != nil || math.IsNaN(rank) || math.IsInf(rank, 0) {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	return searchCursor{ref: ref, rank: rank, id: c.ID}, nil
}
