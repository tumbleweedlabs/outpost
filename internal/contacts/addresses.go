package contacts

import (
	"context"
	"encoding/json"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// ProjectedAddress is one normalized postal address projected from a Contact's
// vCard ADR property for the contact_addresses SQLite index table.
type ProjectedAddress struct {
	Position          int    `json:"position"`
	ContactName       string `json:"contact_name"`
	Label             string `json:"label"`
	FormattedAddress  string `json:"formatted_address"`
	NormalizedAddress string `json:"normalized_address"`
	SearchText        string `json:"search_text"`
}

// FormatAddress formats a vCard ADR into a clean, single-line postal address
// suitable for insertion into an iCalendar LOCATION property. It never
// includes private Contact names or address labels.
func FormatAddress(addr *Address) string {
	if addr == nil {
		return ""
	}
	streetParts := make([]string, 0, 3)
	for _, raw := range []string{addr.Street, addr.Extended, addr.POBox} {
		if cleaned := cleanAddressComponent(raw); cleaned != "" {
			streetParts = append(streetParts, cleaned)
		}
	}
	locality := cleanAddressComponent(addr.Locality)
	region := cleanAddressComponent(addr.Region)
	postal := cleanAddressComponent(addr.PostalCode)
	country := cleanAddressComponent(addr.Country)

	segments := make([]string, 0, 4)
	if len(streetParts) > 0 {
		segments = append(segments, strings.Join(streetParts, ", "))
	}
	if locality != "" {
		segments = append(segments, locality)
	}
	switch {
	case region != "" && postal != "":
		segments = append(segments, region+" "+postal)
	case region != "":
		segments = append(segments, region)
	case postal != "":
		segments = append(segments, postal)
	}
	if country != "" {
		segments = append(segments, country)
	}
	return strings.Join(segments, ", ")
}

func cleanAddressComponent(raw string) string {
	raw = strings.ReplaceAll(raw, "\r\n", "\n")
	raw = strings.ReplaceAll(raw, "\r", "\n")
	lines := strings.Split(raw, "\n")
	cleaned := make([]string, 0, len(lines))
	for _, line := range lines {
		fields := strings.Fields(line)
		if len(fields) > 0 {
			cleaned = append(cleaned, strings.Join(fields, " "))
		}
	}
	return strings.Join(cleaned, ", ")
}

func normalizeAddressKey(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSpace(s)), " "))
}

// foldAddressSearch lowercases, collapses whitespace, and strips combining
// diacritic marks so queries like "elodie" or "cafe" match "Élodie" or "Café".
func foldAddressSearch(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := true
	for _, r := range norm.NFKD.String(s) {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		b.WriteRune(unicode.ToLower(r))
		lastSpace = false
	}
	return strings.TrimSpace(b.String())
}

func resolveContactDisplayName(firstName, lastName, organization string, fields Fields) string {
	if name := strings.TrimSpace(fields.DisplayName); name != "" {
		return name
	}
	if name := strings.TrimSpace(firstName + " " + lastName); name != "" {
		return name
	}
	if name := strings.TrimSpace(fields.FirstName + " " + fields.LastName); name != "" {
		return name
	}
	if org := strings.TrimSpace(organization); org != "" {
		return org
	}
	return strings.TrimSpace(fields.Organization)
}

// ProjectContactAddresses extracts all non-empty, case-insensitively
// deduplicated vCard ADR postal addresses from a Contact in card order.
func ProjectContactAddresses(firstName, lastName, organization, card string) []ProjectedAddress {
	fields, details := Project(card)
	contactName := resolveContactDisplayName(firstName, lastName, organization, fields)
	seen := make(map[string]struct{})
	out := make([]ProjectedAddress, 0)
	for _, d := range details {
		if d.Kind != "ADR" || d.Address == nil {
			continue
		}
		formatted := FormatAddress(d.Address)
		if formatted == "" {
			continue
		}
		normKey := normalizeAddressKey(formatted)
		if normKey == "" {
			continue
		}
		if _, dup := seen[normKey]; dup {
			continue
		}
		seen[normKey] = struct{}{}
		label := strings.TrimSpace(d.Label)
		searchParts := make([]string, 0, 3)
		searchParts = append(searchParts, formatted)
		if contactName != "" {
			searchParts = append(searchParts, contactName)
		}
		if label != "" {
			searchParts = append(searchParts, label)
		}
		searchText := foldAddressSearch(strings.Join(searchParts, " "))
		if searchText == "" {
			searchText = normKey
		}
		out = append(out, ProjectedAddress{
			Position:          len(out),
			ContactName:       contactName,
			Label:             label,
			FormattedAddress:  formatted,
			NormalizedAddress: normKey,
			SearchText:        searchText,
		})
	}
	return out
}

// ContactAddressesJSON projects a Contact's canonical vCard ADR addresses into
// a JSON array for the outpost_contact_addresses SQLite scalar function used
// during migration backfill.
func ContactAddressesJSON(firstName, lastName, organization, card string) (string, error) {
	addrs := ProjectContactAddresses(firstName, lastName, organization, card)
	data, err := json.Marshal(addrs)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// SyncContactAddressesTx reconciles one Contact's projected contact_addresses
// rows inside the caller's write transaction.
func SyncContactAddressesTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Contact, deleted bool) error {
	if err := q.DeleteContactAddressesByContact(ctx, sqlcgen.DeleteContactAddressesByContactParams{
		WorkspaceID: row.WorkspaceID,
		ContactID:   row.ID,
	}); err != nil {
		return err
	}
	if deleted {
		return nil
	}
	for _, addr := range ProjectContactAddresses(row.FirstName, row.LastName, row.Organization, row.Card) {
		if err := q.InsertContactAddress(ctx, sqlcgen.InsertContactAddressParams{
			WorkspaceID:       row.WorkspaceID,
			ContactID:         row.ID,
			Position:          int64(addr.Position),
			ContactName:       addr.ContactName,
			Label:             addr.Label,
			FormattedAddress:  addr.FormattedAddress,
			NormalizedAddress: addr.NormalizedAddress,
			SearchText:        addr.SearchText,
		}); err != nil {
			return err
		}
	}
	return nil
}
