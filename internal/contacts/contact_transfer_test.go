package contacts_test

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestContactImportExport(t *testing.T) {
	f := newContactsFixture(t)
	const transfer = contactsPath + "/import"
	const baseCard = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nUID:urn:uuid:12345678-abcd-4444-8888-123456789abc\r\nitem1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Personal\r\nCATEGORIES:Family,Research\r\nX-OUTPOST-TEST:Keep me\r\nEND:VCARD\r\n"
	// A folded embedded photo can push FN beyond the fast list projection.
	photo := "PHOTO;ENCODING=b;TYPE=JPEG:" + strings.Repeat("YWJj", 10) + "\r\n" +
		strings.Repeat(" "+strings.Repeat("YWJj", 16)+"\r\n", 350)
	card := strings.Replace(baseCard, "FN:Ada", photo+"FN:Ada", 1)
	const group = "BEGIN:VCARD\nVERSION:4.0\nKIND:group\nFN:Surveyors\nUID:urn:uuid:12345678-abcd-4444-8888-123456789def\nMEMBER;X-KEEP=yes:urn:uuid:12345678-abcd-4444-8888-123456789abc\nX-OUTPOST-TEST:Group\nEND:VCARD\n"
	const broken = "BEGIN:VCARD\nVERSION:5.0\nEND:VCARD\n"
	headers := apiclient.SameOriginHeaders(f.TI)
	payload := map[string]string{"new_address_book_name": "Imported", "vcard": group + broken + card}
	resp, body := apiclient.DoJSON(t, f.TI, "POST", transfer+"/preview", payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	type summary struct {
		Contacts, Groups, Malformed, Collisions int
		Entries                                 []struct{ Warnings []string }
	}
	preview := apiclient.Decode[summary](t, body)
	if preview.Contacts != 1 || preview.Groups != 1 || preview.Malformed != 1 ||
		len(preview.Entries) != 3 || len(preview.Entries[1].Warnings) == 0 {
		t.Fatalf("bad preview: %s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", addressBooksPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	// The Address Book the Workspace started with is still the only one.
	if len(apiclient.Decode[struct{ Items []any }](t, body).Items) != 1 {
		t.Fatalf("preview created an Address Book: %s", body)
	}

	streamCtx, cancel := context.WithTimeout(t.Context(), contactsWaitLimit)
	defer cancel()
	req, err := http.NewRequestWithContext(streamCtx, "GET", f.TI.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.AliceCookie)
	stream, err := f.TI.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	eventuallyContacts(t, "import SSE connected", func() bool { return f.TI.SSE.WorkspaceConnections(f.Alice.WorkspaceID) == 1 })

	type accepted struct {
		JobID         string `json:"job_id"`
		AddressBookID string `json:"address_book_id"`
	}
	start := func() accepted {
		t.Helper()
		res, raw := apiclient.DoJSON(t, f.TI, "POST", transfer, payload, f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, raw, 202, "")
		job := apiclient.Decode[accepted](t, raw)
		if res.Header.Get("Location") != "/api/v1/jobs/"+job.JobID || job.AddressBookID == "" {
			t.Fatalf("bad job reply: %s (%s)", raw, res.Header.Get("Location"))
		}
		return job
	}
	finish := func(job accepted, want string) {
		t.Helper()
		eventuallyContacts(t, "Contact import job complete", func() bool {
			res, raw := apiclient.DoJSON(t, f.TI, "GET", "/api/v1/jobs/"+job.JobID, nil, f.AliceCookie, nil)
			apiclient.AssertStatus(t, res, raw, 200, "")
			result := apiclient.Decode[jobs.Job](t, raw)
			if result.Status == jobs.StatusFailed {
				t.Fatalf("job failed: %s", raw)
			}
			if result.Status != jobs.StatusSucceeded {
				return false
			}
			if !strings.Contains(string(result.Progress), want) {
				t.Fatalf("bad job progress: %s", raw)
			}
			return true
		})
	}

	headers["Idempotency-Key"] = "bf274b52-5031-47e6-b083-c4b6d3512588"
	job := start()
	if replay := start(); replay != job {
		t.Fatalf("commit replay = %+v, want %+v", replay, job)
	}
	delete(headers, "Idempotency-Key")
	finish(job, `"created":2`)
	scanner := bufio.NewScanner(stream.Body)
	reading, applying, succeeded := false, false, false
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data: ") || !strings.Contains(line, job.JobID) {
			continue
		}
		reading = reading || strings.Contains(line, `"phase":"reading"`)
		applying = applying || (reading && strings.Contains(line, `"phase":"applying"`))
		if applying && strings.Contains(line, `"status":"succeeded"`) && strings.Contains(line, `"created":2`) {
			succeeded = true
			break
		}
	}
	if !succeeded {
		t.Fatalf("missing ordered import progress or completion SSE frames (reading %t, applying %t): %v", reading, applying, scanner.Err())
	}

	cancel()
	resp, body = apiclient.DoJSON(t, f.TI, "GET", "/api/v1/jobs/"+job.JobID, nil, f.BobCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")

	bookPath := addressBooksPath + "/" + job.AddressBookID
	groupPath := func() string {
		res, raw := apiclient.DoJSON(t, f.TI, "GET", bookPath+"/groups", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, 200, "")
		items := apiclient.Decode[struct{ Items []struct{ ID string } }](t, raw).Items
		if len(items) == 0 {
			t.Fatalf("group missing: %s", raw)
		}
		return contactGroupsPath + "/" + items[0].ID
	}()
	resp, body = apiclient.DoJSON(t, f.TI, "GET", bookPath+"/contacts", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	item := apiclient.Decode[struct {
		Items []struct {
			ID          string
			DisplayName string `json:"display_name"`
		}
	}](t, body).Items[0]
	if item.DisplayName != "Ada Lovelace" {
		t.Fatalf("list lost the name following an embedded photo: %s", body)
	}
	export := func(path string, want string) {
		t.Helper()
		res, raw := apiclient.DoJSON(t, f.TI, "GET", path+"/export", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, 200, "")
		if string(raw) != want || !strings.Contains(res.Header.Get("Content-Disposition"), ".vcf") ||
			!strings.HasPrefix(res.Header.Get("Content-Type"), "text/vcard") {
			t.Fatalf("bad export %s: %q %v", path, raw, res.Header)
		}
	}
	export(contactsPath+"/"+item.ID, card)
	export(groupPath, group+card)
	assertContactSearchIDs(t, f, `"ada lovelace"`, job.AddressBookID, item.ID)
	// The group term differs from the inline CATEGORIES on this Contact.
	assertContactSearchIDs(t, f, "surveyors", job.AddressBookID, item.ID)
	renamedGroup := strings.Replace(group, "FN:Surveyors", "FN:Observatory", 1)

	payload = map[string]string{"address_book_id": job.AddressBookID, "vcard": group + strings.Replace(card, "Ada Lovelace", "Augusta Lovelace", 1)}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", transfer+"/preview", payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if got := apiclient.Decode[summary](t, body); got.Collisions != 2 {
		t.Fatalf("bad collision counts: %s", body)
	}
	for _, path := range []string{transfer + "/preview", transfer} {
		resp, body = apiclient.DoJSON(t, f.TI, "POST", path, payload, f.BobCookie, headers)
		apiclient.AssertStatus(t, resp, body, 404, "not_found")
	}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", contactsPath+"/export", map[string]any{"contact_ids": []string{item.ID}}, f.BobCookie, headers)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")
	resp, body = apiclient.DoJSON(t, f.TI, "POST", contactsPath+"/export", map[string]any{"contact_ids": []string{item.ID, item.ID}}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if string(body) != card {
		t.Fatalf("selection changed source: %q", body)
	}

	finish(start(), `"skipped":2`)
	export(contactsPath+"/"+item.ID, card)
	payload["duplicate_policy"] = "update"
	changed := strings.Replace(card, "Ada Lovelace", "Augusta Lovelace", 1)
	changed = strings.Replace(changed, "N:Lovelace;Ada", "N:Lovelace;Augusta", 1)
	payload["vcard"] = renamedGroup + changed
	finish(start(), `"updated":2`)
	export(contactsPath+"/"+item.ID, changed)
	assertContactSearchIDs(t, f, `"ada lovelace"`, job.AddressBookID)
	assertContactSearchIDs(t, f, `"augusta lovelace"`, job.AddressBookID, item.ID)
	assertContactSearchIDs(t, f, "surveyors", job.AddressBookID)
	assertContactSearchIDs(t, f, "observatory", job.AddressBookID, item.ID)

	// A changed group name reindexes unchanged members and removes old terms.
	payload["vcard"] = strings.Replace(renamedGroup, "Observatory", "Planetarium", 1)
	finish(start(), `"updated":1`)
	assertContactSearchIDs(t, f, "observatory", job.AddressBookID)
	assertContactSearchIDs(t, f, "planetarium", job.AddressBookID, item.ID)
	typeConflict := strings.Replace(group, "12345678-abcd-4444-8888-123456789def", "12345678-abcd-4444-8888-123456789abc", 1)
	payload["vcard"] = typeConflict
	finish(start(), `"type_conflicts":1`)
	export(contactsPath+"/"+item.ID, changed)
	memberLine := "MEMBER;X-KEEP=yes:urn:uuid:12345678-abcd-4444-8888-123456789abc\n"
	emptyGroup := strings.Replace(group, memberLine, "", 1)
	payload["vcard"] = emptyGroup
	finish(start(), `"updated":1`)
	export(groupPath, emptyGroup)
	assertContactSearchIDs(t, f, "planetarium", job.AddressBookID)
	groupList := bookPath + "/contacts?group_id=" + strings.TrimPrefix(groupPath, contactGroupsPath+"/")
	resp, body = apiclient.DoJSON(t, f.TI, "GET", groupList, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if len(apiclient.Decode[struct{ Items []any }](t, body).Items) != 0 {
		t.Fatalf("updated group left a stale membership: %s", body)
	}
	payload["vcard"] = group
	finish(start(), `"updated":1`)
	export(groupPath, group+changed)
	payload["vcard"] = group + changed

	payload["duplicate_policy"] = "duplicate"
	finish(start(), `"created":2`)
	resp, body = apiclient.DoJSON(t, f.TI, "GET", bookPath+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if strings.Count(string(body), "BEGIN:VCARD") != 4 || strings.Count(string(body), "MEMBER;X-KEEP=yes:") != 2 ||
		strings.Count(string(body), "MEMBER;X-KEEP=yes:urn:uuid:12345678-abcd-4444-8888-123456789abc") != 1 {
		t.Fatalf("duplicated group lost its member linkage or metadata: %s", body)
	}
	// Newly assigned UIDs from duplicate_policy="duplicate" are bare UUIDs (no urn:uuid: prefix),
	// while the duplicated group's MEMBER line carries urn:uuid:<new-uuid> and resolves in the DB.
	if strings.Count(string(body), "UID:urn:uuid:") != 2 {
		t.Fatalf("duplicated cards should emit bare UID:<uuid> while keeping the two originals lossless:\n%s", body)
	}
	resp, body = apiclient.DoJSON(t, f.TI, "GET", bookPath+"/groups", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	allGroups := apiclient.Decode[struct {
		Items []struct {
			ID          string
			MemberCount int64 `json:"member_count"`
		}
	}](t, body).Items
	if len(allGroups) != 2 || allGroups[0].MemberCount != 1 || allGroups[1].MemberCount != 1 {
		t.Fatalf("duplicated group did not resolve its duplicated member: %+v", allGroups)
	}

	// Within-file collisions are evaluated in input order, and an invalid card
	// with a missing END must not swallow the next valid card.
	withoutUID := strings.Replace(card, "UID:urn:uuid:12345678-abcd-4444-8888-123456789abc\r\n", "", 1)
	unclosed := "BEGIN:VCARD\nVERSION:4.0\nFN:Incomplete\n"
	payload = map[string]string{"new_address_book_name": "Mixed", "vcard": card + changed + unclosed + withoutUID}
	resp, body = apiclient.DoJSON(t, f.TI, "POST", transfer+"/preview", payload, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	mixed := apiclient.Decode[summary](t, body)
	if mixed.Contacts != 3 || mixed.Malformed != 1 || mixed.Collisions != 1 || len(mixed.Entries[3].Warnings) != 1 {
		t.Fatalf("missing collision, malformed boundary, or missing UID warning: %s", body)
	}
	mixedJob := start()
	finish(mixedJob, `"created":2`)
	resp, body = apiclient.DoJSON(t, f.TI, "GET", addressBooksPath+"/"+mixedJob.AddressBookID+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	// Original card keeps UID:urn:uuid:..., while the card imported without UID gets a bare UID:<uuid>.
	if strings.Count(string(body), "UID:urn:uuid:") != 1 {
		t.Fatalf("imported card without UID should receive bare UID:<uuid>:\n%s", body)
	}

	resp, body = apiclient.DoJSON(t, f.TI, "GET", contactsPath+"/"+item.ID, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	headers["If-Match"] = resp.Header.Get("ETag")
	resp, body = apiclient.DoJSON(t, f.TI, "DELETE", contactsPath+"/"+item.ID, nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 204, "")
	export(groupPath, strings.Replace(group, "MEMBER;X-KEEP=yes:urn:uuid:12345678-abcd-4444-8888-123456789abc\n", "", 1))
}

func TestContactImportRetriesWithoutLeavingPartialData(t *testing.T) {
	f := newContactsFixture(t)
	exec := func(statement string) {
		t.Helper()
		if _, err := f.TI.DB.Writer().ExecContext(t.Context(), statement); err != nil {
			t.Fatal(err)
		}
	}
	// Suppress the lease-guarded completion update after the worker stages
	// every card. The worker sees zero matched rows and must roll back.
	exec(`CREATE TRIGGER test_import_completion BEFORE UPDATE OF status ON jobs
		WHEN NEW.kind = 'contacts.import' AND NEW.status = 'succeeded'
		BEGIN SELECT RAISE(IGNORE); END`)
	const card = "BEGIN:VCARD\nVERSION:4.0\nFN:Ada\nUID:ada\nEND:VCARD\n"
	second := strings.NewReplacer("FN:Ada", "FN:Lin", "UID:ada", "UID:lin").Replace(card)
	headers := apiclient.SameOriginHeaders(f.TI)
	resp, body := apiclient.DoJSON(t, f.TI, "POST", contactsPath+"/import", map[string]string{
		"new_address_book_name": "Retry import", "vcard": card + second,
	}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, body, 202, "")
	job := apiclient.Decode[struct {
		JobID  string `json:"job_id"`
		BookID string `json:"address_book_id"`
	}](t, body)
	readJob := func() jobs.Job {
		res, raw := apiclient.DoJSON(t, f.TI, "GET", "/api/v1/jobs/"+job.JobID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, 200, "")
		return apiclient.Decode[jobs.Job](t, raw)
	}
	eventuallyContacts(t, "rolled-back import queued for retry", func() bool {
		state := readJob()
		return state.Status == jobs.StatusQueued && state.Attempts == 1 &&
			state.LastError != nil && *state.LastError == jobs.ErrLeaseLost.Error()
	})
	path := addressBooksPath + "/" + job.BookID + "/contacts"
	resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 404, "not_found")

	exec("DROP TRIGGER test_import_completion")
	f.TI.Clock.Advance(time.Minute)
	eventuallyContacts(t, "retried Contact import succeeded", func() bool {
		return readJob().Status == jobs.StatusSucceeded
	})
	resp, body = apiclient.DoJSON(t, f.TI, "GET", path, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	if len(apiclient.Decode[struct{ Items []any }](t, body).Items) != 2 {
		t.Fatalf("retried import did not commit its Contacts once: %s", body)
	}
	var payload string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), "SELECT payload_json FROM jobs WHERE id = ?", job.JobID).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	if payload != "{}" {
		t.Fatal("completed import still holds the submitted vCards")
	}
}

func TestContactImportDiscardsSourceAfterPermanentFailure(t *testing.T) {
	f := newContactsFixture(t)
	// Simulate an Address Book disappearing after an otherwise valid job
	// was accepted. The worker must discard the input when the retry ends.
	job, err := f.TI.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: f.Alice.WorkspaceID, Kind: "contacts.import",
		Payload: []byte(`{"address_book_id":"abk_00000000-0000-7000-8000-000000000000","vcard":"BEGIN:VCARD\nVERSION:4.0\nFN:Private\nEND:VCARD\n"}`),
	})
	if err != nil {
		t.Fatal(err)
	}
	eventuallyContacts(t, "unavailable Address Book fails the import", func() bool {
		res, body := apiclient.DoJSON(t, f.TI, "GET", "/api/v1/jobs/"+job.ID, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, 200, "")
		state := apiclient.Decode[jobs.Job](t, body)
		return state.Status == jobs.StatusFailed
	})
	var payload string
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), "SELECT payload_json FROM jobs WHERE id = ?", job.ID).Scan(&payload); err != nil {
		t.Fatal(err)
	}
	if payload != "{}" {
		t.Fatal("failed import still holds the submitted vCards")
	}
}

func TestContactImportUpgradePreservesGroups(t *testing.T) {
	migrations := testutil.MigrationsBefore(t, "preserve_imported_group_names")
	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(migrations))
	user, cookie := apiclient.SetupAdmin(t, older, "import-upgrade@example.test", "import-upgrade", testPassword)
	bookID := seedLegacyAddressBook(t, older, user.WorkspaceID, "existing", "Existing")
	book := addressBooksPath + "/" + bookID
	// Seed the old schema without invoking the current search-index writers.
	person := struct{ ID, Uid string }{id.MustNew(id.PrefixContact), "legacy-import-person"}
	seedLegacyContact(t, older, user.WorkspaceID, bookID, person.ID, person.Uid, "Pat",
		"BEGIN:VCARD\r\nVERSION:3.0\r\nUID:legacy-import-person\r\nFN:Pat\r\nN:;Pat;;;\r\nEND:VCARD\r\n")
	groupID := id.MustNew(id.PrefixContactGroup)
	groupCard := contacts.EditGroupCard(contacts.NewGroupCard(groupID, "Existing Group"), nil, []string{person.Uid}, nil)
	seedLegacyContactGroup(t, older, user.WorkspaceID, bookID, groupID, groupID, "Existing Group", groupCard, person.Uid)
	group := struct{ ID string }{groupID}
	path := contactGroupsPath + "/" + group.ID
	before := groupDocument{ID: groupID, Name: "Existing Group", VCard: groupCard, ETag: `"` + groupID + `-1"`}
	var priorVersion int
	if err := older.DB.Reader().QueryRowContext(t.Context(), "SELECT MAX(version_id) FROM goose_db_version WHERE is_applied").Scan(&priorVersion); err != nil {
		t.Fatal(err)
	}
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	backups, err := filepath.Glob(filepath.Join(upgraded.DB.PreMigrationBackupDir(), fmt.Sprintf("outpost-pre-migration-v%d-*.db", priorVersion)))
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected one pre-migration backup, got %v (%v)", backups, err)
	}
	resp, body := apiclient.DoJSON(t, upgraded, "GET", path, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	after := apiclient.Decode[groupDocument](t, body)
	if before != after {
		t.Fatalf("group changed across upgrade: %+v vs %+v", before, after)
	}
	resp, body = apiclient.DoJSON(t, upgraded, "GET", book+"/contacts?group_id="+group.ID, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	members := apiclient.Decode[struct{ Items []struct{ ID string } }](t, body).Items
	if len(members) != 1 || members[0].ID != person.ID {
		t.Fatalf("group membership lost across upgrade: %s", body)
	}
	assertContactSearchIDs(t, contactsFixture{TI: upgraded, AliceCookie: cookie}, `"existing group"`, bookID, person.ID)
}
