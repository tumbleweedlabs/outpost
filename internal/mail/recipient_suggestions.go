package mail

import (
	"context"
	"database/sql"
	"fmt"
	netmail "net/mail"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const (
	RecipientSourceContact       = "contact"
	RecipientSourceCorrespondent = "correspondent"

	defaultRecipientSuggestions = 8
	maxRecipientSuggestions     = 20
	maxContactSuggestionPages   = 4
)

// RecipientSuggestion is one address the composer can offer while the User
// types a recipient.
type RecipientSuggestion struct {
	Name          string `json:"name" doc:"Display name, empty when none is known."`
	Address       string `json:"address" doc:"Email address."`
	Source        string `json:"source" enum:"contact,correspondent" doc:"contact for a saved Contact, correspondent for someone the User wrote to or heard from."`
	ContactID     string `json:"contact_id,omitempty" doc:"Contact identifier when source is contact."`
	AddressBookID string `json:"address_book_id,omitempty" doc:"Address Book identifier when source is contact."`
	AddressBook   string `json:"address_book,omitempty" doc:"Address Book name when source is contact."`
}

// SuggestRecipients lists the Workspace's saved Contacts whose name, alias,
// organization or email matches query, then recent correspondents whose
// address, domain or name starts with it. Each address appears once. A
// correspondent a Contact owns is shown as that Contact, after the Contacts
// that matched by themselves. People written to come before people only
// heard from. The Workspace's own Mail Account addresses never appear.
func (s *Service) SuggestRecipients(ctx context.Context, workspaceID, query string, limit int) ([]RecipientSuggestion, error) {
	if limit <= 0 {
		limit = defaultRecipientSuggestions
	}
	limit = min(limit, maxRecipientSuggestions)
	query = strings.TrimSpace(query)
	out := []RecipientSuggestion{}
	if query == "" {
		return out, nil
	}
	err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		seen, err := ownMailAddresses(ctx, tx, workspaceID)
		if err != nil {
			return err
		}
		add := func(item RecipientSuggestion) {
			key := strings.ToLower(item.Address)
			if len(out) < limit && !seen[key] {
				seen[key] = true
				out = append(out, item)
			}
		}

		if terms := suggestionTerms(query); len(terms) > 0 {
			match := fts.Match(fts.WorkspaceToken(workspaceID), "{display_name aliases emails org_title}", terms, nil)
			// Several Contacts can share an address, so read more pages until
			// the list is full, up to a few pages.
			batch := limit * 2
			for page := range maxContactSuggestionPages {
				matched, err := contactsMatching(ctx, tx, workspaceID, match, batch, page*batch)
				if err != nil {
					return err
				}
				for _, contact := range matched {
					for _, address := range contact.emailsFirstMatching(query) {
						add(contact.suggestion(address))
					}
				}
				if len(out) >= limit || len(matched) < batch {
					break
				}
			}
		}
		if len(out) >= limit {
			return nil
		}

		rows, err := sqlcgen.New(tx).SearchMailCorrespondents(ctx, sqlcgen.SearchMailCorrespondentsParams{
			WorkspaceID: workspaceID,
			Prefix:      strings.ToLower(query),
			RowLimit:    int64(limit * 3),
		})
		if err != nil {
			return fmt.Errorf("search mail correspondents: %w", err)
		}
		var candidates []sqlcgen.SearchMailCorrespondentsRow
		for _, row := range rows {
			// SQLite's lower() folds ASCII only; fold the rest here so the
			// address compares equal to a Contact's.
			row.Address = strings.ToLower(row.Address)
			if !seen[row.Address] && validSuggestionAddress(row.Address) {
				candidates = append(candidates, row)
			}
		}
		owners, err := contactsOwning(ctx, tx, workspaceID, candidates)
		if err != nil {
			return err
		}
		for _, row := range candidates {
			if owner, ok := owners[row.Address]; ok {
				add(owner.contact.suggestion(owner.address))
			}
		}
		for _, row := range candidates {
			add(RecipientSuggestion{Name: row.Name, Address: row.Address, Source: RecipientSourceCorrespondent})
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// suggestionTerms reads every word of the query as plain text to match by
// prefix: quotes, minus signs and search operators carry no meaning here.
func suggestionTerms(query string) []fts.Term {
	var terms []fts.Term
	for _, lex := range fts.Lex(query) {
		if tokens := fts.Tokenize(lex.Text); len(tokens) > 0 {
			terms = append(terms, fts.Term{Tokens: tokens})
		}
	}
	return terms
}

func ownMailAddresses(ctx context.Context, tx *sql.Tx, workspaceID string) (map[string]bool, error) {
	rows, err := tx.QueryContext(ctx, "SELECT lower(email) FROM mail_accounts WHERE workspace_id = ?", workspaceID)
	if err != nil {
		return nil, fmt.Errorf("list own mail addresses: %w", err)
	}
	defer func() { _ = rows.Close() }()
	own := map[string]bool{}
	for rows.Next() {
		var address string
		if err := rows.Scan(&address); err != nil {
			return nil, err
		}
		own[address] = true
	}
	return own, rows.Err()
}

type suggestedContact struct {
	id, bookID, book, name string
	emails                 []string
}

func (c suggestedContact) suggestion(address string) RecipientSuggestion {
	return RecipientSuggestion{
		Name: c.name, Address: address, Source: RecipientSourceContact,
		ContactID: c.id, AddressBookID: c.bookID, AddressBook: c.book,
	}
}

// emailsFirstMatching puts the addresses that start with the query, or whose
// domain does, ahead of the Contact's other addresses.
func (c suggestedContact) emailsFirstMatching(query string) []string {
	query = strings.ToLower(query)
	var first, rest []string
	for _, email := range c.emails {
		lower := strings.ToLower(email)
		_, domain, _ := strings.Cut(lower, "@")
		if strings.HasPrefix(lower, query) || strings.HasPrefix(domain, query) {
			first = append(first, email)
		} else {
			rest = append(rest, email)
		}
	}
	return append(first, rest...)
}

const suggestedContactsFrom = `
FROM contacts_fts
JOIN contacts_fts_entries e ON e.fts_rowid = contacts_fts.rowid
JOIN contacts c ON c.id = e.contact_id AND c.id = contacts_fts.contact_id
JOIN address_books b ON b.workspace_id = c.workspace_id AND b.id = c.address_book_id
WHERE contacts_fts MATCH ? AND c.workspace_id = ? AND contacts_fts.emails <> ''`

func contactsMatching(ctx context.Context, tx *sql.Tx, workspaceID, match string, limit, offset int) ([]suggestedContact, error) {
	rows, err := tx.QueryContext(ctx, `SELECT c.id, b.id, b.name, contacts_fts.display_name, contacts_fts.emails`+
		suggestedContactsFrom+`
ORDER BY bm25(contacts_fts, 0, 0, 12, 5, 5, 4, 4, 3, 3, 1), c.id
LIMIT ? OFFSET ?`, match, workspaceID, limit, offset)
	if err != nil {
		return nil, fmt.Errorf("match contacts: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []suggestedContact
	for rows.Next() {
		var contact suggestedContact
		var emails string
		if err := rows.Scan(&contact.id, &contact.bookID, &contact.book, &contact.name, &emails); err != nil {
			return nil, err
		}
		for _, email := range strings.Split(emails, "\n") {
			if email = strings.TrimSpace(email); validSuggestionAddress(email) {
				contact.emails = append(contact.emails, email)
			}
		}
		out = append(out, contact)
	}
	return out, rows.Err()
}

type ownedAddress struct {
	contact suggestedContact
	address string
}

// contactsOwning finds the saved Contacts that hold each correspondent's
// address, keyed by the lowercased address. The first Contact found wins.
func contactsOwning(ctx context.Context, tx *sql.Tx, workspaceID string, candidates []sqlcgen.SearchMailCorrespondentsRow) (map[string]ownedAddress, error) {
	owners := map[string]ownedAddress{}
	var phrases []string
	for _, row := range candidates {
		if tokens := fts.Tokenize(row.Address); len(tokens) > 0 {
			phrases = append(phrases, `{emails} : ("`+strings.Join(tokens, `" + "`)+`")`)
		}
	}
	if len(phrases) == 0 {
		return owners, nil
	}
	match := "ws_token : " + fts.WorkspaceToken(workspaceID) + " AND (" + strings.Join(phrases, " OR ") + ")"
	contacts, err := contactsMatching(ctx, tx, workspaceID, match, len(candidates)*4, 0)
	if err != nil {
		return nil, err
	}
	for _, contact := range contacts {
		for _, email := range contact.emails {
			key := strings.ToLower(email)
			if _, taken := owners[key]; !taken {
				owners[key] = ownedAddress{contact: contact, address: email}
			}
		}
	}
	return owners, nil
}

// validSuggestionAddress keeps bare addresses the composer can send to.
func validSuggestionAddress(address string) bool {
	if address == "" || len(address) > 320 || strings.ContainsAny(address, " <>,;\"()") {
		return false
	}
	parsed, err := netmail.ParseAddress(address)
	return err == nil && strings.EqualFold(parsed.Address, address)
}
