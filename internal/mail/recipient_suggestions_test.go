package mail

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func TestRecipientSuggestionParseContactAliases(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name        string
		displayName string
		raw         string
		want        []string
	}{
		{
			name:        "empty raw",
			displayName: "Jane Doe",
			raw:         "\n\n  \n",
			want:        nil,
		},
		{
			name:        "drops words already in display name",
			displayName: "Jane Doe",
			raw:         "\nJane\n\nDoe\n",
			want:        nil,
		},
		{
			name:        "drops words already in punctuated display name",
			displayName: "Doe, Jane",
			raw:         "\nJane\n\nDoe\n\nJD",
			want:        []string{"JD"},
		},
		{
			name:        "keeps nicknames and deduplicates case-insensitively",
			displayName: "Jane Doe",
			raw:         "\nJane\n\nDoe\n\nJanie\nJD\njanie\n",
			want:        []string{"Janie", "JD"},
		},
		{
			name:        "keeps nickname that is a prefix of display name word",
			displayName: "Robert Field",
			raw:         "\nRobert\n\nField\n\nRob\nBobby",
			want:        []string{"Rob", "Bobby"},
		},
		{
			name:        "keeps structured name parts absent from custom display name",
			displayName: "J. Doe",
			raw:         "Dr.\nJane\nMarie\nDoe\nJr.\nJanie",
			want:        []string{"Dr.", "Jane", "Marie", "Jr.", "Janie"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := parseContactAliases(tc.displayName, tc.raw)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("parseContactAliases(%q, %q) = %#v, want %#v", tc.displayName, tc.raw, got, tc.want)
			}
		})
	}
}

func seedSuggestedContact(t *testing.T, f *threadFixture, bookID, card string) string {
	t.Helper()
	contactID := id.MustNew(id.PrefixContact)
	fields, _ := contacts.Project(card)
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
			ID:            contactID,
			WorkspaceID:   f.ws,
			AddressBookID: bookID,
			Uid:           contactID,
			FirstName:     fields.FirstName,
			LastName:      fields.LastName,
			Organization:  fields.Organization,
			Card:          card,
		}); err != nil {
			return err
		}
		return db.IndexContacts(ctx, q, f.ws, contactID)
	}); err != nil {
		t.Fatalf("seedSuggestedContact: %v", err)
	}
	return contactID
}

func TestRecipientSuggestionsIncludeOrganizationAndAliases(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	acct := f.account(f.ws)

	bookID := id.MustNew(id.PrefixAddressBook)
	if err := f.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID:          bookID,
			WorkspaceID: f.ws,
			Name:        "Work",
			Slug:        "work",
		})
		return err
	}); err != nil {
		t.Fatalf("CreateAddressBook: %v", err)
	}

	janeID := seedSuggestedContact(t, f, bookID, strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"FN:Jane Doe",
		"N:Doe;Jane;Marie;;",
		"ORG:Acme Corp",
		"NICKNAME:Janie",
		"NICKNAME:JD",
		"EMAIL:jane@acme.test",
		"EMAIL:jane.personal@home.test",
		"END:VCARD",
	}, "\r\n"))

	plainID := seedSuggestedContact(t, f, bookID, strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"FN:Sam Plain",
		"N:Plain;Sam;;;",
		"EMAIL:sam@plain.test",
		"END:VCARD",
	}, "\r\n"))

	robertID := seedSuggestedContact(t, f, bookID, strings.Join([]string{
		"BEGIN:VCARD",
		"VERSION:3.0",
		"FN:Robert Field",
		"N:Field;Robert;;;",
		"ORG:Field Works",
		"NICKNAME:Rob",
		"EMAIL:Rob@Corp.test",
		"END:VCARD",
	}, "\r\n"))

	// Seed a correspondent owned by Robert Field under another mail name, and a
	// mail-history-only correspondent.
	f.exec(`INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
		VALUES (?, ?, 'rob@corp.test', 'rob@corp.test', 'Bobby', '2026-11-01T10:00:00Z')`, acct, f.ws)
	f.exec(`INSERT INTO mail_correspondents (mail_account_id, workspace_id, address_key, address, name, last_sent_at)
		VALUES (?, ?, 'dana@history.test', 'dana@history.test', 'Dana History', '2026-11-01T11:00:00Z')`, acct, f.ws)

	// Matching by organization returns Organization and Aliases on each address.
	got, err := f.svc.SuggestRecipients(t.Context(), f.ws, "acm", 8)
	if err != nil {
		t.Fatalf("SuggestRecipients(acm): %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("SuggestRecipients(acm) returned %d items, want 2: %+v", len(got), got)
	}
	wantAliases := []string{"Marie", "Janie", "JD"}
	for i, item := range got {
		if item.Source != RecipientSourceContact || item.ContactID != janeID {
			t.Fatalf("item[%d] = %+v, want Contact %s", i, item, janeID)
		}
		if item.Organization != "Acme Corp" {
			t.Fatalf("item[%d].Organization = %q, want Acme Corp", i, item.Organization)
		}
		if !slices.Equal(item.Aliases, wantAliases) {
			t.Fatalf("item[%d].Aliases = %#v, want %#v", i, item.Aliases, wantAliases)
		}
	}
	// Mutating one suggestion's Aliases slice must not affect another address from the same Contact.
	got[0].Aliases[0] = "Mutated"
	if got[1].Aliases[0] != "Marie" {
		t.Fatalf("Aliases slice shared across addresses: got[1].Aliases = %#v", got[1].Aliases)
	}

	// Matching by nickname returns the Contact with Organization and Aliases.
	got, err = f.svc.SuggestRecipients(t.Context(), f.ws, "janie", 8)
	if err != nil {
		t.Fatalf("SuggestRecipients(janie): %v", err)
	}
	if len(got) != 2 || got[0].Organization != "Acme Corp" || !slices.Equal(got[0].Aliases, wantAliases) {
		t.Fatalf("SuggestRecipients(janie) = %+v", got)
	}

	// A Contact with no organization and no extra aliases omits both fields in JSON.
	got, err = f.svc.SuggestRecipients(t.Context(), f.ws, "sam", 8)
	if err != nil {
		t.Fatalf("SuggestRecipients(sam): %v", err)
	}
	if len(got) != 1 || got[0].ContactID != plainID || got[0].Organization != "" || len(got[0].Aliases) != 0 {
		t.Fatalf("SuggestRecipients(sam) = %+v", got)
	}
	rawPlain, err := json.Marshal(got[0])
	if err != nil {
		t.Fatalf("json.Marshal(plain): %v", err)
	}
	if strings.Contains(string(rawPlain), `"organization"`) || strings.Contains(string(rawPlain), `"aliases"`) {
		t.Fatalf("plain Contact JSON should omit empty organization/aliases, got %s", rawPlain)
	}

	// A correspondent owned by a Contact inherits that Contact's Organization and Aliases.
	got, err = f.svc.SuggestRecipients(t.Context(), f.ws, "bobby", 8)
	if err != nil {
		t.Fatalf("SuggestRecipients(bobby): %v", err)
	}
	if len(got) != 1 || got[0].ContactID != robertID || got[0].Organization != "Field Works" || !slices.Equal(got[0].Aliases, []string{"Rob"}) {
		t.Fatalf("SuggestRecipients(bobby) = %+v", got)
	}

	// A mail-history-only correspondent omits organization and aliases in JSON.
	got, err = f.svc.SuggestRecipients(t.Context(), f.ws, "dana", 8)
	if err != nil {
		t.Fatalf("SuggestRecipients(dana): %v", err)
	}
	if len(got) != 1 || got[0].Source != RecipientSourceCorrespondent || got[0].Organization != "" || len(got[0].Aliases) != 0 {
		t.Fatalf("SuggestRecipients(dana) = %+v", got)
	}
	rawCorr, err := json.Marshal(got[0])
	if err != nil {
		t.Fatalf("json.Marshal(correspondent): %v", err)
	}
	if strings.Contains(string(rawCorr), `"organization"`) || strings.Contains(string(rawCorr), `"aliases"`) {
		t.Fatalf("correspondent JSON should omit organization/aliases, got %s", rawCorr)
	}
}
