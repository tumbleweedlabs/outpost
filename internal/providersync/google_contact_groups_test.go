package providersync

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
)

// TestGoogleContactGroupWritesRecordedResponses sends contact group reads
// and writes against recorded People API answers: a group with its members,
// a create carrying the Contact Group's UID, a rename against Google's
// version, a stale version, a name already taken, membership changes, a
// delete that keeps the member contacts, and a batch read of people.
func TestGoogleContactGroupWritesRecordedResponses(t *testing.T) {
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
		if next.file == "" {
			w.WriteHeader(next.status)
			return
		}
		recorded(t, w, next.status, next.file)
	})
	last := func() *http.Request { return (*seen)[len(*seen)-1] }

	next = answer{200, "contact-group-get.json"}
	group, err := client.ContactGroup(t.Context(), "contactGroups/5a1b")
	if err != nil || group == nil || group.ETag != "YJ0ZjRsGc9Q=" || !slices.Equal(group.MemberResourceNames, []string{"people/c1001"}) {
		t.Fatalf("ContactGroup = %+v, %v", group, err)
	}
	if req := last(); req.URL.EscapedPath() != "/people/v1/contactGroups/5a1b" || req.URL.Query().Get("maxMembers") == "" ||
		!strings.Contains(req.URL.Query().Get("groupFields"), "clientData") {
		t.Fatalf("unexpected group read: %s", req.URL)
	}
	if group.UID() != GoogleUID("contactGroups/5a1b") {
		t.Fatalf("a group Outpost did not make has UID %q", group.UID())
	}
	next = answer{404, "error-not-found.json"}
	if gone, err := client.ContactGroup(t.Context(), "contactGroups/5a1b"); gone != nil || err != nil {
		t.Fatalf("a missing group read as %+v, %v", gone, err)
	}
	if _, err := client.ContactGroup(t.Context(), "contactGroups/../people/me"); err == nil {
		t.Fatal("a malformed group name was requested")
	}

	// A new group carries the Contact Group's UID (normalized to bare UUID for
	// UUID URNs), so it keeps it across Google syncs and legacy urn:uuid: data.
	bareUID := "4b0c6a1e-2d3f-4e5a-9b8c-7d6e5f4a3b2c"
	legacyUID := "urn:uuid:" + bareUID
	next = answer{200, "contact-group-created.json"}
	created, err := client.CreateContactGroup(t.Context(), "Locals", legacyUID)
	if err != nil || created.ResourceName != "contactGroups/2f9e0c1a8b7d6e5f" || created.UID() != bareUID {
		t.Fatalf("CreateContactGroup = %+v, %v", created, err)
	}
	if req := last(); req.Method != http.MethodPost || req.URL.EscapedPath() != "/people/v1/contactGroups" {
		t.Fatalf("unexpected create: %s %s", req.Method, req.URL)
	}
	if sent := rawField(t, bodies[len(bodies)-1]["contactGroup"]); sent != `{"clientData":[{"key":"outpost-uid","value":"`+bareUID+`"}],"name":"Locals"}` {
		t.Fatalf("the create sent %s", sent)
	}
	var rejected RejectedError
	next = answer{409, "error-group-exists.json"}
	if _, err := client.CreateContactGroup(t.Context(), "Book club", bareUID); !errors.As(err, &rejected) || !strings.Contains(rejected.Message, "already has a group") {
		t.Fatalf("a taken name returned %v", err)
	}

	// A rename names only the name and carries Google's version.
	next = answer{200, "contact-group-updated.json"}
	renamed, err := client.RenameContactGroup(t.Context(), *group, "Reading circle")
	if err != nil || renamed.Name != "Reading circle" || renamed.ETag == group.ETag {
		t.Fatalf("RenameContactGroup = %+v, %v", renamed, err)
	}
	if req := last(); req.Method != http.MethodPut || req.URL.EscapedPath() != "/people/v1/contactGroups/5a1b" {
		t.Fatalf("unexpected rename: %s %s", req.Method, req.URL)
	}
	body := bodies[len(bodies)-1]
	if sent := rawField(t, body["contactGroup"]); sent != `{"etag":"YJ0ZjRsGc9Q=","name":"Reading circle"}` || body["updateGroupFields"] != "name" {
		t.Fatalf("the rename sent %s", rawField(t, body))
	}
	next = answer{400, "error-group-etag.json"}
	if _, err := client.RenameContactGroup(t.Context(), *group, "Reading circle"); !errors.Is(err, ErrPrecondition) {
		t.Fatalf("a stale rename returned %v", err)
	}
	next = answer{409, "error-group-exists.json"}
	if _, err := client.RenameContactGroup(t.Context(), *group, "Starred"); !errors.As(err, &rejected) {
		t.Fatalf("a rename to a taken name returned %v", err)
	}
	next = answer{409, "error-rate-limit.json"}
	var temporary TemporaryError
	if _, err := client.RenameContactGroup(t.Context(), *group, "Reading circle"); !errors.As(err, &temporary) {
		t.Fatalf("Google's answer to two changes at once returned %v", err)
	}

	// Membership changes name people by resource; a contact Google no longer
	// has is not an error.
	next = answer{200, "contact-group-members-modified.json"}
	if kept, err := client.ModifyContactGroupMembers(t.Context(), "contactGroups/5a1b", []string{"people/c1002", "people/c4040"}, []string{"people/c1001"}); err != nil || kept != nil {
		t.Fatalf("ModifyContactGroupMembers = %v, %v", kept, err)
	}
	if req := last(); req.Method != http.MethodPost || req.URL.EscapedPath() != "/people/v1/contactGroups/5a1b/members:modify" {
		t.Fatalf("unexpected membership change: %s %s", req.Method, req.URL)
	}
	if sent := rawField(t, bodies[len(bodies)-1]); sent != `{"resourceNamesToAdd":["people/c1002","people/c4040"],"resourceNamesToRemove":["people/c1001"]}` {
		t.Fatalf("the membership change sent %s", sent)
	}
	// Google may refuse to take a contact out of its last group.
	next = answer{200, "contact-group-members-kept.json"}
	if kept, err := client.ModifyContactGroupMembers(t.Context(), "contactGroups/5a1b", nil, []string{"people/c1001"}); err != nil ||
		!slices.Equal(kept, []string{"people/c1001"}) {
		t.Fatalf("a refused removal returned %v, %v", kept, err)
	}
	requests := len(*seen)
	if _, err := client.ModifyContactGroupMembers(t.Context(), "contactGroups/5a1b", nil, nil); err != nil || len(*seen) != requests {
		t.Fatalf("an empty membership change was sent: %v", err)
	}
	if _, err := client.ModifyContactGroupMembers(t.Context(), "contactGroups/5a1b", []string{"people/../me"}, nil); err == nil {
		t.Fatal("a malformed member name was sent")
	}
	// Google takes at most 1,000 additions and removals in one request.
	many := make([]string, 1001)
	for i := range many {
		many[i] = fmt.Sprintf("people/c%d", 2000+i)
	}
	next = answer{200, "contact-group-members-modified.json"}
	if _, err := client.ModifyContactGroupMembers(t.Context(), "contactGroups/5a1b", many, []string{"people/c1001"}); err != nil || len(*seen) != requests+2 {
		t.Fatalf("a large membership change sent %d requests: %v", len(*seen)-requests, err)
	}
	first, second := bodies[len(bodies)-2], bodies[len(bodies)-1]
	if added, _ := first["resourceNamesToAdd"].([]any); len(added) != 1000 || first["resourceNamesToRemove"] != nil {
		t.Fatalf("the first request should add 1,000 members: %d", len(added))
	}
	if sent := rawField(t, second); sent != `{"resourceNamesToAdd":["people/c3000"],"resourceNamesToRemove":["people/c1001"]}` {
		t.Fatalf("the second request sent %s", sent)
	}

	// Deleting a group keeps its member contacts; one already gone is done.
	next = answer{200, ""}
	if err := client.DeleteContactGroup(t.Context(), "contactGroups/5a1b"); err != nil {
		t.Fatalf("DeleteContactGroup = %v", err)
	}
	if req := last(); req.Method != http.MethodDelete || req.URL.EscapedPath() != "/people/v1/contactGroups/5a1b" ||
		req.URL.Query().Get("deleteContacts") != "false" {
		t.Fatalf("unexpected delete: %s %s", req.Method, req.URL)
	}
	next = answer{404, "error-not-found.json"}
	if err := client.DeleteContactGroup(t.Context(), "contactGroups/5a1b"); err != nil {
		t.Fatalf("deleting a missing group = %v", err)
	}

	// A lost create is found again by the UID it carries, whether queried as a
	// bare UUID, legacy urn:uuid:, or uppercase variant against legacy clientData.
	next = answer{200, "contact-groups-created.json"}
	for _, queryUID := range []string{bareUID, legacyUID, strings.ToUpper(bareUID), "URN:UUID:" + strings.ToUpper(bareUID)} {
		found, err := client.FindContactGroup(t.Context(), queryUID)
		if err != nil || found == nil || found.ResourceName != "contactGroups/2f9e0c1a8b7d6e5f" {
			t.Fatalf("FindContactGroup(%q) = %+v, %v", queryUID, found, err)
		}
	}
	if !strings.Contains(last().URL.Query().Get("groupFields"), "clientData") {
		t.Fatalf("the group listing did not ask for clientData: %s", last().URL)
	}
	if found, err := client.FindContactGroup(t.Context(), "urn:uuid:00000000-0000-4000-8000-000000000000"); found != nil || err != nil {
		t.Fatalf("an unknown UID found %+v, %v", found, err)
	}

	// The listing keeps each group's UID too (stripped to bare UUID).
	groups, err := client.ContactGroups(t.Context())
	if err != nil || len(groups) != 3 || groups[1].UID() != bareUID {
		t.Fatalf("ContactGroups = %+v, %v", groups, err)
	}

	// People are read in one request; one Google no longer has is left out.
	next = answer{200, "people-batch-get.json"}
	people, err := client.People(t.Context(), []string{"people/c1001", "people/c2002", "people/c4040"})
	if err != nil || len(people) != 2 || people[0].ResourceName != "people/c1001" || people[1].ResourceName != "people/c2002" || len(people[0].Raw) == 0 {
		t.Fatalf("People = %+v, %v", people, err)
	}
	if req := last(); req.URL.EscapedPath() != "/people/v1/people:batchGet" ||
		!slices.Equal(req.URL.Query()["resourceNames"], []string{"people/c1001", "people/c2002", "people/c4040"}) ||
		req.URL.Query().Get("personFields") != googlePersonFields {
		t.Fatalf("unexpected batch read: %s", req.URL)
	}
}

// TestGoogleGroupCard checks that a group Outpost created on Google reads
// back under the bare UID it had in Outpost, emits Apple-compatible
// X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:<raw-uid> lines matching each member's
// raw UID when urn:uuid: is stripped, and that GoogleGroupCard rebuilds the
// exact same card and ETag as GoogleCards.
func TestGoogleGroupCard(t *testing.T) {
	bareUID := "4b0c6a1e-2d3f-4e5a-9b8c-7d6e5f4a3b2c"
	legacyUID := "urn:uuid:" + bareUID
	group := GoogleContactGroup{ResourceName: "contactGroups/2f9e0c1a8b7d6e5f", Name: "Locals", GroupType: "USER_CONTACT_GROUP",
		ClientData: []GoogleClientData{{Key: GoogleUIDKey, Value: legacyUID}}}
	ada := recordedPerson(t, "person-ada.json")
	var locals GoogleMembership
	if err := json.Unmarshal([]byte(`{"contactGroupMembership":{"contactGroupResourceName":"`+group.ResourceName+`"}}`), &locals); err != nil {
		t.Fatal(err)
	}
	ada.Memberships = append(ada.Memberships, locals)
	cards := GoogleCards(GooglePeopleAPI, []GoogleContact{ada}, []GoogleContactGroup{group})
	if len(cards) != 2 {
		t.Fatalf("expected Ada and Locals, got %d cards", len(cards))
	}
	adaRawUID := CardUID(cards[0].Data)
	if strings.HasPrefix(strings.ToLower(adaRawUID), "urn:uuid:") || adaRawUID != ada.UID() {
		t.Fatalf("Ada card UID = %q, want bare %q", adaRawUID, ada.UID())
	}
	assertCard(t, "Locals", cards[1].Data, "UID:"+bareUID, "FN:Locals", "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+adaRawUID,
		"X-GOOGLE-RESOURCE:contactGroups/2f9e0c1a8b7d6e5f")
	if strings.Contains(strings.ToLower(cards[1].Data), "urn:uuid:urn:uuid:") {
		t.Fatalf("group card doubled urn:uuid: prefix:\n%s", cards[1].Data)
	}
	if single := GoogleGroupCard(GooglePeopleAPI, group, []string{ada.UID()}); single != cards[1] {
		t.Fatalf("the single group card differs from the listed one:\n%s\n%s", single.Data, cards[1].Data)
	}
	if href, ok := GoogleGroupResourceName(GooglePeopleAPI, cards[1].Href); !ok || href != group.ResourceName {
		t.Fatalf("GoogleGroupResourceName(%q) = %q, %v", cards[1].Href, href, ok)
	}
	if _, ok := GoogleGroupResourceName(GooglePeopleAPI, cards[0].Href); ok {
		t.Fatal("a contact href read as a group")
	}
}

// TestGoogleGroupCardRebuildDeterminism checks that GoogleGroupCard handles
// bare lowercase/uppercase UUIDs, legacy urn:uuid: prefixes (without doubling),
// opaque non-UUIDs, duplicates, blank entries, and unsorted input order
// deterministically without mutating the caller's slice.
func TestGoogleGroupCardRebuildDeterminism(t *testing.T) {
	t.Parallel()
	group := GoogleContactGroup{
		ResourceName: "contactGroups/5a1b",
		Name:         "Book club",
		GroupType:    "USER_CONTACT_GROUP",
		ClientData:   []GoogleClientData{{Key: GoogleUIDKey, Value: "cgr_019a0000-0000-7000-8000-000000000099"}},
	}
	upperUUID := "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	lowerUUID := "9c1f3a52-5d0e-4c1b-8e7a-1f2b3c4d5e6f"
	opaqueUID := "imp-person-1"

	inputA := []string{
		opaqueUID,
		"URN:UUID:" + upperUUID,
		"urn:uuid:urn:uuid:" + lowerUUID,
		"",
		"urn:uuid:",
		lowerUUID, // duplicate of urn:uuid:<lowerUUID>
		upperUUID, // duplicate of URN:UUID:<upperUUID>
	}
	origA := slices.Clone(inputA)
	inputB := []string{
		lowerUUID,
		upperUUID,
		"urn:uuid:" + opaqueUID,
	}

	objA := GoogleGroupCard(GooglePeopleAPI, group, inputA)
	objB := GoogleGroupCard(GooglePeopleAPI, group, inputB)
	if !slices.Equal(inputA, origA) {
		t.Fatalf("GoogleGroupCard mutated caller slice: %v vs %v", inputA, origA)
	}
	if objA != objB {
		t.Fatalf("GoogleGroupCard is not deterministic across equivalent inputs:\nA:\n%s\nB:\n%s", objA.Data, objB.Data)
	}
	assertCard(t, "rebuilt group", objA.Data,
		"VERSION:3.0",
		"UID:cgr_019a0000-0000-7000-8000-000000000099",
		"FN:Book club",
		"X-ADDRESSBOOKSERVER-KIND:group",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+upperUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+lowerUUID,
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+opaqueUID,
		"X-GOOGLE-RESOURCE:contactGroups/5a1b",
	)
	if got := strings.Count(unfoldCard(objA.Data), "\r\nX-ADDRESSBOOKSERVER-MEMBER:"); got != 3 {
		t.Fatalf("expected 3 deduplicated members, got %d:\n%s", got, objA.Data)
	}
	if strings.Contains(strings.ToLower(objA.Data), "urn:uuid:urn:uuid:") {
		t.Fatalf("rebuilt group doubled urn:uuid: prefix:\n%s", objA.Data)
	}

	// Verify GoogleCards preserves exact raw person UID casing on both cards so
	// stripping urn:uuid: from X-ADDRESSBOOKSERVER-MEMBER matches the person UID.
	var membership GoogleMembership
	if err := json.Unmarshal([]byte(`{"contactGroupMembership":{"contactGroupResourceName":"contactGroups/5a1b"}}`), &membership); err != nil {
		t.Fatal(err)
	}
	iosPerson := GoogleContact{
		ResourceName: "people/c1",
		Names:        []GoogleName{{DisplayName: "Alice Example"}},
		ClientData:   []GoogleClientData{{Key: GoogleUIDKey, Value: upperUUID}},
		Memberships:  []GoogleMembership{membership},
	}
	legacyPerson := GoogleContact{
		ResourceName: "people/c2",
		Names:        []GoogleName{{DisplayName: "Bob Legacy"}},
		ClientData:   []GoogleClientData{{Key: GoogleUIDKey, Value: "urn:uuid:" + lowerUUID}},
		Memberships:  []GoogleMembership{membership},
	}
	opaquePerson := GoogleContact{
		ResourceName: "people/c3",
		Names:        []GoogleName{{DisplayName: "Cara Import"}},
		ClientData:   []GoogleClientData{{Key: GoogleUIDKey, Value: opaqueUID}},
		Memberships:  []GoogleMembership{membership},
	}
	all := GoogleCards(GooglePeopleAPI, []GoogleContact{iosPerson, legacyPerson, opaquePerson}, []GoogleContactGroup{group})
	if len(all) != 4 {
		t.Fatalf("expected 3 contacts + 1 group, got %d", len(all))
	}
	rebuilt := GoogleGroupCard(GooglePeopleAPI, group, []string{
		CardUID(all[0].Data), CardUID(all[1].Data), CardUID(all[2].Data),
	})
	if rebuilt != all[3] {
		t.Fatalf("GoogleGroupCard rebuild differs from GoogleCards:\nrebuilt:\n%s\ncards:\n%s", rebuilt.Data, all[3].Data)
	}
}

// TestFindContactGroupNormalization verifies FindContactGroup matches bare
// UUIDs, legacy urn:uuid: values, uppercase/lowercase UUID variants, cgr_ IDs,
// and opaque non-UUIDs across both sides.
func TestFindContactGroupNormalization(t *testing.T) {
	t.Parallel()
	const (
		legacyUUID = "4b0c6a1e-2d3f-4e5a-9b8c-7d6e5f4a3b2c"
		upperUUID  = "E2E67414-60F7-43D7-B182-109A82E35A4A"
		outpostID  = "cgr_019a0000-0000-7000-8000-000000000099"
		opaqueUID  = "import-navy"
	)
	client, _ := googleTestClient(t, func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=UTF-8")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"contactGroups": []map[string]any{
				{
					"resourceName": "contactGroups/g-legacy", "groupType": "USER_CONTACT_GROUP", "name": "Legacy",
					"clientData": []map[string]any{{"key": GoogleUIDKey, "value": "urn:uuid:" + legacyUUID}},
				},
				{
					"resourceName": "contactGroups/g-upper", "groupType": "USER_CONTACT_GROUP", "name": "Upper",
					"clientData": []map[string]any{{"key": GoogleUIDKey, "value": upperUUID}},
				},
				{
					"resourceName": "contactGroups/g-cgr", "groupType": "USER_CONTACT_GROUP", "name": "Outpost",
					"clientData": []map[string]any{{"key": GoogleUIDKey, "value": outpostID}},
				},
				{
					"resourceName": "contactGroups/g-opaque", "groupType": "USER_CONTACT_GROUP", "name": "Opaque",
					"clientData": []map[string]any{{"key": GoogleUIDKey, "value": opaqueUID}},
				},
				{
					"resourceName": "contactGroups/myContacts", "groupType": "SYSTEM_CONTACT_GROUP", "name": "myContacts",
				},
			},
		})
	})

	cases := []struct {
		name         string
		queryUID     string
		wantResource string
	}{
		{name: "bare lowercase matches legacy urn:uuid", queryUID: legacyUUID, wantResource: "contactGroups/g-legacy"},
		{name: "legacy urn:uuid matches legacy urn:uuid", queryUID: "urn:uuid:" + legacyUUID, wantResource: "contactGroups/g-legacy"},
		{name: "uppercase bare matches legacy urn:uuid", queryUID: strings.ToUpper(legacyUUID), wantResource: "contactGroups/g-legacy"},
		{name: "lowercase bare matches uppercase bare", queryUID: strings.ToLower(upperUUID), wantResource: "contactGroups/g-upper"},
		{name: "urn:uuid lowercase matches uppercase bare", queryUID: "urn:uuid:" + strings.ToLower(upperUUID), wantResource: "contactGroups/g-upper"},
		{name: "cgr_ ID matches verbatim", queryUID: outpostID, wantResource: "contactGroups/g-cgr"},
		{name: "opaque non-UUID matches verbatim", queryUID: opaqueUID, wantResource: "contactGroups/g-opaque"},
		{name: "whitespace UID returns nil", queryUID: "  ", wantResource: ""},
		{name: "unknown UID returns nil", queryUID: "00000000-0000-4000-8000-000000000000", wantResource: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := client.FindContactGroup(t.Context(), tc.queryUID)
			if err != nil {
				t.Fatalf("FindContactGroup(%q) error = %v", tc.queryUID, err)
			}
			if tc.wantResource == "" {
				if got != nil {
					t.Fatalf("FindContactGroup(%q) = %+v, want nil", tc.queryUID, got)
				}
				return
			}
			if got == nil || got.ResourceName != tc.wantResource {
				t.Fatalf("FindContactGroup(%q) = %+v, want %s", tc.queryUID, got, tc.wantResource)
			}
		})
	}
}

// TestLegacyGoogleETags verifies that LegacyGoogleContactETag and
// LegacyGoogleGroupETag compute the exact pre-bare-UID ETags (distinct from
// the new bare-UID ETags) so queued edits across an upgrade do not become
// false Sync Conflicts.
func TestLegacyGoogleETags(t *testing.T) {
	t.Parallel()
	ada := recordedPerson(t, "person-ada.json")
	newContact := GoogleContactCard(GooglePeopleAPI, ada)
	legacyContactCard := strings.Replace(newContact.Data, "UID:"+ada.UID(), "UID:urn:uuid:"+ada.UID(), 1)
	wantLegacyContactETag := googleCardObject("", legacyContactCard).ETag
	if got := LegacyGoogleContactETag(ada); got != wantLegacyContactETag || got == newContact.ETag {
		t.Fatalf("LegacyGoogleContactETag = %q, want %q (distinct from new %q)", got, wantLegacyContactETag, newContact.ETag)
	}

	group := GoogleContactGroup{
		ResourceName: "contactGroups/5a1b",
		Name:         "Book club",
		GroupType:    "USER_CONTACT_GROUP",
	}
	newGroup := GoogleGroupCard(GooglePeopleAPI, group, []string{ada.UID()})
	legacyGroupCard := strings.Replace(newGroup.Data, "UID:"+group.UID(), "UID:urn:uuid:"+group.UID(), 1)
	wantLegacyGroupETag := googleCardObject("", legacyGroupCard).ETag
	if got := LegacyGoogleGroupETag(group, []string{LegacyGoogleContactUID(ada)}); got != wantLegacyGroupETag || got == newGroup.ETag {
		t.Fatalf("LegacyGoogleGroupETag = %q, want %q (distinct from new %q)", got, wantLegacyGroupETag, newGroup.ETag)
	}
}
