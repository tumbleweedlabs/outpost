package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const (
	adminJobsAPIPath           = "/api/v1/admin/jobs"
	adminJobQueuesAPIPath      = "/api/v1/admin/jobs/queues"
	adminJobClearFailedAPIPath = "/api/v1/admin/jobs/clear-failed"
	adminJobExportAPIPath      = "/api/v1/admin/jobs/export"
	adminAuditLogAPIPath       = "/api/v1/admin/audit-log"
)

func init() {
	registerAdminAccessRoutes(adminAccessRoute{
		method: http.MethodGet,
		path:   adminJobExportAPIPath,
	})
	registerAdminContentCheck("admin_jobs", func(t *testing.T, f adminContentFixture) []byte {
		// Plant a failed job in Alice's Workspace whose payload and raw error
		// contain Alice's private Workspace markers, plus open the Admin stream
		// and cancel a queued job so a live job.updated frame is scanned too.
		payloadJSON, err := json.Marshal(map[string]string{
			"folder":  f.markers.FolderName,
			"file":    f.markers.FileName,
			"account": f.markers.MailAccountName,
			"host":    f.markers.MailHost,
			"subject": f.markers.MailSubject,
			"address": f.markers.Address,
			"query":   f.markers.SearchQuery,
		})
		if err != nil {
			t.Fatalf("marshal marker payload: %v", err)
		}
		// Seed realistic unquoted IMAP errors (matching mail/sync.go & draft_sync.go)
		// alongside multi-marker errors so the privacy check proves bare folder/account
		// names never leak into Admin job listings or streams.
		rawErrors := []string{
			fmt.Sprintf(
				`dial tcp: lookup %s: open /var/lib/outpost/storage/users/alice/Files/%s for %s syncing folder "%s" subject "%s" account "%s" query "%s"`,
				f.markers.MailHost,
				f.markers.FileName,
				f.markers.Address,
				f.markers.FolderName,
				f.markers.MailSubject,
				f.markers.MailAccountName,
				f.markers.SearchQuery,
			),
			fmt.Sprintf("examine %s: NO [NONEXISTENT] Unknown Mailbox", f.markers.FolderName),
			fmt.Sprintf("uid search %s: i/o timeout", f.markers.MailSubject),
			fmt.Sprintf("select %s: EOF", f.markers.MailAccountName),
		}
		var failedJobIDs []string
		for _, rawErr := range rawErrors {
			failedJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
				WorkspaceID: f.alice.WorkspaceID,
				Pool:        jobs.PoolIO,
				Kind:        "mail.sync",
				Payload:     payloadJSON,
				RunAt:       f.ti.Clock.Now().Add(time.Hour),
			})
			if err != nil {
				t.Fatalf("enqueue marker failed job: %v", err)
			}
			if _, err := f.ti.DB.Writer().ExecContext(
				t.Context(),
				`UPDATE jobs SET status = 'failed', attempts = 1, max_attempts = 1, last_error = ? WHERE id = ?`,
				rawErr, failedJob.ID,
			); err != nil {
				t.Fatalf("seed failed marker job: %v", err)
			}
			failedJobIDs = append(failedJobIDs, failedJob.ID)
		}

		// Subscribe to Admin stream, enqueue and cancel a queued job with
		// marker payload, and collect the streamed job.updated frame.
		streamCtx, cancelStream := context.WithCancel(t.Context())
		defer cancelStream()
		streamResp, reader := openSSEWithCookie(t, f.ti, streamCtx, adminEventsPath, f.adminCookie)
		defer streamResp.Body.Close()

		queuedJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
			WorkspaceID: f.alice.WorkspaceID,
			Pool:        jobs.PoolMaintenance,
			Kind:        "drive.search.extract",
			Payload:     payloadJSON,
			RunAt:       f.ti.Clock.Now().Add(2 * time.Hour),
		})
		if err != nil {
			t.Fatalf("enqueue marker queued job: %v", err)
		}
		cancelResp, cancelBody := doJSONReq(
			t, f.ti, http.MethodPost,
			adminJobsAPIPath+"/"+queuedJob.ID+"/cancel",
			nil, f.adminCookie, sameOriginHeaders(f.ti),
		)
		assertAccountStatus(t, cancelResp, cancelBody, http.StatusOK, "")

		var out bytes.Buffer
		out.Write(f.getAdmin(t, adminJobQueuesAPIPath))
		out.WriteByte('\n')
		out.Write(f.getAdmin(t, adminJobsAPIPath))
		out.WriteByte('\n')
		out.Write(f.getAdmin(t, adminJobsAPIPath+"?status=failed"))
		out.WriteByte('\n')
		exportJSON := f.getAdmin(t, adminJobExportAPIPath+"?format=json")
		exportCSV := f.getAdmin(t, adminJobExportAPIPath+"?format=csv")
		for _, jobID := range failedJobIDs {
			if !bytes.Contains(exportJSON, []byte(jobID)) {
				t.Fatalf("admin failed jobs JSON export missing seeded marker job %s", jobID)
			}
			if !bytes.Contains(exportCSV, []byte(jobID)) {
				t.Fatalf("admin failed jobs CSV export missing seeded marker job %s", jobID)
			}
		}
		out.Write(exportJSON)
		out.WriteByte('\n')
		out.Write(exportCSV)
		out.WriteByte('\n')
		out.Write(cancelBody)
		out.WriteByte('\n')

		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read admin stream for jobs privacy check: %v", err)
			}
			out.WriteString(ev.Raw)
			if ev.Event == adminstream.EventJobUpdated && strings.Contains(ev.Data, queuedJob.ID) && strings.Contains(ev.Data, `"cancelled"`) {
				break
			}
		}

		// Clear one marker failed job and then clear all remaining failed marker
		// jobs, scanning both HTTP responses and their streamed job.updated frames.
		clearOneResp, clearOneBody := doJSONReq(
			t, f.ti, http.MethodPost,
			adminJobsAPIPath+"/"+failedJobIDs[0]+"/clear",
			nil, f.adminCookie, sameOriginHeaders(f.ti),
		)
		assertAccountStatus(t, clearOneResp, clearOneBody, http.StatusOK, "")
		out.Write(clearOneBody)
		out.WriteByte('\n')
		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read admin stream for clear-one privacy check: %v", err)
			}
			out.WriteString(ev.Raw)
			if ev.Event == adminstream.EventJobUpdated && strings.Contains(ev.Data, failedJobIDs[0]) && strings.Contains(ev.Data, `"cleared_at"`) {
				break
			}
		}

		clearAllResp, clearAllBody := doJSONReq(
			t, f.ti, http.MethodPost,
			adminJobClearFailedAPIPath,
			nil, f.adminCookie, sameOriginHeaders(f.ti),
		)
		assertAccountStatus(t, clearAllResp, clearAllBody, http.StatusOK, "")
		out.Write(clearAllBody)
		out.WriteByte('\n')
		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read admin stream for clear-all privacy check: %v", err)
			}
			out.WriteString(ev.Raw)
			if ev.Event == adminstream.EventJobUpdated && strings.Contains(ev.Data, `"cleared_all_failed":true`) {
				break
			}
		}
		out.Write(f.getAdmin(t, adminJobsAPIPath))
		out.WriteByte('\n')
		return out.Bytes()
	})
}

func waitForAdminJobEvent(t *testing.T, br *bufio.Reader, jobID, wantStatus string) httpapi.AdminJobUpdatedEvent {
	t.Helper()
	for {
		ev, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("waiting for job.updated (%s -> %s): %v", jobID, wantStatus, err)
		}
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode job.updated %q: %v", ev.Data, err)
		}
		if payload.Job.ID == jobID && payload.Job.Status == wantStatus {
			return payload
		}
	}
}

func TestAdminJobsCountsListRetryCancelAndAudit(t *testing.T) {
	t.Parallel()

	var failFlaky atomic.Bool
	failFlaky.Store(true)
	var flakyRuns atomic.Int32
	runningStarted := make(chan struct{})
	runningCheckpoint := make(chan struct{})

	f := newIsolationFixture(t, testutil.WithJobRegistrar(func(m *jobs.Manager) error {
		if err := m.Register("test.admin_flaky", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
			flakyRuns.Add(1)
			if failFlaky.Load() {
				return jobs.Permanent(errors.New(
					`dial tcp: lookup imap.secret-host.invalid: auth failed password=top-secret-pw token=tok_secret999 for alice@secret-host.invalid on /var/lib/outpost/users/alice/Files/taxes.pdf`,
				))
			}
			return nil
		}); err != nil {
			return err
		}
		if err := m.Register("test.admin_running", jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
			close(runningStarted)
			<-runningCheckpoint
			if rc.CancelRequested() {
				return rc.UpdateProgress(ctx, []byte(`{"step":2}`))
			}
			return nil
		}); err != nil {
			return err
		}
		return m.Register("test.admin_maint_wait", jobs.PoolMaintenance, func(_ context.Context, _ jobs.RunContext) error {
			return nil
		})
	}))

	// Open dedicated Admin stream and Bob's per-User stream.
	adminCtx, adminCancel := context.WithCancel(t.Context())
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	bobCtx, bobCancel := context.WithCancel(t.Context())
	defer bobCancel()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, bobCtx, "/api/v1/events", f.bobCookie)
	defer bobResp.Body.Close()

	// 1. Enqueue an Instance-wide job that fails with secrets and private paths in its error/payload.
	failedJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        "test.admin_flaky",
		Payload:     json.RawMessage(`{"secret_payload":"do-not-expose-payload-marker"}`),
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue failed job: %v", err)
	}

	failedEv := waitForAdminJobEvent(t, adminReader, failedJob.ID, "failed")
	if failedEv.Job.Kind != "test.admin_flaky" || failedEv.Job.Queue != "io" || failedEv.Job.Attempts != 1 {
		t.Fatalf("unexpected failed job event: %+v", failedEv.Job)
	}
	if failedEv.Job.ErrorSummary == nil || !strings.Contains(*failedEv.Job.ErrorSummary, "[REDACTED]") {
		t.Fatalf("expected redacted error summary on stream, got %v", failedEv.Job.ErrorSummary)
	}
	rawEvBytes, _ := json.Marshal(failedEv)
	for _, secret := range []string{"do-not-expose-payload-marker", "top-secret-pw", "tok_secret999", "imap.secret-host.invalid", "alice@secret-host.invalid", "taxes.pdf"} {
		if strings.Contains(string(rawEvBytes), secret) {
			t.Fatalf("Admin stream job.updated leaked %q: %s", secret, rawEvBytes)
		}
	}

	// Verify per-queue counts via dedicated queues endpoint and main list endpoint.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminJobQueuesAPIPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("queues Cache-Control = %q, want no-store", cc)
	}
	queuesResp := decodeIsolation[httpapi.AdminJobQueuesResponse](t, body)
	findQueue := func(queues []httpapi.AdminJobQueueCounts, name string) httpapi.AdminJobQueueCounts {
		t.Helper()
		for _, q := range queues {
			if q.Queue == name {
				return q
			}
		}
		t.Fatalf("queue %q not found in %+v", name, queues)
		return httpapi.AdminJobQueueCounts{}
	}
	if ioQ := findQueue(queuesResp.Queues, "io"); ioQ.Failed != 1 {
		t.Fatalf("io failed count = %d, want 1 (%+v)", ioQ.Failed, ioQ)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminJobsAPIPath+"?status=failed", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("list Cache-Control = %q, want no-store", cc)
	}
	for _, forbidden := range []string{"do-not-expose-payload-marker", "top-secret-pw", "tok_secret999", "imap.secret-host.invalid", "taxes.pdf", `"payload"`, `"workspace_id"`} {
		if strings.Contains(string(body), forbidden) {
			t.Fatalf("GET %s leaked %q: %s", adminJobsAPIPath, forbidden, body)
		}
	}
	listResp := decodeIsolation[httpapi.AdminJobsPage](t, body)
	if len(listResp.Items) != 1 || listResp.Items[0].ID != failedJob.ID {
		t.Fatalf("failed list = %+v, want [%s]", listResp.Items, failedJob.ID)
	}
	if listResp.Items[0].CreatedAt.IsZero() || listResp.Items[0].UpdatedAt.IsZero() || listResp.Items[0].RunAt.IsZero() {
		t.Fatalf("expected populated timestamps on AdminJob: %+v", listResp.Items[0])
	}

	// 2. Retry validation and idempotency.
	badHeaders := sameOriginHeaders(f.ti)
	badHeaders["Idempotency-Key"] = "not-a-valid-uuid"
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+failedJob.ID+"/retry", nil, f.adminCookie, badHeaders)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// Allow the retried job to succeed and retry with a valid Idempotency-Key.
	failFlaky.Store(false)
	retryKey := uuid.NewString()
	retryHeaders := sameOriginHeaders(f.ti)
	retryHeaders["Idempotency-Key"] = retryKey
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+failedJob.ID+"/retry", nil, f.adminCookie, retryHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	retried := decodeIsolation[httpapi.AdminJob](t, body)
	if retried.Status != "queued" || retried.ErrorSummary != nil {
		t.Fatalf("retry response = %+v, want queued with nil error_summary", retried)
	}

	// Observe the retried job finish on the Admin stream without reloading.
	succeededEv := waitForAdminJobEvent(t, adminReader, failedJob.ID, "succeeded")
	if ioQ := findQueue(succeededEv.Queues, "io"); ioQ.Failed != 0 {
		t.Fatalf("io failed count after retry = %d, want 0", ioQ.Failed)
	}
	if flakyRuns.Load() != 2 {
		t.Fatalf("flakyRuns = %d, want 2", flakyRuns.Load())
	}

	// Replaying the exact same Idempotency-Key returns the cached 200 OK without re-running.
	resp, replayBody := doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+failedJob.ID+"/retry", nil, f.adminCookie, retryHeaders)
	assertAccountStatus(t, resp, replayBody, http.StatusOK, "")
	if string(replayBody) != string(body) {
		t.Fatalf("idempotent replay body = %s, want %s", replayBody, body)
	}
	if flakyRuns.Load() != 2 {
		t.Fatalf("idempotent replay re-executed job: flakyRuns = %d", flakyRuns.Load())
	}

	// Reusing the same Idempotency-Key with a different body fails with 422.
	resp, errBody := doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+failedJob.ID+"/retry", map[string]any{"extra": true}, f.adminCookie, retryHeaders)
	assertAccountStatus(t, resp, errBody, http.StatusUnprocessableEntity, "idempotency_key_reused")

	// Retrying the now-succeeded job with a fresh key fails with 409.
	freshHeaders := sameOriginHeaders(f.ti)
	freshHeaders["Idempotency-Key"] = uuid.NewString()
	resp, errBody = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+failedJob.ID+"/retry", nil, f.adminCookie, freshHeaders)
	assertAccountStatus(t, resp, errBody, http.StatusConflict, "job_not_retryable")

	// Unknown job ID returns 404.
	resp, errBody = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/job_00000000-0000-7000-8000-000000000000/retry", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, errBody, http.StatusNotFound, "not_found")

	// 3. Cancel a queued job.
	queuedJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolMaintenance,
		Kind:  "test.admin_maint_wait",
		RunAt: f.ti.Clock.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue queuedJob: %v", err)
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+queuedJob.ID+"/cancel", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cancelledQueued := decodeIsolation[httpapi.AdminJob](t, body)
	if cancelledQueued.Status != "cancelled" {
		t.Fatalf("cancel queued response status = %q, want cancelled", cancelledQueued.Status)
	}
	waitForAdminJobEvent(t, adminReader, queuedJob.ID, "cancelled")

	// Cancelling an already-cancelled job returns 409.
	resp, errBody = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+queuedJob.ID+"/cancel", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, errBody, http.StatusConflict, "job_not_cancellable")

	// 4. Cancel a running job and verify it stops at its checkpoint and transitions to cancelled.
	runningJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        "test.admin_running",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue runningJob: %v", err)
	}
	<-runningStarted

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+runningJob.ID+"/cancel", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cancelRunning := decodeIsolation[httpapi.AdminJob](t, body)
	if !cancelRunning.CancelRequested || cancelRunning.CancelRequestedAt == nil {
		t.Fatalf("expected cancel_requested=true on running job cancel response, got %+v", cancelRunning)
	}
	close(runningCheckpoint)
	waitForAdminJobEvent(t, adminReader, runningJob.ID, "cancelled")

	// 5. Verify Bob's per-User stream never received any Instance-wide job.updated event.
	folderResp, folderBody := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"name": "bob-jobs-stream-fence",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, folderResp, folderBody, http.StatusCreated, "")
	for {
		ev, err := readAdminSSEEvent(bobReader)
		if err != nil {
			t.Fatalf("read bob user stream: %v", err)
		}
		if ev.Event == adminstream.EventJobUpdated && (strings.Contains(ev.Data, failedJob.ID) || strings.Contains(ev.Data, queuedJob.ID) || strings.Contains(ev.Data, runningJob.ID)) {
			t.Fatalf("per-User stream leaked Instance job.updated event: %+v", ev)
		}
		if ev.Event == "item.changed" {
			break
		}
	}

	// 6. Verify audit log entries for retry (exactly once despite idempotent replay) and both cancels.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAuditLogAPIPath+"?action=admin.job_retried", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	retriedAudit := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(retriedAudit.Items) != 1 {
		t.Fatalf("admin.job_retried audit count = %d, want 1 (%+v)", len(retriedAudit.Items), retriedAudit.Items)
	}
	if retriedAudit.Items[0].TargetType == nil || *retriedAudit.Items[0].TargetType != "job" ||
		retriedAudit.Items[0].TargetID == nil || *retriedAudit.Items[0].TargetID != failedJob.ID {
		t.Fatalf("unexpected retry audit entry: %+v", retriedAudit.Items[0])
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAuditLogAPIPath+"?action=admin.job_cancelled", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cancelledAudit := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(cancelledAudit.Items) != 2 {
		t.Fatalf("admin.job_cancelled audit count = %d, want 2 (%+v)", len(cancelledAudit.Items), cancelledAudit.Items)
	}
	seenCancelTargets := map[string]bool{}
	for _, entry := range cancelledAudit.Items {
		if entry.TargetID != nil {
			seenCancelTargets[*entry.TargetID] = true
		}
	}
	if !seenCancelTargets[queuedJob.ID] || !seenCancelTargets[runningJob.ID] {
		t.Fatalf("missing cancel audit target(s): %+v", seenCancelTargets)
	}
}

func TestAdminJobsKeysetPaginationAndValidation(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	// Seed 5 failed io jobs at distinct timestamps.
	var wantFailedIDs []string
	for i := range 5 {
		f.ti.Clock.Advance(time.Second)
		j, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
			Pool:  jobs.PoolIO,
			Kind:  fmt.Sprintf("test.page_failed_%d", i),
			RunAt: f.ti.Clock.Now().Add(time.Hour),
		})
		if err != nil {
			t.Fatalf("Enqueue failed[%d]: %v", i, err)
		}
		if _, err := f.ti.DB.Writer().ExecContext(
			t.Context(),
			`UPDATE jobs SET status = 'failed', attempts = 1, max_attempts = 1, last_error = 'page failure' WHERE id = ?`,
			j.ID,
		); err != nil {
			t.Fatalf("mark failed[%d]: %v", i, err)
		}
		wantFailedIDs = append([]string{j.ID}, wantFailedIDs...) // newest first
	}

	// Page through failed io jobs with limit=2.
	var gotIDs []string
	cursor := ""
	pages := 0
	for {
		pages++
		path := adminJobsAPIPath + "?status=failed&queue=io&limit=2"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, f.adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		page := decodeIsolation[httpapi.AdminJobsPage](t, body)
		for _, item := range page.Items {
			if item.Status != "failed" || item.Queue != "io" {
				t.Fatalf("unexpected filtered item: %+v", item)
			}
			gotIDs = append(gotIDs, item.ID)
		}
		if !page.HasMore {
			if page.NextCursor != nil {
				t.Fatalf("expected nil next_cursor on final page, got %q", *page.NextCursor)
			}
			break
		}
		if page.NextCursor == nil || *page.NextCursor == "" {
			t.Fatalf("expected non-empty next_cursor when has_more=true")
		}
		cursor = *page.NextCursor
	}
	if pages != 3 {
		t.Fatalf("failed pages = %d, want 3", pages)
	}
	if strings.Join(gotIDs, ",") != strings.Join(wantFailedIDs, ",") {
		t.Fatalf("paginated failed IDs = %v, want %v", gotIDs, wantFailedIDs)
	}

	// Verify invalid cursor, invalid status, and invalid queue return 422.
	for _, tc := range []struct {
		query    string
		wantCode string
	}{
		{"?cursor=not-valid-base64", "invalid_cursor"},
		{"?status=bogus", ""},
		{"?queue=unknown", ""},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminJobsAPIPath+tc.query, nil, f.adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, tc.wantCode)
	}
}

func waitForAdminJobStatuses(t *testing.T, br *bufio.Reader, want map[string]string) {
	t.Helper()
	remaining := make(map[string]string, len(want))
	for id, status := range want {
		remaining[id] = status
	}
	for len(remaining) > 0 {
		ev, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("waiting for job.updated (%v): %v", remaining, err)
		}
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode job.updated %q: %v", ev.Data, err)
		}
		if wantStatus, ok := remaining[payload.Job.ID]; ok && payload.Job.Status == wantStatus {
			delete(remaining, payload.Job.ID)
		}
	}
}

func waitForAdminJobClearedEvent(t *testing.T, br *bufio.Reader, jobID string) httpapi.AdminJobUpdatedEvent {
	t.Helper()
	for {
		ev, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("waiting for job.updated cleared (%s): %v", jobID, err)
		}
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode job.updated %q: %v", ev.Data, err)
		}
		if !payload.ClearedAllFailed && payload.Job.ID == jobID && payload.Job.ClearedAt != nil {
			return payload
		}
	}
}

func waitForAdminJobsBulkClearedEvent(t *testing.T, br *bufio.Reader) httpapi.AdminJobUpdatedEvent {
	t.Helper()
	for {
		ev, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("waiting for job.updated bulk clear: %v", err)
		}
		if ev.Event != adminstream.EventJobUpdated {
			continue
		}
		var payload httpapi.AdminJobUpdatedEvent
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("decode job.updated %q: %v", ev.Data, err)
		}
		if payload.ClearedAllFailed {
			return payload
		}
	}
}

func TestAdminJobsClearAndRetryRefusal(t *testing.T) {
	t.Parallel()

	var runCount atomic.Int32
	f := newIsolationFixture(t, testutil.WithJobRegistrar(func(m *jobs.Manager) error {
		if err := m.Register("test.admin_clear_io", jobs.PoolIO, func(_ context.Context, _ jobs.RunContext) error {
			runCount.Add(1)
			return jobs.Permanent(errors.New("dial tcp: lookup imap.clear-secret.invalid: connection refused"))
		}); err != nil {
			return err
		}
		return m.Register("test.admin_clear_maint", jobs.PoolMaintenance, func(_ context.Context, _ jobs.RunContext) error {
			runCount.Add(1)
			return jobs.Permanent(errors.New("maintenance clear failure"))
		})
	}))

	// Open two independent Admin SSE streams (two open Admin pages) and Bob's
	// per-User SSE stream.
	stream1Ctx, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	resp1, reader1 := openSSEWithCookie(t, f.ti, stream1Ctx, adminEventsPath, f.adminCookie)
	defer resp1.Body.Close()

	stream2Ctx, cancel2 := context.WithCancel(t.Context())
	defer cancel2()
	resp2, reader2 := openSSEWithCookie(t, f.ti, stream2Ctx, adminEventsPath, f.adminCookie)
	defer resp2.Body.Close()

	bobCtx, cancelBob := context.WithCancel(t.Context())
	defer cancelBob()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, bobCtx, "/api/v1/events", f.bobCookie)
	defer bobResp.Body.Close()

	// Enqueue 3 jobs that fail permanently across both queues, plus 1 future queued job.
	fail1, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: f.alice.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        "test.admin_clear_io",
		Payload:     json.RawMessage(`{"secret":"clear-payload-secret"}`),
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue fail1: %v", err)
	}
	fail2, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:        jobs.PoolIO,
		Kind:        "test.admin_clear_io",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue fail2: %v", err)
	}
	fail3, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.admin_clear_maint",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("Enqueue fail3: %v", err)
	}
	queuedJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		Pool:  jobs.PoolMaintenance,
		Kind:  "test.admin_clear_maint",
		RunAt: f.ti.Clock.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("Enqueue queuedJob: %v", err)
	}

	// Wait until all 3 failing jobs reach failed on both Admin streams (in any order,
	// since io and maintenance pools execute concurrently).
	wantFailed := map[string]string{
		fail1.ID: "failed",
		fail2.ID: "failed",
		fail3.ID: "failed",
	}
	waitForAdminJobStatuses(t, reader1, wantFailed)
	waitForAdminJobStatuses(t, reader2, wantFailed)

	findQueue := func(queues []httpapi.AdminJobQueueCounts, name string) httpapi.AdminJobQueueCounts {
		t.Helper()
		for _, q := range queues {
			if q.Queue == name {
				return q
			}
		}
		t.Fatalf("queue %q not found in %+v", name, queues)
		return httpapi.AdminJobQueueCounts{}
	}

	// Non-Admin and unauthenticated callers are rejected on both Clear endpoints.
	for _, path := range []string{adminJobsAPIPath + "/" + fail1.ID + "/clear", adminJobClearFailedAPIPath} {
		resp, body := doJSONReq(t, f.ti, http.MethodPost, path, nil, nil, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

		resp, body = doJSONReq(t, f.ti, http.MethodPost, path, nil, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")
	}

	// Clearing a non-failed job returns 409; unknown job returns 404.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+queuedJob.ID+"/clear", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "job_not_clearable")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/job_00000000-0000-7000-8000-000000000000/clear", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")

	// 1. Clear one failed job (fail1).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+fail1.ID+"/clear", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("clear Cache-Control = %q, want no-store", cc)
	}
	for _, secret := range []string{"clear-payload-secret", "imap.clear-secret.invalid"} {
		if strings.Contains(string(body), secret) {
			t.Fatalf("clear response leaked %q: %s", secret, body)
		}
	}
	cleared1 := decodeIsolation[httpapi.AdminJob](t, body)
	if cleared1.ID != fail1.ID || cleared1.Status != "failed" || cleared1.ClearedAt == nil {
		t.Fatalf("unexpected clear response: %+v", cleared1)
	}

	// Both open Admin streams receive the single-job clear update with decremented io failed count.
	for i, r := range []*bufio.Reader{reader1, reader2} {
		ev := waitForAdminJobClearedEvent(t, r, fail1.ID)
		if ioQ := findQueue(ev.Queues, "io"); ioQ.Failed != 1 {
			t.Fatalf("stream %d io.Failed after clear one = %d, want 1", i+1, ioQ.Failed)
		}
		if maintQ := findQueue(ev.Queues, "maintenance"); maintQ.Failed != 1 {
			t.Fatalf("stream %d maintenance.Failed after clear one = %d, want 1", i+1, maintQ.Failed)
		}
	}

	// Failed view and counts no longer include fail1; All states view still includes it with cleared_at.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminJobsAPIPath+"?status=failed", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	failedPage := decodeIsolation[httpapi.AdminJobsPage](t, body)
	if len(failedPage.Items) != 2 {
		t.Fatalf("failed list len = %d, want 2 (%+v)", len(failedPage.Items), failedPage.Items)
	}
	for _, item := range failedPage.Items {
		if item.ID == fail1.ID {
			t.Fatalf("cleared job %s still in failed list", fail1.ID)
		}
	}
	if ioQ := findQueue(failedPage.Queues, "io"); ioQ.Failed != 1 {
		t.Fatalf("io.Failed = %d, want 1", ioQ.Failed)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminJobsAPIPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	allPage := decodeIsolation[httpapi.AdminJobsPage](t, body)
	foundInAll := false
	for _, item := range allPage.Items {
		if item.ID == fail1.ID {
			foundInAll = true
			if item.ClearedAt == nil {
				t.Fatalf("fail1 in All list missing cleared_at: %+v", item)
			}
		}
	}
	if !foundInAll {
		t.Fatalf("fail1 missing from All list")
	}

	// Clearing fail1 a second time returns 409, and retrying fail1 is refused with 409.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+fail1.ID+"/clear", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusConflict, "job_not_clearable")

	retryHeaders := sameOriginHeaders(f.ti)
	retryHeaders["Idempotency-Key"] = uuid.NewString()
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+fail1.ID+"/retry", nil, f.adminCookie, retryHeaders)
	assertAccountStatus(t, resp, body, http.StatusConflict, "job_not_retryable")

	// 2. Clear all remaining failed jobs (fail2 and fail3).
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobClearFailedAPIPath, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("clear-failed Cache-Control = %q, want no-store", cc)
	}
	clearAllResp := decodeIsolation[httpapi.AdminClearFailedJobsResponse](t, body)
	if clearAllResp.ClearedCount != 2 || clearAllResp.ClearedAt == nil {
		t.Fatalf("clear-failed = %+v, want cleared_count=2 and non-nil cleared_at", clearAllResp)
	}
	if ioQ := findQueue(clearAllResp.Queues, "io"); ioQ.Failed != 0 {
		t.Fatalf("clear-failed io.Failed = %d, want 0", ioQ.Failed)
	}
	if maintQ := findQueue(clearAllResp.Queues, "maintenance"); maintQ.Failed != 0 {
		t.Fatalf("clear-failed maintenance.Failed = %d, want 0", maintQ.Failed)
	}

	// Both open Admin streams receive the bulk clear event with zero failed counts.
	for i, r := range []*bufio.Reader{reader1, reader2} {
		ev := waitForAdminJobsBulkClearedEvent(t, r)
		if ev.ClearedCount != 2 || ev.ClearedAt == nil {
			t.Fatalf("stream %d unexpected bulk clear event: %+v", i+1, ev)
		}
		if ioQ := findQueue(ev.Queues, "io"); ioQ.Failed != 0 {
			t.Fatalf("stream %d io.Failed after bulk clear = %d, want 0", i+1, ioQ.Failed)
		}
		if maintQ := findQueue(ev.Queues, "maintenance"); maintQ.Failed != 0 {
			t.Fatalf("stream %d maintenance.Failed after bulk clear = %d, want 0", i+1, maintQ.Failed)
		}
	}

	// Failed list is now empty, and retrying any bulk-cleared job is refused.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminJobsAPIPath+"?status=failed", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if page := decodeIsolation[httpapi.AdminJobsPage](t, body); len(page.Items) != 0 {
		t.Fatalf("failed list after clear-all = %+v, want empty", page.Items)
	}
	for _, clearedID := range []string{fail2.ID, fail3.ID} {
		hdrs := sameOriginHeaders(f.ti)
		hdrs["Idempotency-Key"] = uuid.NewString()
		resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobsAPIPath+"/"+clearedID+"/retry", nil, f.adminCookie, hdrs)
		assertAccountStatus(t, resp, body, http.StatusConflict, "job_not_retryable")
	}
	if gotRuns := runCount.Load(); gotRuns != 3 {
		t.Fatalf("refused retries executed jobs: runCount = %d, want 3", gotRuns)
	}

	// Calling clear-failed when no failed jobs remain returns cleared_count=0 cleanly.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, adminJobClearFailedAPIPath, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if again := decodeIsolation[httpapi.AdminClearFailedJobsResponse](t, body); again.ClearedCount != 0 || again.ClearedAt != nil {
		t.Fatalf("second clear-failed = %+v, want cleared_count=0 and nil cleared_at", again)
	}

	// Bob's per-User SSE stream never received any Admin clear event.
	folderResp, folderBody := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"name": "bob-clear-stream-fence",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, folderResp, folderBody, http.StatusCreated, "")
	for {
		ev, err := readAdminSSEEvent(bobReader)
		if err != nil {
			t.Fatalf("read bob user stream: %v", err)
		}
		if ev.Event == adminstream.EventJobUpdated && (strings.Contains(ev.Data, fail1.ID) || strings.Contains(ev.Data, fail2.ID) || strings.Contains(ev.Data, fail3.ID) || strings.Contains(ev.Data, "cleared_all_failed")) {
			t.Fatalf("per-User stream leaked Admin clear event: %+v", ev)
		}
		if ev.Event == "item.changed" {
			break
		}
	}

	// Verify audit entries: one admin.job_cleared for fail1, one admin.jobs_cleared with cleared_count=2.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAuditLogAPIPath+"?action=admin.job_cleared", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	clearedAudit := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(clearedAudit.Items) != 1 || clearedAudit.Items[0].TargetID == nil || *clearedAudit.Items[0].TargetID != fail1.ID {
		t.Fatalf("admin.job_cleared audit = %+v, want 1 entry targeting %s", clearedAudit.Items, fail1.ID)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminAuditLogAPIPath+"?action=admin.jobs_cleared", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	bulkAudit := decodeIsolation[httpapi.AdminAuditLogPage](t, body)
	if len(bulkAudit.Items) != 1 {
		t.Fatalf("admin.jobs_cleared audit count = %d, want 1 (%+v)", len(bulkAudit.Items), bulkAudit.Items)
	}
	var bulkMeta map[string]any
	if err := json.Unmarshal(bulkAudit.Items[0].Metadata, &bulkMeta); err != nil {
		t.Fatalf("decode bulk clear audit metadata: %v", err)
	}
	if bulkMeta["cleared_count"] != float64(2) {
		t.Fatalf("bulk clear audit cleared_count = %v, want 2", bulkMeta["cleared_count"])
	}
}

func TestAdminJobsClearedAtUpgradeExistingInstance(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	older := testutil.NewTestInstance(
		t,
		testutil.WithDataDir(dataDir),
		testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "admin_jobs_cleared_at")),
	)
	_, adminCookie := setupAdminHTTP(t, older, "admin-upgrade@example.test", "adminup", isolationPassword)

	// Seed a failed job in the pre-upgrade schema (before cleared_at exists).
	preFailedID := "job_01950000-0000-7000-8000-000000000001"
	nowStr := older.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000Z")
	if _, err := older.DB.Writer().ExecContext(
		t.Context(),
		`INSERT INTO jobs (id, workspace_id, pool, kind, payload_json, status, attempts, max_attempts, run_at, last_error, created_at, updated_at)
		 VALUES (?, NULL, 'io', 'test.pre_upgrade_failed', '{}', 'failed', 1, 1, ?, 'pre-upgrade failure', ?, ?)`,
		preFailedID, nowStr, nowStr, nowStr,
	); err != nil {
		t.Fatalf("insert pre-upgrade failed job: %v", err)
	}
	if err := older.Instance.Close(); err != nil {
		t.Fatalf("close older instance: %v", err)
	}

	// Re-open with full migrations applied.
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))

	// Pre-upgrade failed job is visible in Failed view with nil cleared_at.
	resp, body := doJSONReq(t, upgraded, http.MethodGet, adminJobsAPIPath+"?status=failed", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page := decodeIsolation[httpapi.AdminJobsPage](t, body)
	if len(page.Items) != 1 || page.Items[0].ID != preFailedID || page.Items[0].ClearedAt != nil {
		t.Fatalf("upgraded failed list = %+v, want [%s] with nil cleared_at", page.Items, preFailedID)
	}

	// Clearing the pre-upgrade failed job removes it from Failed view and blocks Retry.
	resp, body = doJSONReq(t, upgraded, http.MethodPost, adminJobsAPIPath+"/"+preFailedID+"/clear", nil, adminCookie, sameOriginHeaders(upgraded))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	cleared := decodeIsolation[httpapi.AdminJob](t, body)
	if cleared.ClearedAt == nil {
		t.Fatalf("expected non-nil cleared_at after clearing upgraded job: %+v", cleared)
	}

	resp, body = doJSONReq(t, upgraded, http.MethodGet, adminJobsAPIPath+"?status=failed", nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if afterPage := decodeIsolation[httpapi.AdminJobsPage](t, body); len(afterPage.Items) != 0 {
		t.Fatalf("expected 0 failed jobs after clearing upgraded job, got %+v", afterPage.Items)
	}

	resp, body = doJSONReq(t, upgraded, http.MethodPost, adminJobsAPIPath+"/"+preFailedID+"/retry", nil, adminCookie, sameOriginHeaders(upgraded))
	assertAccountStatus(t, resp, body, http.StatusConflict, "job_not_retryable")
}

func TestAdminJobsExportJSONAndCSV(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	wantCSVHeader := []string{
		"id", "kind", "queue", "status", "attempts", "max_attempts",
		"error_summary", "run_at", "created_at", "updated_at",
	}

	// 1. Authz and format validation (including check=true).
	for _, query := range []string{"?format=json", "?format=csv"} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+query, nil, nil, nil)
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

		resp, body = doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+query, nil, f.bobCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusForbidden, "admin_required")
	}
	for _, badQuery := range []string{"?format=xml", "?format=txt", "?format=json&format=csv", "?format=xml&check=true"} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+badQuery, nil, f.adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_format")
	}
	for _, checkQuery := range []string{"?format=json&check=true", "?format=csv&check=true", "?check=true"} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+checkQuery, nil, f.adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusNoContent, "")
		if len(body) != 0 {
			t.Fatalf("GET %s returned non-empty body %q", adminJobExportAPIPath+checkQuery, body)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("check Cache-Control = %q, want no-store", cc)
		}
		if xcto := resp.Header.Get("X-Content-Type-Options"); xcto != "nosniff" {
			t.Fatalf("check X-Content-Type-Options = %q, want nosniff", xcto)
		}
	}

	// 2. Empty export (with non-failed jobs present) yields valid empty JSON array and header-only CSV.
	for _, query := range []string{"", "?format=json"} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+query, nil, f.adminCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		if ct := resp.Header.Get("Content-Type"); ct != "application/json; charset=utf-8" {
			t.Fatalf("empty JSON Content-Type = %q", ct)
		}
		if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename="outpost-failed-jobs.json"` {
			t.Fatalf("empty JSON Content-Disposition = %q", cd)
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("empty JSON Cache-Control = %q", cc)
		}
		if xcto := resp.Header.Get("X-Content-Type-Options"); xcto != "nosniff" {
			t.Fatalf("empty JSON X-Content-Type-Options = %q", xcto)
		}
		var empty []httpapi.AdminJob
		if err := json.Unmarshal(body, &empty); err != nil || len(empty) != 0 {
			t.Fatalf("empty JSON export = %q, err=%v", body, err)
		}
	}

	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+"?format=csv", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if ct := resp.Header.Get("Content-Type"); ct != "text/csv; charset=utf-8" {
		t.Fatalf("empty CSV Content-Type = %q", ct)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd != `attachment; filename="outpost-failed-jobs.csv"` {
		t.Fatalf("empty CSV Content-Disposition = %q", cd)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("empty CSV Cache-Control = %q", cc)
	}
	if xcto := resp.Header.Get("X-Content-Type-Options"); xcto != "nosniff" {
		t.Fatalf("empty CSV X-Content-Type-Options = %q", xcto)
	}
	emptyCSV, err := csv.NewReader(bytes.NewReader(body)).ReadAll()
	if err != nil || len(emptyCSV) != 1 || !slices.Equal(emptyCSV[0], wantCSVHeader) {
		t.Fatalf("empty CSV export = %v, err=%v", emptyCSV, err)
	}

	// 3. Seed uncleared failed jobs (including redacted secrets, formula-like kinds,
	// CSV special chars, and nil error_summary) alongside cleared, queued, succeeded,
	// and cancelled jobs.
	baseTime := f.ti.Clock.Now().UTC().Add(-2 * time.Hour)
	insertJob := func(jobID, workspaceID string, pool jobs.Pool, kind, status, payload, lastErr, clearedAt string, updatedAt time.Time) error {
		ts := db.FormatTime(updatedAt)
		var wsID, errVal, clearedVal any
		if workspaceID != "" {
			wsID = workspaceID
		}
		if lastErr != "" {
			errVal = lastErr
		}
		if clearedAt != "" {
			clearedVal = clearedAt
		}
		_, err := f.ti.DB.Writer().ExecContext(
			t.Context(),
			`INSERT INTO jobs (id, workspace_id, pool, kind, payload_json, status, attempts, max_attempts, run_at, last_error, cleared_at, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, 2, 3, ?, ?, ?, ?, ?)`,
			jobID, wsID, string(pool), kind, payload, status, ts, errVal, clearedVal, ts, ts,
		)
		return err
	}

	secretJobID := id.MustNew(id.PrefixJob)
	formulaJobID := id.MustNew(id.PrefixJob)
	spaceFormulaJobID := id.MustNew(id.PrefixJob)
	nilErrJobID := id.MustNew(id.PrefixJob)
	clearedJobID := id.MustNew(id.PrefixJob)
	succeededJobID := id.MustNew(id.PrefixJob)
	cancelledJobID := id.MustNew(id.PrefixJob)

	for _, seed := range []struct {
		id          string
		workspaceID string
		pool        jobs.Pool
		kind        string
		status      string
		payload     string
		lastErr     string
		clearedAt   string
		updatedAt   time.Time
	}{
		{
			id:          secretJobID,
			workspaceID: f.alice.WorkspaceID,
			pool:        jobs.PoolIO,
			kind:        "mail.sync",
			status:      "failed",
			payload:     `{"secret_payload":"export-secret-payload-991","user":"alice@secret-export.invalid"}`,
			lastErr:     `dial tcp: lookup imap.export-secret.invalid: auth failed password=export-pw-777 token=tok_export888 on /var/lib/outpost/users/alice/Files/budget.pdf`,
			updatedAt:   baseTime.Add(10 * time.Second),
		},
		{
			id:        formulaJobID,
			pool:      jobs.PoolMaintenance,
			kind:      `=cmd|' /C calc'!A0,"quoted",comma`,
			status:    "failed",
			payload:   `{}`,
			lastErr:   "job lease expired after max attempts",
			updatedAt: baseTime.Add(20 * time.Second),
		},
		{
			id:        spaceFormulaJobID,
			pool:      jobs.PoolIO,
			kind:      "  +SUM(A1:A2)",
			status:    "failed",
			payload:   `{}`,
			lastErr:   "jobs: cancelled",
			updatedAt: baseTime.Add(30 * time.Second),
		},
		{
			id:        nilErrJobID,
			pool:      jobs.PoolMaintenance,
			kind:      "maintenance.prune_audit_logs",
			status:    "failed",
			payload:   `{}`,
			lastErr:   "",
			updatedAt: baseTime.Add(40 * time.Second),
		},
		{
			id:        clearedJobID,
			pool:      jobs.PoolIO,
			kind:      "mail.sync",
			status:    "failed",
			payload:   `{}`,
			lastErr:   "cleared failure",
			clearedAt: db.FormatTime(baseTime.Add(45 * time.Second)),
			updatedAt: baseTime.Add(45 * time.Second),
		},
		{
			id:        succeededJobID,
			pool:      jobs.PoolIO,
			kind:      "mail.sync",
			status:    "succeeded",
			payload:   `{}`,
			updatedAt: baseTime.Add(50 * time.Second),
		},
		{
			id:        cancelledJobID,
			pool:      jobs.PoolMaintenance,
			kind:      "search.reindex",
			status:    "cancelled",
			payload:   `{}`,
			updatedAt: baseTime.Add(60 * time.Second),
		},
	} {
		if err := insertJob(seed.id, seed.workspaceID, seed.pool, seed.kind, seed.status, seed.payload, seed.lastErr, seed.clearedAt, seed.updatedAt); err != nil {
			t.Fatalf("seed job %s: %v", seed.id, err)
		}
	}

	// Fetch the Admin list for status=failed to verify export matches the exact redacted shape.
	resp, listBody := doJSONReq(t, f.ti, http.MethodGet, adminJobsAPIPath+"?status=failed", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, listBody, http.StatusOK, "")
	failedList := decodeIsolation[httpapi.AdminJobsPage](t, listBody)
	if len(failedList.Items) != 4 {
		t.Fatalf("failed list count = %d, want 4", len(failedList.Items))
	}

	// Verify JSON export matches the redacted Admin job list exactly and leaks no secrets or cleared/non-failed jobs.
	resp, jsonBody := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+"?format=json", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, jsonBody, http.StatusOK, "")
	for _, forbidden := range []string{
		"export-secret-payload-991", "export-pw-777", "tok_export888",
		"imap.export-secret.invalid", "alice@secret-export.invalid", "budget.pdf",
		f.alice.WorkspaceID, `"workspace_id"`, `"payload"`, `"payload_json"`, `"dedupe_key"`, `"lease_owner"`,
		clearedJobID, succeededJobID, cancelledJobID,
	} {
		if strings.Contains(string(jsonBody), forbidden) {
			t.Fatalf("JSON export leaked/included forbidden string %q: %s", forbidden, jsonBody)
		}
	}
	var exportedJSON []httpapi.AdminJob
	if err := json.Unmarshal(jsonBody, &exportedJSON); err != nil {
		t.Fatalf("unmarshal JSON export: %v\nbody=%s", err, jsonBody)
	}
	if len(exportedJSON) != len(failedList.Items) {
		t.Fatalf("JSON export count = %d, want %d", len(exportedJSON), len(failedList.Items))
	}
	for i := range exportedJSON {
		got := exportedJSON[i]
		want := failedList.Items[i]
		if got.ID != want.ID || got.Kind != want.Kind || got.Queue != want.Queue || got.Status != want.Status ||
			got.Attempts != want.Attempts || got.MaxAttempts != want.MaxAttempts ||
			!got.RunAt.Equal(want.RunAt) || !got.CreatedAt.Equal(want.CreatedAt) || !got.UpdatedAt.Equal(want.UpdatedAt) {
			t.Fatalf("JSON export[%d] = %+v, want %+v", i, got, want)
		}
		if (got.ErrorSummary == nil) != (want.ErrorSummary == nil) ||
			(got.ErrorSummary != nil && *got.ErrorSummary != *want.ErrorSummary) {
			t.Fatalf("JSON export[%d].ErrorSummary = %v, want %v", i, got.ErrorSummary, want.ErrorSummary)
		}
	}

	// Verify CSV export matches all rows, neutralizes formula injection, quotes properly, and leaks nothing.
	resp, csvBody := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+"?format=csv", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, csvBody, http.StatusOK, "")
	for _, forbidden := range []string{
		"export-secret-payload-991", "export-pw-777", "tok_export888",
		"imap.export-secret.invalid", "alice@secret-export.invalid", "budget.pdf",
		f.alice.WorkspaceID, clearedJobID, succeededJobID, cancelledJobID,
	} {
		if strings.Contains(string(csvBody), forbidden) {
			t.Fatalf("CSV export leaked/included forbidden string %q: %s", forbidden, csvBody)
		}
	}
	csvRows, err := csv.NewReader(bytes.NewReader(csvBody)).ReadAll()
	if err != nil {
		t.Fatalf("parse CSV export: %v\nbody=%s", err, csvBody)
	}
	if len(csvRows) != len(failedList.Items)+1 || !slices.Equal(csvRows[0], wantCSVHeader) {
		t.Fatalf("CSV header/len = %v (%d), want %v (%d)", csvRows[0], len(csvRows), wantCSVHeader, len(failedList.Items)+1)
	}
	csvByID := make(map[string][]string, len(csvRows)-1)
	for i, want := range failedList.Items {
		row := csvRows[i+1]
		if row[0] != want.ID || row[2] != want.Queue || row[3] != want.Status || row[4] != "2" || row[5] != "3" {
			t.Fatalf("CSV row %d = %v, want ID=%s queue=%s status=%s", i, row, want.ID, want.Queue, want.Status)
		}
		wantErr := ""
		if want.ErrorSummary != nil {
			wantErr = *want.ErrorSummary
		}
		if row[6] != wantErr {
			t.Fatalf("CSV row %d error_summary = %q, want %q", i, row[6], wantErr)
		}
		csvByID[row[0]] = row
	}
	if got := csvByID[formulaJobID][1]; got != `'=cmd|' /C calc'!A0,"quoted",comma` {
		t.Fatalf("CSV formula kind = %q, want apostrophe-prefixed", got)
	}
	if got := csvByID[spaceFormulaJobID][1]; got != "'  +SUM(A1:A2)" {
		t.Fatalf("CSV leading-space formula kind = %q, want apostrophe-prefixed", got)
	}
	if got := csvByID[nilErrJobID][6]; got != "" {
		t.Fatalf("CSV nil error_summary = %q, want empty", got)
	}

	// 4. Multi-batch streaming export (> 200 rows, including duplicate updated_at
	// timestamps to exercise the (updated_at, id) keyset tie-breaker) streams every
	// uncleared failed job without truncation or duplicates.
	const seededExtra = 235
	batchTime := baseTime.Add(-time.Hour)
	tx, err := f.ti.DB.Writer().BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatalf("begin seed tx: %v", err)
	}
	for i := range seededExtra {
		pool := jobs.PoolIO
		if i%2 == 1 {
			pool = jobs.PoolMaintenance
		}
		// Group every 5 jobs under the same timestamp to verify tie-breaking by id.
		ts := db.FormatTime(batchTime.Add(time.Duration(i/5) * time.Second))
		if _, err := tx.ExecContext(
			t.Context(),
			`INSERT INTO jobs (id, workspace_id, pool, kind, payload_json, status, attempts, max_attempts, run_at, last_error, created_at, updated_at)
			 VALUES (?, NULL, ?, 'test.batch_export', '{}', 'failed', 1, 1, ?, 'batch failure', ?, ?)`,
			id.MustNew(id.PrefixJob), string(pool), ts, ts, ts,
		); err != nil {
			_ = tx.Rollback()
			t.Fatalf("seed batch job %d: %v", i, err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit batch seed tx: %v", err)
	}

	wantTotal := 4 + seededExtra

	resp, batchJSONBody := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+"?format=json", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, batchJSONBody, http.StatusOK, "")
	var batchJSON []httpapi.AdminJob
	if err := json.Unmarshal(batchJSONBody, &batchJSON); err != nil {
		t.Fatalf("unmarshal multi-batch JSON export: %v", err)
	}
	if len(batchJSON) != wantTotal {
		t.Fatalf("multi-batch JSON export count = %d, want %d", len(batchJSON), wantTotal)
	}
	seenIDs := make(map[string]struct{}, len(batchJSON))
	for i, item := range batchJSON {
		if _, dup := seenIDs[item.ID]; dup {
			t.Fatalf("duplicate job %s in multi-batch JSON export", item.ID)
		}
		seenIDs[item.ID] = struct{}{}
		if item.Status != "failed" || item.ClearedAt != nil {
			t.Fatalf("unexpected non-uncleared-failed job in export: %+v", item)
		}
		if i > 0 {
			prev := batchJSON[i-1]
			if item.UpdatedAt.After(prev.UpdatedAt) || (item.UpdatedAt.Equal(prev.UpdatedAt) && item.ID > prev.ID) {
				t.Fatalf("multi-batch JSON export out of order at %d: prev=(%s,%s) cur=(%s,%s)", i, prev.UpdatedAt, prev.ID, item.UpdatedAt, item.ID)
			}
		}
	}

	resp, batchCSVBody := doJSONReq(t, f.ti, http.MethodGet, adminJobExportAPIPath+"?format=csv", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, batchCSVBody, http.StatusOK, "")
	batchCSV, err := csv.NewReader(bytes.NewReader(batchCSVBody)).ReadAll()
	if err != nil {
		t.Fatalf("parse multi-batch CSV export: %v", err)
	}
	if len(batchCSV) != wantTotal+1 {
		t.Fatalf("multi-batch CSV row count = %d, want %d", len(batchCSV), wantTotal+1)
	}
	for i, item := range batchJSON {
		if batchCSV[i+1][0] != item.ID {
			t.Fatalf("multi-batch CSV row %d ID = %s, want %s", i, batchCSV[i+1][0], item.ID)
		}
	}
}
