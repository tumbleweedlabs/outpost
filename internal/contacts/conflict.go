package contacts

import (
	"slices"
	"strings"
)

// FieldChange is one Contact or Contact Group field that differs between the
// provider's copy and the local edit of a Sync Conflict.
type FieldChange struct {
	Field  string
	Label  string
	Remote string
	Local  string
}

// ChangedFields compares two copies of a Contact or Contact Group and lists
// only the fields that differ. Either copy may be empty, such as when the
// provider deleted the card. memberName names a group member by its UID; it
// may return "" for a member Outpost does not have. A difference the listed
// fields do not show, such as a changed photo, is reported as "other" so the
// User knows to look at the raw vCard.
func ChangedFields(remote, local string, memberName func(uid string) string) []FieldChange {
	theirs, ours := cardConflictFields(remote, memberName), cardConflictFields(local, memberName)
	changes := []FieldChange{}
	for i, field := range theirs {
		if field.value != ours[i].value {
			changes = append(changes, FieldChange{Field: field.name, Label: field.label, Remote: field.value, Local: ours[i].value})
		}
	}
	if len(changes) == 0 && remote != "" && local != "" && !SameRemote(remote, local) {
		changes = append(changes, FieldChange{Field: "other", Label: "Other details", Remote: "Different", Local: "Different"})
	}
	return changes
}

type cardConflictField struct {
	name, label, value string
}

func cardConflictFields(raw string, memberName func(uid string) string) []cardConflictField {
	card, isGroup := "", false
	if raw != "" {
		if entry, err := InspectDAV(raw); err == nil {
			card, isGroup = entry.Card, entry.Group
		}
	}
	if group, err := ParseGroupCard(card); isGroup && err == nil {
		members := make([]string, 0, len(group.MemberUIDs))
		for _, uid := range group.MemberUIDs {
			name := ""
			if memberName != nil {
				name = memberName(uid)
			}
			if name == "" {
				name = uid
			}
			members = append(members, name)
		}
		slices.Sort(members)
		return []cardConflictField{
			{"name", "Name", group.Name},
			{"members", "Members", strings.Join(members, ", ")},
			{"organization", "Organization", ""},
			{"emails", "Email", ""},
			{"phones", "Phone", ""},
			{"addresses", "Address", ""},
			{"urls", "Website", ""},
			{"dates", "Dates", ""},
			{"title", "Job title", ""},
			{"nickname", "Nickname", ""},
			{"note", "Note", ""},
		}
	}
	name := ""
	fields, details := Fields{}, []Detail{}
	if card != "" {
		fields, details = Project(card)
		name = fields.DisplayName
		if name == "" {
			name = strings.TrimSpace(strings.Join([]string{fields.FirstName, fields.LastName}, " "))
		}
	}
	organization := fields.Organization
	if fields.Department != "" {
		organization = strings.TrimSpace(organization + " · " + fields.Department)
	}
	values := map[string][]string{}
	for _, detail := range details {
		value := detail.Value
		if detail.Address != nil {
			parts := []string{}
			for _, part := range detail.Address.components() {
				if *part != "" {
					parts = append(parts, *part)
				}
			}
			value = strings.Join(parts, ", ")
		}
		if detail.Label != "" {
			value = detail.Label + ": " + value
		}
		values[detail.Kind] = append(values[detail.Kind], value)
	}
	list := func(kinds ...string) string {
		var out []string
		for _, kind := range kinds {
			out = append(out, values[kind]...)
		}
		return strings.Join(out, "; ")
	}
	return []cardConflictField{
		{"name", "Name", name},
		{"members", "Members", ""},
		{"organization", "Organization", organization},
		{"emails", "Email", list("EMAIL")},
		{"phones", "Phone", list("TEL")},
		{"addresses", "Address", list("ADR")},
		{"urls", "Website", list("URL", "IMPP", "X-SOCIALPROFILE")},
		{"dates", "Dates", list("BDAY", "ANNIVERSARY")},
		{"title", "Job title", list("TITLE")},
		{"nickname", "Nickname", list("NICKNAME")},
		{"note", "Note", list("NOTE")},
	}
}
