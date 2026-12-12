package calendar_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const transferEnvelope = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\nX-WR-CALNAME:Imported sample\r\n" +
	"BEGIN:VTIMEZONE\r\nTZID:Fixture/Zone\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0200\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n"

const transferOverride = "BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20260101T000000Z\r\n" +
	"RECURRENCE-ID;TZID=Fixture/Zone:20270315T090000\r\nDTSTART;TZID=Fixture/Zone:20270315T100000\r\n" +
	"SUMMARY:Moved occurrence\r\nX-OVERRIDE:keep me\r\nEND:VEVENT\r\n"

const transferMaster = "BEGIN:VEVENT\r\nUID:series@example.test\r\nDTSTAMP:20260101T000000Z\r\n" +
	"DTSTART;TZID=Fixture/Zone:20270314T090000\r\nRRULE:FREQ=DAILY;COUNT=2\r\nSUMMARY:Workshop\r\n" +
	"X-ORIGINAL;X-DETAIL=\"a:b\":folded\r\n value\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M\r\n" +
	"DESCRIPTION:Workshop reminder\r\nEND:VALARM\r\nEND:VEVENT\r\n"

const transferOther = "BEGIN:VEVENT\r\nUID:one@example.test\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20270314\r\n" +
	"SUMMARY:Other event\r\nEND:VEVENT\r\n"

const transferEnd = "END:VCALENDAR\r\n"

type importPreview struct {
	Events     int
	Components int
	Collisions []struct {
		UID  string
		ETag string
	}
	Warnings []struct {
		Entry   int
		Message string
	}
}

type importProgress struct {
	CalendarID string `json:"calendar_id"`
	Total      int
	Processed  int
	Created    int
	Updated    int
	Skipped    int
	Warnings   int
}

func TestCalendarTransferHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	post := func(path string, payload map[string]any, status int, code string) (*http.Response, []byte) {
		t.Helper()
		res, body := apiclient.DoJSON(t, f.TI, http.MethodPost, path, payload, f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, body, status, code)
		return res, body
	}
	preview := func(payload map[string]any) importPreview {
		t.Helper()
		_, body := post(calendarImportsPath+"/preview", payload, 200, "")
		return apiclient.Decode[importPreview](t, body)
	}
	enqueue := func(payload map[string]any) string {
		t.Helper()
		res, body := post(calendarImportsPath, payload, 202, "")
		job := apiclient.Decode[struct {
			ID string `json:"job_id"`
		}](t, body)
		location := res.Header.Get("Location")
		if job.ID == "" || location != "/api/v1/jobs/"+job.ID {
			t.Fatalf("invalid import job: %s %s", location, body)
		}
		return location
	}
	download := func(path string) string {
		t.Helper()
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, path+"/export", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, 200, "")
		if !strings.HasPrefix(res.Header.Get("Content-Type"), "text/calendar") ||
			!strings.Contains(res.Header.Get("Content-Disposition"), ".ics") ||
			!strings.Contains(res.Header.Get("Cache-Control"), "no-store") {
			t.Fatalf("invalid download headers: %v", res.Header)
		}
		return string(body)
	}

	// The damaged event lacks END:VEVENT. The valid event after it must survive.
	file := transferEnvelope + transferOverride + "BEGIN:VEVENT\r\nUID:broken\r\nNOT-A-PROPERTY\r\n" +
		transferOther + transferMaster + transferEnd
	create := map[string]any{"new_calendar_name": "Imported", "icalendar": file}
	before := preview(create)
	if before.Events != 2 || before.Components != 4 || len(before.Collisions) != 0 ||
		len(before.Warnings) != 1 || before.Warnings[0].Entry != 2 {
		t.Fatalf("unexpected preview: %+v", before)
	}
	_, listed := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath, nil, f.AliceCookie, nil)
	if strings.Contains(string(listed), "Imported") {
		t.Fatal("preview created its destination")
	}

	duplicateFile := transferEnvelope + transferOverride + transferMaster + transferMaster + transferOverride + transferEnd
	duplicated := preview(map[string]any{"new_calendar_name": "Duplicate inputs", "icalendar": duplicateFile})
	if duplicated.Events != 1 || len(duplicated.Warnings) != 2 ||
		duplicated.Warnings[0].Entry != 3 || duplicated.Warnings[1].Entry != 4 {
		t.Fatalf("expected repeated masters and exceptions to be reported entry by entry: %+v", duplicated)
	}

	ctx, cancel := context.WithTimeout(t.Context(), calendarWaitLimit)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.TI.URL+"/api/v1/events?pillars=calendar", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.AddCookie(f.AliceCookie)
	stream, err := f.TI.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK {
		t.Fatalf("Workspace stream status: %d", stream.StatusCode)
	}

	headers["Idempotency-Key"] = uuid.NewString()
	location := enqueue(create)
	if replay := enqueue(create); replay != location {
		t.Fatalf("idempotent retry started another import: %s", replay)
	}
	delete(headers, "Idempotency-Key")
	assertCalendarImportProgressSSE(t, bufio.NewScanner(stream.Body), strings.TrimPrefix(location, "/api/v1/jobs/"))
	progress := awaitCalendarImport(t, f, location)
	if progress.CalendarID == "" || progress.Created != 2 || progress.Warnings != 1 || progress.Processed != 2 {
		t.Fatalf("unexpected import result: %+v", progress)
	}

	_, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	rows := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body).Items
	var series httpapi.CalendarEventResource
	for _, row := range rows {
		if row.Summary == "Workshop" {
			series = row
		}
	}
	if len(rows) != 2 || series.ID == "" || !series.Recurring {
		t.Fatalf("unexpected imported events: %s", body)
	}
	seriesPath := calendarEventsPath + "/" + series.ID
	expectedSeries := transferEnvelope + transferOverride + transferMaster + transferEnd
	if got := download(seriesPath); got != expectedSeries {
		t.Fatalf("series export changed payload bytes:\n%s", got)
	}
	collection := download(calendarsPath + "/" + progress.CalendarID)
	if strings.Count(collection, "BEGIN:VCALENDAR") != 1 || strings.Count(collection, "BEGIN:VTIMEZONE") != 1 {
		t.Fatalf("expected one calendar and shared timezone:\n%s", collection)
	}
	for _, component := range []string{transferMaster, transferOther, transferOverride} {
		if !strings.Contains(collection, component) {
			t.Fatalf("Calendar export changed component:\n%s", collection)
		}
	}
	res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/calendar/occurrences?start=2027-03-14&end=2027-03-17&timezone=UTC", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	if !strings.Contains(string(body), "Moved occurrence") || !strings.Contains(string(body), "2027-03-15T08:00:00Z") {
		t.Fatalf("override or its custom timezone was lost: %s", body)
	}

	repeat := map[string]any{"calendar_id": progress.CalendarID, "icalendar": collection}
	collisions := preview(repeat).Collisions
	if len(collisions) != 2 {
		t.Fatalf("expected two destination collisions: %+v", collisions)
	}
	if got := awaitCalendarImport(t, f, enqueue(repeat)); got.Created != 0 || got.Updated != 0 || got.Skipped != 2 {
		t.Fatalf("default skip changed events: %+v", got)
	}
	repeat["icalendar"] = strings.Replace(collection, "SUMMARY:Workshop\r\n", "SUMMARY:Updated workshop\r\n", 1)
	repeat["duplicate_policy"] = "update"
	post(calendarImportsPath, repeat, 428, "precondition_required")
	expected := map[string]string{}
	for _, collision := range collisions {
		expected[collision.UID] = collision.ETag
	}
	repeat["expected_etags"] = expected
	if got := awaitCalendarImport(t, f, enqueue(repeat)); got.Created != 0 || got.Updated != 1 || got.Skipped != 1 {
		t.Fatalf("update did not replace just the changed series: %+v", got)
	}
	expectedSeries = strings.Replace(expectedSeries, "SUMMARY:Workshop\r\n", "SUMMARY:Updated workshop\r\n", 1)
	if got := download(seriesPath); got != expectedSeries {
		t.Fatalf("update changed identity or unrelated bytes:\n%s", got)
	}
	post(calendarImportsPath, repeat, 412, "precondition_failed")

	repeat["duplicate_policy"] = "duplicate"
	delete(repeat, "expected_etags")
	if got := awaitCalendarImport(t, f, enqueue(repeat)); got.Created != 2 || got.Updated != 0 {
		t.Fatalf("duplicate policy did not create copies: %+v", got)
	}
	collection = download(calendarsPath + "/" + progress.CalendarID)
	if strings.Count(collection, "UID:series@example.test\r\n") != 2 ||
		strings.Count(collection, "UID:one@example.test\r\n") != 1 ||
		strings.Count(collection, "UID:evt_") != 3 ||
		strings.Count(collection, "BEGIN:VALARM") != 2 {
		t.Fatalf("duplicated UIDs or alarms are invalid:\n%s", collection)
	}

	// A new Calendar can round-trip the export without any destination collisions.
	roundTrip := map[string]any{"new_calendar_name": "Round trip", "icalendar": collection}
	if roundPreview := preview(roundTrip); roundPreview.Events != 4 || len(roundPreview.Warnings) != 0 || len(roundPreview.Collisions) != 0 {
		t.Fatalf("could not re-import Calendar export: %+v", roundPreview)
	}
	next := awaitCalendarImport(t, f, enqueue(roundTrip))
	if got := download(calendarsPath + "/" + next.CalendarID); got != collection {
		t.Fatalf("Calendar round trip changed bytes:\n%s", got)
	}

	// The same TZID can denote different source-defined offsets. Keep both
	// calendar envelopes in the download so neither event changes meaning.
	otherZone := strings.ReplaceAll(transferEnvelope, "+0200", "+0300")
	otherUID := strings.Replace(transferMaster, "series@example.test", "different-source@example.test", 1)
	createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id": progress.CalendarID,
		"icalendar":   otherZone + otherUID + transferEnd,
	}, "")
	mixedSources := download(calendarsPath + "/" + progress.CalendarID)
	if strings.Count(mixedSources, "BEGIN:VCALENDAR") != 2 ||
		!strings.Contains(mixedSources, "TZOFFSETTO:+0200") ||
		!strings.Contains(mixedSources, "TZOFFSETTO:+0300") {
		t.Fatalf("Calendar export combined incompatible timezones:\n%s", mixedSources)
	}
	mixed := preview(map[string]any{"new_calendar_name": "Mixed sources", "icalendar": mixedSources})
	if mixed.Events != 5 || len(mixed.Warnings) != 0 {
		t.Fatalf("could not re-import distinct calendar envelopes: %+v", mixed)
	}

	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, seriesPath, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	headers["If-Match"] = res.Header.Get("ETag")
	res, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, seriesPath+"?scope=series", nil, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, body, 204, "")
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, seriesPath+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 404, "not_found")
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=calendar", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	delta := apiclient.Decode[struct{ Items []httpapi.SyncChangeItem }](t, body).Items
	var operations []string
	for _, change := range delta {
		if change.ResourceID == series.ID {
			operations = append(operations, string(change.Op))
		}
	}
	if got := strings.Join(operations, ","); got != "upsert,upsert,delete" {
		t.Fatalf("expected create, update, delete for original identity, got %q", got)
	}
}

func awaitCalendarImport(t *testing.T, f calendarFixture, location string) importProgress {
	t.Helper()
	var progress importProgress
	eventuallyCalendar(t, "Calendar import job", func() bool {
		res, raw := apiclient.DoJSON(t, f.TI, http.MethodGet, location, nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, raw, 200, "")
		job := apiclient.Decode[httpapi.JobResponseBody](t, raw)
		switch job.Status {
		case "failed", "cancelled":
			t.Fatalf("import job stopped: %s", raw)
		case "succeeded":
			progress = apiclient.Decode[importProgress](t, job.Progress)
			return true
		}
		return false
	})
	return progress
}

func assertCalendarImportProgressSSE(t *testing.T, stream *bufio.Scanner, jobID string) {
	t.Helper()
	var event string
	for stream.Scan() {
		line := stream.Text()
		if name, ok := strings.CutPrefix(line, "event: "); ok {
			event = name
			continue
		}
		if data, ok := strings.CutPrefix(line, "data: "); event == "job.updated" && ok {
			var update struct {
				JobID    string `json:"job_id"`
				Progress importProgress
			}
			if err := json.Unmarshal([]byte(data), &update); err != nil {
				t.Fatal(err)
			}
			if update.JobID == jobID && update.Progress.Processed > 0 {
				return
			}
		}
	}
	t.Fatalf("no SSE progress for Calendar import %s: %v", jobID, stream.Err())
}

func TestCalendarImportResumesAfterCommittedBatchHTTP(t *testing.T) {
	t.Parallel()
	dataDir := t.TempDir()
	start := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	probeStarted := make(chan struct{})
	aborted := make(chan struct{})
	f := newSingleUserCalendarFixture(t, testutil.WithDataDir(dataDir), testutil.WithStartTime(start),
		testutil.WithJobLeaseDuration(jobs.DefaultLeaseDuration),
		testutil.WithJobRegistrar(func(manager *jobs.Manager) error {
			return manager.Register("test.import_abort_probe", jobs.PoolIO, func(ctx context.Context, _ jobs.RunContext) error {
				close(probeStarted)
				<-ctx.Done()
				close(aborted)
				return ctx.Err()
			})
		}),
	)
	if _, err := f.TI.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{Kind: "test.import_abort_probe"}); err != nil {
		t.Fatal(err)
	}
	probeTimer := time.NewTimer(calendarWaitLimit)
	defer probeTimer.Stop()
	select {
	case <-probeStarted:
	case <-t.Context().Done():
		t.Fatalf("context cancelled waiting for job cancellation probe: %v", t.Context().Err())
	case <-probeTimer.C:
		t.Fatal("job cancellation probe did not start")
	}

	checkpointReached := make(chan importProgress, 1)
	unblock := make(chan struct{})
	defer close(unblock)
	f.TI.Jobs.SetOnJobUpdated(func(job jobs.Job) {
		if job.Kind != "calendar.import" || job.Status != jobs.StatusRunning {
			return
		}
		var progress importProgress
		if json.Unmarshal(job.Progress, &progress) == nil && progress.Processed == 20 {
			checkpointReached <- progress
			select {
			case <-aborted:
			case <-unblock:
			}
		}
	})
	var file strings.Builder
	file.WriteString(transferEnvelope)
	for i := range 23 {
		file.WriteString(strings.Replace(transferOther, "one@example.test", fmt.Sprintf("event-%d@example.test", i), 1))
	}
	file.WriteString(transferEnd)
	res, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarImportsPath, map[string]string{
		"new_calendar_name": "Resumable import", "icalendar": file.String(), "duplicate_policy": "duplicate",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, body, 202, "")
	location := res.Header.Get("Location")
	var first importProgress
	checkpointTimer := time.NewTimer(calendarWaitLimit)
	defer checkpointTimer.Stop()
	select {
	case first = <-checkpointReached:
	case <-t.Context().Done():
		t.Fatalf("context cancelled waiting for durable checkpoint: %v", t.Context().Err())
	case <-checkpointTimer.C:
		t.Fatal("Calendar import did not reach its first durable checkpoint")
	}
	f.TI.Jobs.Abort()
	f.TI.Server.Close()
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	f.TI = testutil.NewTestInstance(t, testutil.WithDataDir(dataDir),
		testutil.WithJobLeaseDuration(jobs.DefaultLeaseDuration),
		testutil.WithStartTime(start.Add(jobs.DefaultLeaseDuration+time.Second)))
	f.AliceCookie = apiclient.Login(t, f.TI, "alice", testPassword)
	got := awaitCalendarImport(t, f, location)
	if got.CalendarID != first.CalendarID || got.Created != 23 || got.Processed != 23 {
		t.Fatalf("unexpected resumed progress: first=%+v final=%+v", first, got)
	}
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath+"/"+got.CalendarID+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	if count := strings.Count(string(body), "BEGIN:VEVENT"); count != 23 {
		t.Fatalf("recovery wrote %d events, want 23", count)
	}
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, location, nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	if job := apiclient.Decode[httpapi.JobResponseBody](t, body); job.Attempts != 2 {
		t.Fatalf("expected the recovered job to have two attempts: %s", body)
	}
}

// Detaching an occurrence through the REST editor and then importing over it
// both go through the shared Calendar mutation path: the export carries the
// detached occurrence, Skip keeps it, and Update replaces the whole series.
func TestCalendarImportOverDetachedOccurrenceHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	enqueue := func(payload map[string]any) importProgress {
		t.Helper()
		res, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarImportsPath, payload, f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, body, 202, "")
		return awaitCalendarImport(t, f, res.Header.Get("Location"))
	}
	occurrences := func() string {
		t.Helper()
		res, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/calendar/occurrences?start=2027-03-14&end=2027-03-17&timezone=UTC", nil, f.AliceCookie, nil)
		apiclient.AssertStatus(t, res, body, 200, "")
		return string(body)
	}

	original := transferEnvelope + transferOverride + transferMaster + transferEnd
	imported := enqueue(map[string]any{"new_calendar_name": "Detached", "icalendar": original})
	_, body := apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	rows := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body).Items
	if len(rows) != 1 {
		t.Fatalf("expected one imported series: %s", body)
	}
	series := readScopedEvent(t, f, rows[0].ID)
	headers["If-Match"] = series.ETag
	var first string
	for _, item := range apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, []byte(occurrences())).Items {
		if item.Summary == "Workshop" {
			first = item.RecurrenceID
		}
	}
	if first == "" {
		t.Fatal("no unmodified occurrence to detach")
	}
	res, body := apiclient.DoJSON(t, f.TI, http.MethodPatch, scopedEventPath(series.ID, "occurrence", first),
		map[string]string{"summary": "Detached here"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, body, 200, "")
	delete(headers, "If-Match")

	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+series.ID+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	exported := string(body)
	for _, want := range []string{"SUMMARY:Detached here", "SUMMARY:Moved occurrence", "X-OVERRIDE:keep me", "X-ORIGINAL;X-DETAIL=\"a:b\":folded\r\n value"} {
		if !strings.Contains(exported, want) {
			t.Fatalf("export lost %q:\n%s", want, exported)
		}
	}
	if got := occurrences(); !strings.Contains(got, "Detached here") || !strings.Contains(got, "Moved occurrence") {
		t.Fatalf("expected both detached occurrences: %s", got)
	}

	repeat := map[string]any{"calendar_id": imported.CalendarID, "icalendar": exported}
	if got := enqueue(repeat); got.Skipped != 1 || got.Created != 0 || got.Updated != 0 {
		t.Fatalf("re-importing the export should skip the series: %+v", got)
	}

	// Updating from the original source removes the occurrence detached in
	// Outpost and keeps the source's own exception.
	res, body = apiclient.DoJSON(t, f.TI, http.MethodPost, calendarImportsPath+"/preview",
		map[string]any{"calendar_id": imported.CalendarID, "icalendar": original}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, body, 200, "")
	collisions := apiclient.Decode[importPreview](t, body).Collisions
	if len(collisions) != 1 || collisions[0].UID != "series@example.test" {
		t.Fatalf("expected the series to match: %s", body)
	}
	update := map[string]any{
		"calendar_id": imported.CalendarID, "icalendar": original, "duplicate_policy": "update",
		"expected_etags": map[string]string{collisions[0].UID: collisions[0].ETag},
	}
	if got := enqueue(update); got.Updated != 1 {
		t.Fatalf("update did not replace the detached series: %+v", got)
	}
	if got := occurrences(); strings.Contains(got, "Detached here") || !strings.Contains(got, "Moved occurrence") {
		t.Fatalf("update kept the Outpost-only detached occurrence: %s", got)
	}
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+series.ID+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	if string(body) != original {
		t.Fatalf("update did not restore the source bytes:\n%s", body)
	}

	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=calendar", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	var operations []string
	for _, change := range apiclient.Decode[struct{ Items []httpapi.SyncChangeItem }](t, body).Items {
		if change.ResourceID == series.ID {
			operations = append(operations, string(change.Op))
		}
	}
	if got := strings.Join(operations, ","); got != "upsert,upsert,upsert" {
		t.Fatalf("expected import, detach and update changes for the series, got %q", got)
	}
}

// Client exports carry METHOD and other component types. Only the calendar
// properties and timezones belong in each stored event, or CalDAV clients
// could not write the event back.
func TestCalendarImportKeepsOnlyEventDataHTTP(t *testing.T) {
	t.Parallel()
	f := newSingleUserCalendarFixture(t)
	todo := "BEGIN:VTODO\r\nUID:task@example.test\r\nDTSTAMP:20260101T000000Z\r\nSUMMARY:Task\r\nEND:VTODO\r\n"
	envelope := strings.Replace(transferEnvelope, "PRODID:-//Test//EN\r\n", "PRODID:-//Test//EN\r\nMETHOD:PUBLISH\r\n", 1)
	file := envelope + todo + transferOther + todo + transferEnd
	res, body := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarImportsPath,
		map[string]any{"new_calendar_name": "Client export", "icalendar": file}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, body, 202, "")
	if got := awaitCalendarImport(t, f, res.Header.Get("Location")); got.Created != 1 || got.Warnings != 0 {
		t.Fatalf("unexpected import result: %+v", got)
	}
	_, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath, nil, f.AliceCookie, nil)
	rows := apiclient.Decode[struct {
		Items []httpapi.CalendarEventResource
	}](t, body).Items
	if len(rows) != 1 {
		t.Fatalf("expected one imported event: %s", body)
	}
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarEventsPath+"/"+rows[0].ID+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	if want := transferEnvelope + transferOther + transferEnd; string(body) != want {
		t.Fatalf("stored event kept non-event data:\n%s", body)
	}

	// An unclosed task at the end of the file must not leak into the event.
	unclosed := transferEnvelope + strings.Replace(transferOther, "one@", "two@", 1) + "BEGIN:VTODO\r\nUID:open-task\r\n" + transferEnd
	res, body = apiclient.DoJSON(t, f.TI, http.MethodPost, calendarImportsPath,
		map[string]any{"new_calendar_name": "Unclosed task", "icalendar": unclosed}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, body, 202, "")
	second := awaitCalendarImport(t, f, res.Header.Get("Location"))
	res, body = apiclient.DoJSON(t, f.TI, http.MethodGet, calendarsPath+"/"+second.CalendarID+"/export", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, res, body, 200, "")
	if want := transferEnvelope + strings.Replace(transferOther, "one@", "two@", 1) + transferEnd; string(body) != want {
		t.Fatalf("stored event kept an unclosed task:\n%s", body)
	}
}
