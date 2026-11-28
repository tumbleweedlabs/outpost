package db

import (
	"database/sql/driver"
	"encoding/json"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"modernc.org/sqlite"
)

// The backfill and live writer use the same vCard projection, including
// unfolded properties and escaped values. Keep photos and raw cards out of FTS.
func init() {
	sqlite.MustRegisterDeterministicScalarFunction("outpost_contact_search_fields", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			card, _ := args[0].(string)
			fields, details := contacts.Project(card)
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
				strings.Join(contacts.InlineCategories(card), "\n"), strings.Join(notes, "\n"),
			})
			return string(data), err
		})
}
