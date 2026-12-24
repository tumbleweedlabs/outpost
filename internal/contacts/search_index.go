package contacts

import (
	"encoding/json"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

func init() {
	db.RegisterContactSearchFields(SearchFieldsJSON)
	db.RegisterContactHasEmbeddedPhoto(func(card string) bool {
		photo, _ := EmbeddedPhoto(card)
		return photo != nil
	})
	db.RegisterContactBirthdayProjection(BirthdayProjectionJSON)
}

// BirthdayProjectionJSON projects a Contact's vCard birthday into a compact
// JSON payload used by the outpost_contact_birthday SQLite scalar function
// during migration backfill.
func BirthdayProjectionJSON(firstName, lastName, organization, card string) (string, bool, error) {
	_, month, day, ok := BirthdayDate(card)
	if !ok {
		return "", false, nil
	}
	data, err := json.Marshal(struct {
		Month   int    `json:"month"`
		Day     int    `json:"day"`
		Summary string `json:"summary"`
	}{
		Month:   int(month),
		Day:     day,
		Summary: BirthdaySummary(firstName, lastName, organization, card),
	})
	if err != nil {
		return "", false, err
	}
	return string(data), true, nil
}

// SearchFieldsJSON projects a canonical vCard into the JSON object consumed by
// the contact_search_source view and contacts_fts backfill. Photos and raw
// cards are excluded from the FTS index.
func SearchFieldsJSON(card string) (string, error) {
	fields, details := Project(card)
	name := fields.DisplayName
	aliases := []string{fields.NamePrefix, fields.FirstName, fields.MiddleName, fields.LastName, fields.NameSuffix}
	orgTitle := []string{fields.Organization, fields.Department}
	var emails, phones, notes []string
	for _, detail := range details {
		switch detail.Kind {
		case "EMAIL":
			emails = append(emails, detail.Value)
		case "TEL":
			phones = append(phones, detail.Value)
			number, _, _ := strings.Cut(detail.Value, ";")
			digits := strings.Map(func(r rune) rune {
				if r >= '0' && r <= '9' {
					return r
				}
				return -1
			}, number)
			if digits != "" && digits != number {
				phones = append(phones, digits)
			}
			// Match NANP numbers with or without their country code.
			if len(digits) == 11 && digits[0] == '1' {
				phones = append(phones, digits[1:])
			}
		case "TITLE":
			orgTitle = append(orgTitle, detail.Value)
		case "NOTE":
			notes = append(notes, detail.Value)
		case "NICKNAME":
			aliases = append(aliases, detail.Value)
		}
	}
	if name == "" {
		name = strings.TrimSpace(strings.Join(aliases, " "))
		if name == "" {
			name = fields.Organization
		}
	}
	data, err := json.Marshal(struct {
		Name, Aliases, Emails, Phones, OrgTitle, Categories, Notes string
	}{
		name, strings.Join(aliases, "\n"), strings.Join(emails, "\n"),
		strings.Join(phones, "\n"), strings.Join(orgTitle, "\n"),
		strings.Join(InlineCategories(card), "\n"), strings.Join(notes, "\n"),
	})
	return string(data), err
}
