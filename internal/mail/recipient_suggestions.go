package mail

import (
	"context"
	"database/sql"
	"fmt"
	netmail "net/mail"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const (
	RecipientSourceContact       = "contact"
	RecipientSourceCorrespondent = "correspondent"

	defaultRecipientSuggestions = 8
	maxRecipientSuggestions     = 20
	minContactSuggestionBatch   = 64
	maxContactSuggestionPages   = 8
)

// RecipientSuggestion is one address the composer can offer while the User
// types a recipient.
type RecipientSuggestion struct {
	Name          string   `json:"name" doc:"Display name, empty when none is known."`
	Address       string   `json:"address" doc:"Email address."`
	Source        string   `json:"source" enum:"contact,correspondent" doc:"contact for a saved Contact, correspondent for someone the User wrote to or heard from."`
	ContactID     string   `json:"contact_id,omitempty" doc:"Contact identifier when source is contact."`
	AddressBookID string   `json:"address_book_id,omitempty" doc:"Address Book identifier when source is contact."`
	AddressBook   string   `json:"address_book,omitempty" doc:"Address Book name when source is contact."`
	Organization  string   `json:"organization,omitempty" doc:"Contact organization when source is contact."`
	Aliases       []string `json:"aliases,omitempty" nullable:"false" doc:"Contact aliases and alternate name parts when source is contact."`
}

// SuggestRecipients lists the Workspace's saved Contacts whose name, alias,
// organization or email matches query, then recent correspondents whose
// address or name matches it. Each address appears once. A correspondent a
// Contact owns is shown as that Contact, after the Contacts that matched by
// themselves. People written to come before people only heard from. The
// Workspace's own Mail Account addresses never appear.
func (s *Service) SuggestRecipients(ctx context.Context, workspaceID, query string, limit int) ([]RecipientSuggestion, error) {
	if limit <= 0 {
		limit = defaultRecipientSuggestions
	}
	limit = min(limit, maxRecipientSuggestions)
	query = strings.TrimSpace(query)
	out := []RecipientSuggestion{}
	terms := suggestionTerms(query)
	if len(terms) == 0 {
		return out, nil
	}
	wsToken := fts.WorkspaceToken(workspaceID)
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

		contactMatch := fts.Match(wsToken, "{display_name aliases emails org_title}", terms, nil)
		// Several Contacts can share an address, so read full pages until the
		// list is full, up to a bounded cap.
		batch := max(limit*4, minContactSuggestionBatch)
		for page := range maxContactSuggestionPages {
			matched, err := contactsMatching(ctx, tx, workspaceID, contactMatch, batch, page*batch)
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
		if len(out) >= limit {
			return nil
		}

		correspondentMatch := fts.Match(wsToken, "{address name}", terms, nil)
		rows, err := correspondentsMatching(ctx, tx, workspaceID, correspondentMatch, limit*3)
		if err != nil {
			return err
		}
		var candidates []correspondentCandidate
		for _, row := range rows {
			// Fold Unicode case in Go (SQLite's lower() folds ASCII only) while
			// preserving the original address casing for delivery.
			key := strings.ToLower(row.address)
			if !seen[key] && validSuggestionAddress(row.address) {
				row.key = key
				candidates = append(candidates, row)
			}
		}
		owners, err := contactsOwning(ctx, tx, workspaceID, candidates)
		if err != nil {
			return err
		}
		for _, row := range candidates {
			if owner, ok := owners[row.key]; ok {
				add(owner.contact.suggestion(owner.address))
			}
		}
		for _, row := range candidates {
			add(RecipientSuggestion{Name: row.name, Address: row.address, Source: RecipientSourceCorrespondent})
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
	rows, err := tx.QueryContext(ctx, "SELECT email FROM mail_accounts WHERE workspace_id = ?", workspaceID)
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
		own[strings.ToLower(strings.TrimSpace(address))] = true
	}
	return own, rows.Err()
}

type correspondentCandidate struct {
	key     string
	address string
	name    string
}

const correspondentsMatchingQuery = `SELECT
    CAST(max(c.address) AS TEXT) AS address,
    CAST(max(c.name) AS TEXT) AS name,
    CAST(max(max(c.last_sent_at, c.last_received_at)) AS TEXT) AS last_at
FROM mail_correspondents_fts
CROSS JOIN mail_correspondents c ON c.id = mail_correspondents_fts.rowid
WHERE mail_correspondents_fts MATCH ?
  AND c.workspace_id = ?
  AND c.address_key NOT IN (SELECT lower(a.email) FROM mail_accounts a WHERE a.workspace_id = ?)
GROUP BY c.address_key
ORDER BY max(c.last_sent_at) <> '' DESC, last_at DESC, c.address_key
LIMIT ?`

// correspondentsMatching looks up recent correspondents through the FTS5 index,
// putting people written to ahead of people only heard from, newest first.
func correspondentsMatching(ctx context.Context, tx *sql.Tx, workspaceID, match string, limit int) ([]correspondentCandidate, error) {
	rows, err := tx.QueryContext(ctx, correspondentsMatchingQuery, match, workspaceID, workspaceID, limit)
	if err != nil {
		return nil, fmt.Errorf("search mail correspondents: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []correspondentCandidate
	for rows.Next() {
		var row correspondentCandidate
		var lastAt string
		if err := rows.Scan(&row.address, &row.name, &lastAt); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

type suggestedContact struct {
	id, bookID, book, name, organization string
	aliases                              []string
	emails                               []string
}

func (c suggestedContact) suggestion(address string) RecipientSuggestion {
	return RecipientSuggestion{
		Name:          c.name,
		Address:       address,
		Source:        RecipientSourceContact,
		ContactID:     c.id,
		AddressBookID: c.bookID,
		AddressBook:   c.book,
		Organization:  c.organization,
		Aliases:       slices.Clone(c.aliases),
	}
}

// parseContactAliases extracts distinct, non-empty aliases from the FTS
// aliases column, dropping entries whose words already appear in displayName.
func parseContactAliases(displayName, raw string) []string {
	nameWords := map[string]bool{}
	for _, word := range fts.Tokenize(strings.ToLower(displayName)) {
		nameWords[word] = true
	}
	var out []string
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, "\n") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		key := strings.ToLower(part)
		if seen[key] {
			continue
		}
		seen[key] = true
		partWords := fts.Tokenize(key)
		allInName := len(partWords) > 0
		for _, word := range partWords {
			if !nameWords[word] {
				allInName = false
				break
			}
		}
		if allInName {
			continue
		}
		out = append(out, part)
	}
	return out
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
CROSS JOIN contacts_fts_entries e ON e.fts_rowid = contacts_fts.rowid
CROSS JOIN contacts c ON c.id = e.contact_id AND c.id = contacts_fts.contact_id
CROSS JOIN address_books b ON b.workspace_id = c.workspace_id AND b.id = c.address_book_id
WHERE contacts_fts MATCH ? AND c.workspace_id = ? AND contacts_fts.emails <> ''`

const contactsMatchingQuery = `SELECT c.id, b.id, b.name, c.organization, contacts_fts.display_name, contacts_fts.aliases, contacts_fts.emails` +
	suggestedContactsFrom + `
ORDER BY bm25(contacts_fts, 0, 0, 12, 5, 5, 4, 4, 3, 3, 1), c.id
LIMIT ? OFFSET ?`

func contactsMatching(ctx context.Context, tx *sql.Tx, workspaceID, match string, limit, offset int) ([]suggestedContact, error) {
	rows, err := tx.QueryContext(ctx, contactsMatchingQuery, match, workspaceID, limit, offset)
	if err != nil {
		return nil, fmt.Errorf("match contacts: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []suggestedContact
	for rows.Next() {
		var contact suggestedContact
		var aliases, emails string
		if err := rows.Scan(&contact.id, &contact.bookID, &contact.book, &contact.organization, &contact.name, &aliases, &emails); err != nil {
			return nil, err
		}
		contact.organization = strings.TrimSpace(contact.organization)
		contact.aliases = parseContactAliases(contact.name, aliases)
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

// contactEmailMatchExpr builds an FTS5 MATCH expression for Contacts in
// workspaceID whose emails column contains any of the given addresses.
func contactEmailMatchExpr(wsToken string, addresses []string) string {
	var phrases []string
	for _, addr := range addresses {
		if tokens := fts.Tokenize(addr); len(tokens) > 0 {
			phrases = append(phrases, `{emails} : ("`+strings.Join(tokens, `" + "`)+`")`)
		}
	}
	if len(phrases) == 0 {
		return ""
	}
	return "ws_token : " + wsToken + " AND (" + strings.Join(phrases, " OR ") + ")"
}

// contactsOwning finds the saved Contacts that hold each correspondent's
// address, keyed by the lowercased address. The first Contact found wins.
func contactsOwning(ctx context.Context, tx *sql.Tx, workspaceID string, candidates []correspondentCandidate) (map[string]ownedAddress, error) {
	owners := map[string]ownedAddress{}
	addresses := make([]string, 0, len(candidates))
	for _, row := range candidates {
		addresses = append(addresses, row.address)
	}
	match := contactEmailMatchExpr(fts.WorkspaceToken(workspaceID), addresses)
	if match == "" {
		return owners, nil
	}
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
