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

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

type contactSearchInput struct {
	ContactPageInput
	Query         string `query:"q" maxLength:"1024" doc:"Search names, contact details, groups and notes. Supports prefixes, quoted phrases and exclusions."`
	AddressBookID string `query:"address_book_id" maxLength:"64" doc:"Restrict results to this Address Book."`
	GroupID       string `query:"group_id" maxLength:"64" doc:"Restrict results to members of this Contact Group."`
	HasEmail      bool   `query:"has_email" doc:"Restrict results to Contacts with at least one EMAIL property, such as for attendee suggestions. A hit's emails list only usable addresses, so it can be empty when every stored address is invalid."`
}

type contactSearchHit struct {
	ID            string               `json:"id"`
	AddressBookID string               `json:"address_book_id"`
	AddressBook   string               `json:"address_book"`
	Organization  string               `json:"organization" doc:"The Contact's company, or empty, so a hit can show it as the Contact list does."`
	NameHighlight fts.HighlightedText  `json:"name_highlight"`
	Snippet       *fts.HighlightedText `json:"snippet,omitempty"`
	Emails        []string             `json:"emails" nullable:"false" doc:"The Contact's usable email addresses in card order, without duplicates."`
}

type contactSearchResults struct {
	pagination.Page[contactSearchHit]
	TotalCount int `json:"total_count" doc:"Total matching Contacts in the authenticated Workspace."`
}

type contactSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         contactSearchResults
}

func registerContactSearch(api huma.API, deps Dependencies) {
	op := contactsOperation("searchContacts", http.MethodGet, "/api/v1/contacts/search", "Search Contacts in the authenticated Workspace")
	huma.Register(api, op, func(ctx context.Context, in *contactSearchInput) (*contactSearchOutput, error) {
		principal, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		results, err := searchContacts(ctx, store, principal.WorkspaceID, *in)
		return &contactSearchOutput{CacheControl: "private, no-store", Body: results}, err
	})
}

func searchContacts(ctx context.Context, store *db.Store, workspace string, in contactSearchInput) (contactSearchResults, error) {
	result := contactSearchResults{Page: pagination.Page[contactSearchHit]{Items: []contactSearchHit{}}}
	in.Query = strings.TrimSpace(in.Query)
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(workspace+"\x00"+in.AddressBookID+"\x00"+in.GroupID+"\x00"+strconv.FormatBool(in.HasEmail)+"\x00"+in.Query)))
	cursor, err := contactsCursor(in.Cursor, scope, id.PrefixContact)
	if err != nil {
		return result, err
	}
	var rank float64
	if in.Cursor != "" {
		rank, err = strconv.ParseFloat(strings.TrimPrefix(cursor.Timestamp, scope), 64)
		if err != nil || math.IsNaN(rank) || math.IsInf(rank, 0) {
			return result, NewProblem(400, "invalid_cursor", "Invalid pagination cursor")
		}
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
	match := fts.Match(fts.WorkspaceToken(workspace), "{display_name aliases emails phones org_title groups categories notes}", positive, excluded)
	err = store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		book := in.AddressBookID
		q := sqlcgen.New(tx)
		if book != "" {
			if err := checkAddressBook(ctx, q, workspace, book); err != nil {
				return err
			}
		}
		if in.GroupID != "" {
			group, err := getContactGroup(ctx, q, workspace, in.GroupID)
			if err != nil {
				return err
			}
			if book != "" && book != group.AddressBookID {
				return NewProblem(404, "not_found", "Contact Group not found")
			}
			book = group.AddressBookID
		}
		if len(positive)+len(excluded) == 0 && book == "" {
			return nil
		}
		fromWhere := `
FROM contacts_fts
JOIN contacts_fts_entries e ON e.fts_rowid = contacts_fts.rowid
JOIN contacts c ON c.id = e.contact_id AND c.id = contacts_fts.contact_id
JOIN address_books b ON b.workspace_id = c.workspace_id AND b.id = c.address_book_id
WHERE contacts_fts MATCH ? AND c.workspace_id = ?`
		args := []any{match, workspace}
		if book != "" {
			fromWhere += " AND c.address_book_id = ?"
			args = append(args, book)
		}
		if in.HasEmail {
			fromWhere += " AND contacts_fts.emails <> ''"
		}
		if in.GroupID != "" {
			fromWhere += " AND EXISTS (SELECT 1 FROM contact_group_members m WHERE m.group_id = ? AND m.member_uid = c.uid)"
			args = append(args, in.GroupID)
		}
		if err := tx.QueryRowContext(ctx, "SELECT count(*) "+fromWhere, args...).Scan(&result.TotalCount); err != nil {
			return err
		}

		type rankedHit struct {
			hit  contactSearchHit
			rank float64
		}
		// Target user fields explicitly. Automatic snippet selection can
		// pick the Workspace token because it is also part of MATCH.
		query := `WITH matched AS (
SELECT c.id, b.id AS book_id, b.name AS book_name, c.organization, contacts_fts.display_name, contacts_fts.emails AS email_list,
    CASE WHEN ?1 THEN bm25(contacts_fts, 0, 0, 12, 5, 5, 4, 4, 3, 3, 1) ELSE 0 END AS score,
    highlight(contacts_fts, 2, ?2, ?3) AS name_marked,
    CASE WHEN ?1 THEN snippet(contacts_fts, 3, ?2, ?3, '…', 20) ELSE '' END AS aliases,
    CASE WHEN ?1 THEN snippet(contacts_fts, 4, ?2, ?3, '…', 20) ELSE '' END AS emails,
    CASE WHEN ?1 THEN snippet(contacts_fts, 5, ?2, ?3, '…', 20) ELSE '' END AS phones,
    CASE WHEN ?1 THEN snippet(contacts_fts, 6, ?2, ?3, '…', 20) ELSE '' END AS org_title,
    CASE WHEN ?1 THEN snippet(contacts_fts, 7, ?2, ?3, '…', 20) ELSE '' END AS groups,
    CASE WHEN ?1 THEN snippet(contacts_fts, 8, ?2, ?3, '…', 20) ELSE '' END AS categories,
    CASE WHEN ?1 THEN snippet(contacts_fts, 9, ?2, ?3, '…', 20) ELSE '' END AS notes
` + fromWhere + `
)
SELECT id, book_id, book_name, organization, display_name, email_list, score, name_marked, aliases, emails, phones, org_title, groups, categories, notes FROM matched`
		hasTerms := len(positive) != 0
		args = append([]any{hasTerms, fts.HighlightStart, fts.HighlightEnd}, args...)
		if in.Cursor != "" {
			query += " WHERE (score, id) > (?, ?)"
			args = append(args, rank, cursor.ID)
		}
		query += " ORDER BY score, id LIMIT ?"
		rows, err := tx.QueryContext(ctx, query, append(args, in.Limit+1)...)
		if err != nil {
			return err
		}
		defer rows.Close()
		var hits []rankedHit
		for rows.Next() {
			var row rankedHit
			var name, emailList, marked, aliases, emails, phones, orgTitle, groups, categories, notes string
			if err := rows.Scan(&row.hit.ID, &row.hit.AddressBookID, &row.hit.AddressBook, &row.hit.Organization, &name, &emailList, &row.rank, &marked, &aliases, &emails, &phones, &orgTitle, &groups, &categories, &notes); err != nil {
				return err
			}
			row.hit.NameHighlight = fts.Highlights(marked, name)
			row.hit.Emails = usableEmails(emailList)
			for _, text := range []string{emails, phones, orgTitle, groups, categories, notes} {
				if row.hit.Snippet = fts.Snippet(text); row.hit.Snippet != nil {
					break
				}
			}
			if row.hit.Snippet == nil && len(row.hit.NameHighlight.Spans) == 0 {
				row.hit.Snippet = fts.Snippet(aliases)
			}
			hits = append(hits, row)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		page, err := pagination.BuildPage(hits, in.Limit, func(row rankedHit) pagination.Cursor {
			return pagination.Cursor{ID: row.hit.ID, Timestamp: scope + strconv.FormatFloat(row.rank, 'g', -1, 64)}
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

// usableEmails keeps the indexed addresses a Calendar can invite.
func usableEmails(list string) []string {
	emails := []string{}
	seen := make(map[string]bool)
	for _, email := range strings.Split(list, "\n") {
		email = strings.TrimSpace(email)
		if key := calendar.AttendeeKey(email); calendar.ValidAttendee(email) && !seen[key] {
			seen[key] = true
			emails = append(emails, email)
		}
	}
	return emails
}
