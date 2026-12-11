package providersync

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
)

func recordedPerson(t *testing.T, name string) GoogleContact {
	t.Helper()
	data, err := os.ReadFile("testdata/google-people/" + name)
	if err != nil {
		t.Fatal(err)
	}
	var person GoogleContact
	if err := json.Unmarshal(data, &person); err != nil {
		t.Fatal(err)
	}
	return person
}

// rawField is one field of a raw person or request body, re-encoded so two
// can be compared.
func rawField(t *testing.T, v any) string {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	_ = json.Unmarshal(data, &decoded)
	data, _ = json.Marshal(decoded)
	return string(data)
}

func storedField(t *testing.T, person GoogleContact, field string) []any {
	t.Helper()
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(person.Raw, &raw); err != nil {
		t.Fatal(err)
	}
	var entries []any
	_ = json.Unmarshal(raw[field], &entries)
	return entries
}

func editCard(t *testing.T, card string, replace ...string) string {
	t.Helper()
	unfolded := unfoldCard(card)
	for i := 0; i+1 < len(replace); i += 2 {
		if replace[i] == "" {
			unfolded = strings.Replace(unfolded, "END:VCARD\r\n", replace[i+1]+"\r\nEND:VCARD\r\n", 1)
			continue
		}
		if !strings.Contains(unfolded, replace[i]) {
			t.Fatalf("card has no %q:\n%s", replace[i], unfolded)
		}
		unfolded = strings.Replace(unfolded, replace[i], replace[i+1], 1)
	}
	return unfolded
}

// TestPlanGoogleContactUpdate checks that an update names only the person
// fields a card change touched and sends unchanged entries back exactly as
// Google stored them, so fields, entries and memberships Outpost does not
// show survive.
func TestPlanGoogleContactUpdate(t *testing.T) {
	ada := recordedPerson(t, "person-ada.json")
	if ada.ETag == "" || ada.UID() != GoogleUID("people/c1001") {
		t.Fatalf("the recorded person did not decode: %+v", ada)
	}
	card := GoogleContactCard(GooglePeopleAPI, ada).Data

	if update, err := PlanGoogleContactUpdate(ada, card); err != nil || !update.Empty() {
		t.Fatalf("an unchanged card planned %+v, %v", update, err)
	}
	// Properties Google has no field for, and Outpost's own bookkeeping, are
	// not changes Google can take.
	extra := editCard(t, card, "", "PHOTO:data:image/png;base64,AAAA", "", "X-CUSTOM:kept in Outpost", "", "PRODID:-//Outpost//EN")
	if update, err := PlanGoogleContactUpdate(ada, extra); err != nil || !update.Empty() {
		t.Fatalf("properties Google cannot hold planned %+v, %v", update, err)
	}

	tests := []struct {
		name  string
		card  string
		mask  []string
		check func(t *testing.T, body map[string]any)
	}{
		{
			name: "renamed",
			card: editCard(t, card, "FN:Ada Lovelace", "FN:Augusta King", "N:Lovelace;Ada;;;", "N:King;Augusta;;;"),
			mask: []string{"names"},
			check: func(t *testing.T, body map[string]any) {
				names := rawField(t, body["names"])
				for _, want := range []string{`"givenName":"Augusta"`, `"familyName":"King"`, `"phoneticGivenName":"AY-da"`, `"source":{"id":"c1001","type":"CONTACT"}`} {
					if !strings.Contains(names, want) {
						t.Errorf("names lost %s: %s", want, names)
					}
				}
				if strings.Contains(names, "displayName") {
					t.Errorf("names sent Google's derived display name back: %s", names)
				}
			},
		},
		{
			name: "email added",
			card: editCard(t, card, "", "item9.EMAIL:augusta@example.test", "", "item9.X-ABLABEL:Home"),
			mask: []string{"emailAddresses"},
			check: func(t *testing.T, body map[string]any) {
				stored := storedField(t, ada, "emailAddresses")
				sent := body["emailAddresses"].([]any)
				if len(sent) != 3 || rawField(t, sent[0]) != rawField(t, stored[0]) || rawField(t, sent[2]) != rawField(t, stored[1]) {
					t.Fatalf("the stored emails did not go back as stored: %s", rawField(t, sent))
				}
				if added := rawField(t, sent[1]); added != `{"type":"home","value":"augusta@example.test"}` {
					t.Fatalf("the new email is %s", added)
				}
			},
		},
		{
			name: "phone changed",
			card: editCard(t, card, "+44 20 7946 0000", "+44 20 7946 0999"),
			mask: []string{"phoneNumbers"},
			check: func(t *testing.T, body map[string]any) {
				if sent := rawField(t, body["phoneNumbers"]); sent != `[{"type":"mobile","value":"+44 20 7946 0999"}]` {
					t.Fatalf("the changed phone is %s", sent)
				}
			},
		},
		{
			name: "card without its groups",
			card: editCard(t, card, "X-GOOGLE-GROUP:contactGroups/5a1b\r\n", "", "+44 20 7946 0000", "+44 20 7946 0999"),
			mask: []string{"phoneNumbers"},
			check: func(t *testing.T, body map[string]any) {
				if _, ok := body["memberships"]; ok {
					t.Fatalf("a card naming fewer groups changed memberships: %s", rawField(t, body["memberships"]))
				}
			},
		},
		{
			name: "note and organization",
			card: editCard(t, card, "", "ORG:Analytical Engines;Research", "", "TITLE:Countess", "", "NOTE:First programmer"),
			mask: []string{"biographies", "organizations"},
			check: func(t *testing.T, body map[string]any) {
				if orgs := rawField(t, body["organizations"]); orgs != `[{"department":"Research","name":"Analytical Engines","title":"Countess"}]` {
					t.Errorf("organizations = %s", orgs)
				}
				if bio := rawField(t, body["biographies"]); bio != `[{"contentType":"TEXT_PLAIN","value":"First programmer"}]` {
					t.Errorf("biographies = %s", bio)
				}
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			update, err := PlanGoogleContactUpdate(ada, tt.card)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(update.Mask, tt.mask) {
				t.Fatalf("mask = %v, want %v", update.Mask, tt.mask)
			}
			if update.Body["etag"] != ada.ETag {
				t.Fatalf("the update is not conditional on Google's etag: %+v", update.Body)
			}
			if sources := rawField(t, update.Body["metadata"]); !strings.Contains(sources, "#AdaSource1") {
				t.Fatalf("the update does not carry the contact source: %s", sources)
			}
			for key := range update.Body {
				if key != "etag" && key != "metadata" && !slices.Contains(tt.mask, key) {
					t.Fatalf("the update sends %s, which it does not replace", key)
				}
			}
			tt.check(t, update.Body)
		})
	}
	if _, err := PlanGoogleContactUpdate(GoogleContact{ResourceName: "people/c1"}, card); err == nil {
		t.Fatal("a copy without Google's version planned an update")
	}
}

func TestPlanGoogleContactCreate(t *testing.T) {
	card := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f\r\nFN:Grace Hopper\r\nN:Hopper;Grace;;;\r\n" +
		"item1.EMAIL:grace@example.test\r\nitem1.X-ABLABEL:Work\r\nTEL;TYPE=cell:555 0100\r\nitem2.TEL:555 0200\r\nitem2.X-ABLABEL:Gym\r\n" +
		"BDAY:--1209\r\nX-GOOGLE-GROUP:contactGroups/other-account\r\nEND:VCARD\r\n"
	body, err := PlanGoogleContactCreate(card)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"clientData":     `[{"key":"outpost-uid","value":"9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f"}]`,
		"names":          `[{"familyName":"Hopper","givenName":"Grace"}]`,
		"emailAddresses": `[{"type":"work","value":"grace@example.test"}]`,
		"phoneNumbers":   `[{"type":"mobile","value":"555 0100"},{"type":"Gym","value":"555 0200"}]`,
		"birthdays":      `[{"date":{"day":9,"month":12}}]`,
	}
	for field, value := range want {
		if got := rawField(t, body[field]); got != value {
			t.Errorf("%s = %s, want %s", field, got, value)
		}
	}
	if _, ok := body["memberships"]; ok || len(body) != len(want) {
		t.Fatalf("the create sends more than it should: %+v", body)
	}
	// Bare uppercase UUIDs (iOS 27.2.1) and opaque non-UUID UIDs keep their
	// exact spelling in clientData.
	for _, tc := range []struct {
		rawUID  string
		wantUID string
	}{
		{rawUID: "A1B2C3D4-E5F6-4789-ABCD-0123456789AB", wantUID: "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"},
		{rawUID: "URN:UUID:A1B2C3D4-E5F6-4789-ABCD-0123456789AB", wantUID: "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"},
		{rawUID: "cnt_9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f", wantUID: "9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f"},
		{rawUID: "imp-person-1", wantUID: "imp-person-1"},
	} {
		c := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + tc.rawUID + "\r\nFN:Test\r\nEND:VCARD\r\n"
		b, err := PlanGoogleContactCreate(c)
		if err != nil {
			t.Fatalf("PlanGoogleContactCreate(%q): %v", tc.rawUID, err)
		}
		if got := rawField(t, b["clientData"]); got != `[{"key":"outpost-uid","value":"`+tc.wantUID+`"}]` {
			t.Errorf("PlanGoogleContactCreate(%q) clientData = %s, want %q", tc.rawUID, got, tc.wantUID)
		}
	}
	if _, err := PlanGoogleContactCreate("BEGIN:VCARD\r\nVERSION:4.0\r\nFN:No UID\r\nEND:VCARD\r\n"); err == nil {
		t.Fatal("a card without a UID planned a create")
	}
}

// TestGoogleContactKeepsRawAndUID checks that a stored person keeps every
// field Google sent, that a contact Outpost created keeps its UID (stripping
// legacy urn:uuid: from UUIDs so iOS matches bare UID: lines), and that bare
// uppercase and opaque non-UUID UIDs are preserved verbatim.
func TestGoogleContactKeepsRawAndUID(t *testing.T) {
	created := recordedPerson(t, "person-created.json")
	if created.UID() != "9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f" {
		t.Fatalf("the created contact's UID is %q, want bare UUID", created.UID())
	}
	graceCard := GoogleContactCard(GooglePeopleAPI, created).Data
	assertCard(t, "Grace", graceCard, "UID:9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f")
	if strings.Contains(strings.ToLower(graceCard), "uid:urn:uuid:") {
		t.Fatalf("GoogleContactCard emitted urn:uuid: prefix:\n%s", graceCard)
	}
	for _, tc := range []struct {
		name     string
		stored   string
		wantUID  string
		wantLine string
	}{
		{name: "bare uppercase UUID", stored: "A1B2C3D4-E5F6-4789-ABCD-0123456789AB", wantUID: "A1B2C3D4-E5F6-4789-ABCD-0123456789AB", wantLine: "UID:A1B2C3D4-E5F6-4789-ABCD-0123456789AB"},
		{name: "legacy urn:uuid uppercase", stored: "URN:UUID:A1B2C3D4-E5F6-4789-ABCD-0123456789AB", wantUID: "A1B2C3D4-E5F6-4789-ABCD-0123456789AB", wantLine: "UID:A1B2C3D4-E5F6-4789-ABCD-0123456789AB"},
		{name: "legacy cnt_ UUID", stored: "cnt_9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f", wantUID: "9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f", wantLine: "UID:9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f"},
		{name: "opaque non-UUID", stored: "imp-person-1", wantUID: "imp-person-1", wantLine: "UID:imp-person-1"},
	} {
		p := GoogleContact{
			ResourceName: "people/c9999",
			Names:        []GoogleName{{DisplayName: "Cara"}},
			ClientData:   []GoogleClientData{{Key: GoogleUIDKey, Value: tc.stored}},
		}
		if got := p.UID(); got != tc.wantUID {
			t.Errorf("%s: UID() = %q, want %q", tc.name, got, tc.wantUID)
		}
		assertCard(t, tc.name, GoogleContactCard(GooglePeopleAPI, p).Data, tc.wantLine)
	}
	ada := recordedPerson(t, "person-ada.json")
	data, err := ada.Data()
	if err != nil {
		t.Fatal(err)
	}
	var stored GoogleContact
	if err := json.Unmarshal(data, &stored); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"photos", "phoneticGivenName", "domainMembership", "other-app", "#AdaSource1"} {
		if !strings.Contains(string(stored.Raw), want) {
			t.Errorf("the stored person lost %s", want)
		}
	}
	if stored.ETag != ada.ETag || GoogleContactCard(GooglePeopleAPI, stored).ETag != GoogleContactCard(GooglePeopleAPI, ada).ETag {
		t.Fatal("the stored person does not round-trip")
	}
}

// TestGooglePeopleWritesRecordedResponses sends People API writes against
// recorded answers: success, a stale version, a rate limit, a refused value,
// a missing scope and a contact Google no longer has.
func TestGooglePeopleWritesRecordedResponses(t *testing.T) {
	type answer struct {
		status int
		file   string
	}
	var next answer
	var bodies []map[string]any
	client, seen := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		data, _ := io.ReadAll(req.Body)
		var body map[string]any
		_ = json.Unmarshal(data, &body)
		bodies = append(bodies, body)
		recorded(t, w, next.status, next.file)
	})
	ada := recordedPerson(t, "person-ada.json")
	card := GoogleContactCard(client.PeopleBase(), ada).Data
	update, err := PlanGoogleContactUpdate(ada, editCard(t, card, "FN:Ada Lovelace", "FN:Augusta King", "N:Lovelace;Ada;;;", "N:King;Augusta;;;"))
	if err != nil {
		t.Fatal(err)
	}

	next = answer{200, "person-ada.json"}
	person, err := client.UpdateContact(t.Context(), "people/c1001", update)
	if err != nil || person.ResourceName != "people/c1001" || len(person.Raw) == 0 {
		t.Fatalf("UpdateContact = %+v, %v", person, err)
	}
	sent := (*seen)[len(*seen)-1]
	if sent.Method != http.MethodPatch || sent.URL.EscapedPath() != "/people/v1/people/c1001:updateContact" ||
		sent.URL.Query().Get("updatePersonFields") != "names" || !strings.Contains(sent.URL.Query().Get("personFields"), "clientData") {
		t.Fatalf("unexpected update request: %s %s", sent.Method, sent.URL)
	}
	if bodies[len(bodies)-1]["etag"] != ada.ETag {
		t.Fatalf("the update body does not carry the etag: %+v", bodies[len(bodies)-1])
	}

	var rejected RejectedError
	var temporary TemporaryError
	for _, tt := range []struct {
		answer answer
		check  func(error) bool
	}{
		{answer{400, "error-failed-precondition.json"}, func(err error) bool { return errors.Is(err, ErrPrecondition) }},
		{answer{429, "error-rate-limit.json"}, func(err error) bool { return errors.As(err, &temporary) && temporary.Status == 429 }},
		{answer{503, "error-not-found.json"}, func(err error) bool { return errors.As(err, &temporary) }},
		{answer{400, "error-invalid-argument.json"}, func(err error) bool {
			return errors.As(err, &rejected) && strings.Contains(rejected.Message, "not a valid email address")
		}},
		{answer{403, "error-insufficient-scope.json"}, func(err error) bool {
			return errors.As(err, &rejected) && strings.Contains(rejected.Message, "Reauthorize")
		}},
		{answer{404, "error-not-found.json"}, func(err error) bool { return errors.Is(err, ErrPrecondition) }},
		{answer{401, "error-not-found.json"}, func(err error) bool { return errors.Is(err, ErrUnauthorized) }},
	} {
		next = tt.answer
		if _, err := client.UpdateContact(t.Context(), "people/c1001", update); !tt.check(err) {
			t.Errorf("an update answered %d (%s) returned %v", tt.answer.status, tt.answer.file, err)
		}
	}

	next = answer{200, "person-created.json"}
	create, err := PlanGoogleContactCreate("BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f\r\nFN:Grace Hopper\r\nN:Hopper;Grace;;;\r\nEND:VCARD\r\n")
	if err != nil {
		t.Fatal(err)
	}
	if created, err := client.CreateContact(t.Context(), create); err != nil || created.ResourceName != "people/c2002" ||
		(*seen)[len(*seen)-1].URL.EscapedPath() != "/people/v1/people:createContact" {
		t.Fatalf("CreateContact = %+v, %v", created, err)
	}

	next = answer{404, "error-not-found.json"}
	if person, err := client.Person(t.Context(), "people/c1001"); person != nil || err != nil {
		t.Fatalf("a missing contact read as %+v, %v", person, err)
	}
	if err := client.DeleteContact(t.Context(), "people/c1001"); err != nil {
		t.Fatalf("deleting a missing contact = %v", err)
	}
	if req := (*seen)[len(*seen)-1]; req.Method != http.MethodDelete || req.URL.EscapedPath() != "/people/v1/people/c1001:deleteContact" {
		t.Fatalf("unexpected delete request: %s %s", req.Method, req.URL)
	}
	if _, err := client.Person(t.Context(), "people/../me"); err == nil {
		t.Fatal("a malformed resource name was requested")
	}
}

// Google takes one name per person, so a stored name the card can't show is
// not sent beside the edited one.
func TestBuildGoogleFieldSendsOneName(t *testing.T) {
	t.Parallel()
	i := slices.IndexFunc(personFields, func(f personField) bool { return f.name == "names" })
	field := personFields[i]
	stored := []json.RawMessage{
		json.RawMessage(`{"givenName":"Ada","familyName":"Lovelace"}`),
		json.RawMessage(`{"metadata":{"source":{"type":"PROFILE","id":"1"}}}`),
	}
	if key := storedEntryKey(field, stored[1]); key != "" {
		t.Fatalf("the second stored name shows on a card (key %q); the test needs one that doesn't", key)
	}
	entries := fieldEntries(field, parseCard("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Augusta King\r\nN:King;Augusta;;;\r\nEND:VCARD\r\n"))
	out, err := buildGoogleField(field, entries, stored)
	if err != nil || len(out) != 1 {
		t.Fatalf("names = %v, %v; want exactly one name", out, err)
	}
}

// TestFindContactNormalization checks that FindContact compares normalized UIDs
// on both sides so bare UUIDs, legacy urn:uuid: clientData values, uppercase
// UUID variants, cnt_ legacy UIDs, and opaque non-UUID UIDs all match without
// creating duplicates on Google.
func TestFindContactNormalization(t *testing.T) {
	t.Parallel()
	const (
		legacyUUID = "9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f"
		bareUpper  = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
		opaqueUID  = "imp-person-1"
	)
	contactsByResource := map[string]map[string]any{
		"people/c2002": {
			"resourceName": "people/c2002", "etag": "%grace",
			"names":      []map[string]any{{"displayName": "Grace Hopper"}},
			"clientData": []map[string]any{{"key": GoogleUIDKey, "value": "urn:uuid:" + legacyUUID}},
		},
		"people/c2003": {
			"resourceName": "people/c2003", "etag": "%alice",
			"names":      []map[string]any{{"displayName": "Alice Example"}},
			"clientData": []map[string]any{{"key": GoogleUIDKey, "value": bareUpper}},
		},
		"people/c2004": {
			"resourceName": "people/c2004", "etag": "%cara",
			"names":      []map[string]any{{"displayName": "Cara Import"}},
			"clientData": []map[string]any{{"key": GoogleUIDKey, "value": opaqueUID}},
		},
		"people/c2005": {
			"resourceName": "people/c2005", "etag": "%deleted",
			"metadata":   map[string]any{"deleted": true},
			"clientData": []map[string]any{{"key": GoogleUIDKey, "value": "00000000-0000-4000-8000-000000000099"}},
		},
	}
	client, _ := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=UTF-8")
		switch req.URL.EscapedPath() {
		case "/people/v1/people/me/connections":
			list := []map[string]any{
				contactsByResource["people/c2002"],
				contactsByResource["people/c2003"],
				contactsByResource["people/c2004"],
				contactsByResource["people/c2005"],
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"connections": list})
		default:
			res := strings.TrimPrefix(req.URL.EscapedPath(), "/people/v1/")
			if p, ok := contactsByResource[res]; ok {
				_ = json.NewEncoder(w).Encode(p)
				return
			}
			recorded(t, w, http.StatusNotFound, "error-not-found.json")
		}
	})

	cases := []struct {
		name         string
		queryUID     string
		wantResource string
	}{
		{name: "bare lowercase matches legacy urn:uuid", queryUID: legacyUUID, wantResource: "people/c2002"},
		{name: "legacy urn:uuid matches legacy urn:uuid", queryUID: "urn:uuid:" + legacyUUID, wantResource: "people/c2002"},
		{name: "uppercase bare matches legacy urn:uuid", queryUID: strings.ToUpper(legacyUUID), wantResource: "people/c2002"},
		{name: "uppercase URN matches legacy urn:uuid", queryUID: "URN:UUID:" + strings.ToUpper(legacyUUID), wantResource: "people/c2002"},
		{name: "legacy cnt_ matches legacy urn:uuid", queryUID: "cnt_" + legacyUUID, wantResource: "people/c2002"},
		{name: "lowercase bare matches uppercase bare", queryUID: strings.ToLower(bareUpper), wantResource: "people/c2003"},
		{name: "urn:uuid lowercase matches uppercase bare", queryUID: "urn:uuid:" + strings.ToLower(bareUpper), wantResource: "people/c2003"},
		{name: "exact uppercase bare matches uppercase bare", queryUID: bareUpper, wantResource: "people/c2003"},
		{name: "opaque non-UUID matches verbatim", queryUID: opaqueUID, wantResource: "people/c2004"},
		{name: "deleted contact is skipped", queryUID: "00000000-0000-4000-8000-000000000099", wantResource: ""},
		{name: "unknown UID returns nil", queryUID: "00000000-0000-4000-8000-000000000000", wantResource: ""},
		{name: "whitespace UID returns nil", queryUID: "   ", wantResource: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := client.FindContact(t.Context(), tc.queryUID)
			if err != nil {
				t.Fatalf("FindContact(%q) error = %v", tc.queryUID, err)
			}
			if tc.wantResource == "" {
				if got != nil {
					t.Fatalf("FindContact(%q) = %+v, want nil", tc.queryUID, got)
				}
				return
			}
			if got == nil || got.ResourceName != tc.wantResource {
				t.Fatalf("FindContact(%q) = %+v, want %s", tc.queryUID, got, tc.wantResource)
			}
		})
	}
}
