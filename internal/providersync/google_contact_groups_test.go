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

	// A new group carries the Contact Group's UID, so it keeps it.
	uid := "urn:uuid:4b0c6a1e-2d3f-4e5a-9b8c-7d6e5f4a3b2c"
	next = answer{200, "contact-group-created.json"}
	created, err := client.CreateContactGroup(t.Context(), "Locals", uid)
	if err != nil || created.ResourceName != "contactGroups/2f9e0c1a8b7d6e5f" || created.UID() != uid {
		t.Fatalf("CreateContactGroup = %+v, %v", created, err)
	}
	if req := last(); req.Method != http.MethodPost || req.URL.EscapedPath() != "/people/v1/contactGroups" {
		t.Fatalf("unexpected create: %s %s", req.Method, req.URL)
	}
	if sent := rawField(t, bodies[len(bodies)-1]["contactGroup"]); sent != `{"clientData":[{"key":"outpost-uid","value":"`+uid+`"}],"name":"Locals"}` {
		t.Fatalf("the create sent %s", sent)
	}
	var rejected RejectedError
	next = answer{409, "error-group-exists.json"}
	if _, err := client.CreateContactGroup(t.Context(), "Book club", uid); !errors.As(err, &rejected) || !strings.Contains(rejected.Message, "already has a group") {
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

	// A lost create is found again by the UID it carries.
	next = answer{200, "contact-groups-created.json"}
	found, err := client.FindContactGroup(t.Context(), uid)
	if err != nil || found == nil || found.ResourceName != "contactGroups/2f9e0c1a8b7d6e5f" {
		t.Fatalf("FindContactGroup = %+v, %v", found, err)
	}
	if !strings.Contains(last().URL.Query().Get("groupFields"), "clientData") {
		t.Fatalf("the group listing did not ask for clientData: %s", last().URL)
	}
	if found, err := client.FindContactGroup(t.Context(), "urn:uuid:00000000-0000-4000-8000-000000000000"); found != nil || err != nil {
		t.Fatalf("an unknown UID found %+v, %v", found, err)
	}

	// The listing keeps each group's UID too.
	groups, err := client.ContactGroups(t.Context())
	if err != nil || len(groups) != 3 || groups[1].UID() != uid {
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
// back under the UID it had in Outpost, and that a single group's card
// matches the one a full listing builds.
func TestGoogleGroupCard(t *testing.T) {
	uid := "urn:uuid:4b0c6a1e-2d3f-4e5a-9b8c-7d6e5f4a3b2c"
	group := GoogleContactGroup{ResourceName: "contactGroups/2f9e0c1a8b7d6e5f", Name: "Locals", GroupType: "USER_CONTACT_GROUP",
		ClientData: []GoogleClientData{{Key: googleUIDKey, Value: uid}}}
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
	assertCard(t, "Locals", cards[1].Data, "UID:"+uid, "FN:Locals", "X-ADDRESSBOOKSERVER-MEMBER:"+ada.UID(),
		"X-GOOGLE-RESOURCE:contactGroups/2f9e0c1a8b7d6e5f")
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
