package settings_test

import (
	"net"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/settings"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func configureFakeSMTP(t *testing.T, ti *testutil.TestInstance, adminCookie *http.Cookie, host string, port int, security, username, password string) {
	t.Helper()
	payload := map[string]any{
		"host":         host,
		"port":         port,
		"security":     security,
		"from_address": "outpost@example.test",
		"username":     username,
		"password":     password,
	}
	res, body := apiclient.DoJSON(t, ti, http.MethodPatch, adminSMTPPath, payload, adminCookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, res, body, http.StatusOK, "")
}

func storageWarningThresholdsInDB(t *testing.T, ti *testutil.TestInstance, workspaceID string) []int {
	t.Helper()
	rows, err := ti.DB.Reader().QueryContext(
		t.Context(),
		"SELECT threshold_percent FROM storage_warnings WHERE workspace_id = ? ORDER BY threshold_percent",
		workspaceID,
	)
	if err != nil {
		t.Fatalf("query storage_warnings: %v", err)
	}
	defer rows.Close()
	var out []int
	for rows.Next() {
		var pct int
		if err := rows.Scan(&pct); err != nil {
			t.Fatalf("scan storage_warnings: %v", err)
		}
		out = append(out, pct)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate storage_warnings: %v", err)
	}
	return out
}

func storageWarningJobCountInDB(t *testing.T, ti *testutil.TestInstance, workspaceID string) int {
	t.Helper()
	var count int
	if err := ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT COUNT(*) FROM jobs WHERE workspace_id = ? AND kind = ?",
		workspaceID,
		settings.JobKindStorageWarningEmail,
	).Scan(&count); err != nil {
		t.Fatalf("count storage warning jobs: %v", err)
	}
	return count
}

func latestStorageWarningJobState(t *testing.T, ti *testutil.TestInstance, workspaceID string) (status string, attempts int) {
	t.Helper()
	if err := ti.DB.Reader().QueryRowContext(
		t.Context(),
		"SELECT status, attempts FROM jobs WHERE workspace_id = ? AND kind = ? ORDER BY created_at DESC, id DESC LIMIT 1",
		workspaceID,
		settings.JobKindStorageWarningEmail,
	).Scan(&status, &attempts); err != nil {
		t.Fatalf("query latest storage warning job: %v", err)
	}
	return status, attempts
}

// assertIndividualMessages checks that batch contains exactly one individual
// email per expected recipient (no cross-recipient To: exposure), every body
// includes mustContain, and none leaks any forbidden substring.
func assertIndividualMessages(t *testing.T, batch []fakemail.SMTPMessage, wantRecipients []string, mustContain []string, forbidden []string) {
	t.Helper()
	if len(batch) != len(wantRecipients) {
		t.Fatalf("got %d SMTP messages, want %d", len(batch), len(wantRecipients))
	}
	gotRecipients := make([]string, 0, len(batch))
	for i, msg := range batch {
		if len(msg.To) != 1 {
			t.Fatalf("message %d exposed multiple recipients in To: %v", i, msg.To)
		}
		gotRecipients = append(gotRecipients, msg.To[0])
		data := string(msg.Data)
		for _, want := range mustContain {
			if !strings.Contains(data, want) {
				t.Fatalf("message %d to %s missing %q:\n%s", i, msg.To[0], want, data)
			}
		}
		for _, bad := range forbidden {
			if strings.Contains(data, bad) {
				t.Fatalf("message %d to %s leaked %q:\n%s", i, msg.To[0], bad, data)
			}
		}
	}
	wantSorted := append([]string(nil), wantRecipients...)
	slices.Sort(gotRecipients)
	slices.Sort(wantSorted)
	if !slices.Equal(gotRecipients, wantSorted) {
		t.Fatalf("recipients = %v, want %v", gotRecipients, wantSorted)
	}
}

func trashAndPurgeByName(t *testing.T, f settingsFixture, parentID string, names ...string) {
	t.Helper()
	headers := apiclient.SameOriginHeaders(f.TI)
	items := listDrive(t, f.TI, f.AliceCookie, "?parent_id="+parentID).Items
	for _, name := range names {
		item := driveItemNamed(t, items, name)
		res, body := apiclient.DoJSON(t, f.TI, http.MethodPost, driveTrashPath, trashSelection(item.ID), f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, body, http.StatusNoContent, "")
		res, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, driveTrashPath+"/"+item.ID, nil, f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, body, http.StatusNoContent, "")
	}
}

func TestStorageWarningEmailsSentOncePerCrossingAndClearedOnDrop(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames:       []string{"smtp.example.test"},
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	const (
		smtpUser = "relay@example.test"
		smtpPass = "storage-warning-smtp-secret"
	)
	if _, err := fake.AddAccount(smtpUser, smtpPass); err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	f := newSettingsFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "smtp.example.test")))
	createOrdinaryDriveFolders(t, f)

	// Add a second active Admin so we verify Alice and every active Admin each
	// receive one individual email per crossing, while Bob does not.
	admin2 := f.CreateUser(t, "admin2")
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, adminUserPath+"/"+admin2.ID,
		map[string]any{"is_admin": true}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	wantRecipients := []string{f.Alice.Email, f.Admin.Email, admin2.Email}

	configureFakeSMTP(t, f.TI, f.AdminCookie, "smtp.example.test", 587, "starttls", smtpUser, smtpPass)

	// Set Alice's threshold to 20 bytes: 85% mark = 17 bytes, 100% mark = 20 bytes.
	aliceThresholdPath := adminUserPath + "/" + f.Alice.ID + "/storage/usage"
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, aliceThresholdPath,
		map[string]int64{"threshold_bytes": 20}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	headers := apiclient.SameOriginHeaders(f.TI)

	upload := func(name, content string) {
		t.Helper()
		res, raw := uploadBytes(t, f.TI, uploadURL(files.ID, name, ""), []byte(content), f.AliceCookie, headers)
		apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	}

	// 1. Below 85% (16/20 = 80%): no warning recorded or sent.
	upload("secret-base-file.txt", "0123456789abcdef")
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); len(got) != 0 {
		t.Fatalf("warnings below 85%% = %v, want empty", got)
	}
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 0 {
		t.Fatalf("warning jobs below 85%% = %d, want 0", got)
	}

	// 2. Cross 85% (17/20 = 85%): one individual email each to Alice + both Admins, no private filenames.
	upload("secret-crossing-85.txt", "a")
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); !slices.Equal(got, []int{85}) {
		t.Fatalf("warnings after crossing 85%% = %v, want [85]", got)
	}
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 1 {
		t.Fatalf("warning jobs after crossing 85%% = %d, want 1", got)
	}
	msgs, err := fake.WaitSMTPMessages(t.Context(), 3)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs, wantRecipients,
		[]string{"85%", "Uploads are not blocked"},
		[]string{"secret-base-file.txt", "secret-crossing-85.txt"},
	)

	// 3. Stay between 85% and 100% (19/20 = 95%): upload succeeds, no repeat email.
	upload("stay-in-warning.txt", "bc")
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 1 {
		t.Fatalf("warning jobs while staying at 95%% = %d, want 1", got)
	}
	if len(fake.SMTPMessages()) != 3 {
		t.Fatalf("SMTP messages while staying at 95%% = %d, want 3", len(fake.SMTPMessages()))
	}

	// 4. Cross 100% (20/20 = 100%): upload succeeds, one 100% email per recipient.
	upload("cross-100.txt", "d")
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); !slices.Equal(got, []int{85, 100}) {
		t.Fatalf("warnings after crossing 100%% = %v, want [85 100]", got)
	}
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 2 {
		t.Fatalf("warning jobs after crossing 100%% = %d, want 2", got)
	}
	msgs, err = fake.WaitSMTPMessages(t.Context(), 6)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[3:], wantRecipients,
		[]string{"100%", "Uploads are not blocked"},
		[]string{"cross-100.txt"},
	)

	// 5. Stay above 100% (22/20 = 110%): upload is never blocked, no repeat email.
	upload("over-100.txt", "ef")
	if usage := getStorageUsage(t, f, myUsagePath, f.AliceCookie); usage.TotalBytes != 22 || usage.Status != "exceeded" {
		t.Fatalf("usage above 100%% = %+v", usage)
	}
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 2 {
		t.Fatalf("warning jobs while staying at 110%% = %d, want 2", got)
	}

	// 6. Drop below 100% while staying >= 85% (purge 3 bytes -> 19/20 = 95%):
	//    100% is cleared, 85% stays recorded, no email is sent.
	trashAndPurgeByName(t, f, files.ID, "cross-100.txt", "over-100.txt")
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); !slices.Equal(got, []int{85}) {
		t.Fatalf("warnings after dropping to 95%% = %v, want [85]", got)
	}
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 2 {
		t.Fatalf("warning jobs after dropping to 95%% = %d, want 2", got)
	}

	// 7. Re-cross 100% (upload 1 byte -> 20/20 = 100%): sends a second 100% email (no duplicate 85%).
	upload("recross-100.txt", "g")
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 3 {
		t.Fatalf("warning jobs after re-crossing 100%% = %d, want 3", got)
	}
	msgs, err = fake.WaitSMTPMessages(t.Context(), 9)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[6:], wantRecipients, []string{"100%"}, nil)

	// 8. Drop below 85% (purge 16 bytes -> 4/20 = 20%): both 85% and 100% are cleared.
	trashAndPurgeByName(t, f, files.ID, "secret-base-file.txt")
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); len(got) != 0 {
		t.Fatalf("warnings after dropping below 85%% = %v, want empty", got)
	}

	// 9. Re-cross 85% (upload 13 bytes -> 17/20 = 85%): sends a second 85% email.
	upload("recross-85.txt", "0123456789abc")
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 4 {
		t.Fatalf("warning jobs after re-crossing 85%% = %d, want 4", got)
	}
	msgs, err = fake.WaitSMTPMessages(t.Context(), 12)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[9:], wantRecipients, []string{"85%"}, nil)

	// 10. Re-cross 100% (upload 4 bytes -> 21/20 = 105%): sends another 100% email.
	upload("recross-100-again.txt", "wxyz")
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 5 {
		t.Fatalf("warning jobs after second full climb = %d, want 5", got)
	}
	msgs, err = fake.WaitSMTPMessages(t.Context(), 15)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[12:], wantRecipients, []string{"100%"}, nil)
}

func TestStorageWarningsWithoutSMTPKeepBannersAndNeverBlockUploads(t *testing.T) {
	t.Parallel()

	f := newSettingsFixture(t)
	createOrdinaryDriveFolders(t, f)

	aliceThresholdPath := adminUserPath + "/" + f.Alice.ID + "/storage/usage"
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, aliceThresholdPath,
		map[string]int64{"threshold_bytes": 20}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	headers := apiclient.SameOriginHeaders(f.TI)

	// Cross 85% with no SMTP configured: banner state updates, no email job queued.
	res, raw = uploadBytes(t, f.TI, uploadURL(files.ID, "warn.txt", ""), []byte("0123456789abcdefg"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	if u := getStorageUsage(t, f, myUsagePath, f.AliceCookie); u.TotalBytes != 17 || u.Status != "warning" {
		t.Fatalf("usage at 85%% without SMTP = %+v", u)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, adminUsagePath, nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if inst := apiclient.Decode[settings.InstanceStorageUsage](t, raw); inst.WarningWorkspaces != 1 || inst.ExceededWorkspaces != 0 {
		t.Fatalf("admin usage at 85%% without SMTP = %+v", inst)
	}
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 0 {
		t.Fatalf("expected 0 warning email jobs without SMTP, got %d", got)
	}

	// Cross 100% and keep uploading: uploads are never blocked, banner shows exceeded.
	res, raw = uploadBytes(t, f.TI, uploadURL(files.ID, "over.txt", ""), []byte("abcd"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	if u := getStorageUsage(t, f, myUsagePath, f.AliceCookie); u.TotalBytes != 21 || u.Status != "exceeded" {
		t.Fatalf("usage over 100%% without SMTP = %+v", u)
	}
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodGet, adminUsagePath, nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if inst := apiclient.Decode[settings.InstanceStorageUsage](t, raw); inst.WarningWorkspaces != 0 || inst.ExceededWorkspaces != 1 {
		t.Fatalf("admin usage over 100%% without SMTP = %+v", inst)
	}
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 0 {
		t.Fatalf("expected 0 warning email jobs without SMTP at 100%%, got %d", got)
	}
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); !slices.Equal(got, []int{85, 100}) {
		t.Fatalf("recorded warnings without SMTP = %v, want [85 100]", got)
	}

	// Dropping back clears recorded warnings.
	trashAndPurgeByName(t, f, files.ID, "warn.txt")
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); len(got) != 0 {
		t.Fatalf("warnings after drop without SMTP = %v, want empty", got)
	}
}

func TestStorageWarningsSingleJumpSlowSMTPRestartAndThresholdUpdates(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatalf("split plain addr: %v", err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	f := newSettingsFixture(t)
	createOrdinaryDriveFolders(t, f)
	configureFakeSMTP(t, f.TI, f.AdminCookie, plainHost, plainPort, "local_bridge", "", "")

	// Set Instance default threshold to 20 bytes.
	defaultThresholdPath := "/api/v1/admin/settings/storage/threshold"
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, defaultThresholdPath,
		map[string]int64{"threshold_bytes": 20}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	headers := apiclient.SameOriginHeaders(f.TI)

	// 1. Hold SMTP DATA so delivery pauses; upload crossing straight from 0% to 105%
	//    must still return 201 Created immediately without blocking on SMTP, and
	//    must queue one 100% crossing job (not both 85% and 100%).
	entered, release := fake.HoldNextSMTPData()
	defer release()

	res, raw = uploadBytes(t, f.TI, uploadURL(files.ID, "big.txt", ""), []byte("0123456789abcdefghijk"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")

	select {
	case <-entered:
	case <-t.Context().Done():
		t.Fatal("timed out waiting for background storage warning job to reach SMTP DATA")
	}
	release()

	msgs, err := fake.WaitSMTPMessages(t.Context(), 2)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs, []string{f.Alice.Email, f.Admin.Email}, []string{"100%"}, nil)
	if got := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID); got != 1 {
		t.Fatalf("warning jobs after direct jump to 105%% = %d, want 1", got)
	}
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); !slices.Equal(got, []int{85, 100}) {
		t.Fatalf("warnings after direct jump to 105%% = %v, want [85 100]", got)
	}

	// 2. Raising default threshold to 100 bytes clears Alice's warnings (21/100 = 21%);
	//    lowering it back to 24 bytes (21/24 = 87.5%) triggers a fresh 85% warning.
	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, defaultThresholdPath,
		map[string]int64{"threshold_bytes": 100}, f.AdminCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if got := storageWarningThresholdsInDB(t, f.TI, f.Alice.WorkspaceID); len(got) != 0 {
		t.Fatalf("warnings after raising default threshold = %v, want empty", got)
	}

	res, raw = apiclient.DoJSON(t, f.TI, http.MethodPatch, defaultThresholdPath,
		map[string]int64{"threshold_bytes": 24}, f.AdminCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	msgs, err = fake.WaitSMTPMessages(t.Context(), 4)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[2:], []string{f.Alice.Email, f.Admin.Email}, []string{"85%"}, nil)

	// 3. Admin's own Workspace crossing 85% deduplicates recipient (Admin emailed once).
	adminRoot := f.TI.WorkspaceStoragePath(t, f.Admin.WorkspaceID)
	apiclient.WriteFixtureFile(t, filepath.Join(adminRoot, "Files", "admin-file.txt"), []byte("0123456789abcdefghijk"))
	msgs, err = fake.WaitSMTPMessages(t.Context(), 5)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[4:], []string{f.Admin.Email}, []string{"85%"}, nil)

	// 4. Warning state survives Instance restart: neither startup nor uploading 1
	//    more byte while Alice stays at 22/24 (91.6%) queues or sends a duplicate.
	jobsBefore := storageWarningJobCountInDB(t, f.TI, f.Alice.WorkspaceID)
	msgsBefore := len(fake.SMTPMessages())
	if err := f.TI.Instance.Close(); err != nil {
		t.Fatalf("close instance: %v", err)
	}
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	aliceCookie := apiclient.Login(t, restarted, f.Alice.Email, testPassword)
	restartHeaders := apiclient.SameOriginHeaders(restarted)
	restartedFiles := driveItemNamed(t, listDrive(t, restarted, aliceCookie, "").Items, "Files")

	if jobsAtStartup := storageWarningJobCountInDB(t, restarted, f.Alice.WorkspaceID); jobsAtStartup != jobsBefore {
		t.Fatalf("unexpected warning job queued on restart: before=%d after=%d", jobsBefore, jobsAtStartup)
	}
	res, raw = uploadBytes(t, restarted, uploadURL(restartedFiles.ID, "after-restart.txt", ""), []byte("z"), aliceCookie, restartHeaders)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")
	if jobsAfter := storageWarningJobCountInDB(t, restarted, f.Alice.WorkspaceID); jobsAfter != jobsBefore {
		t.Fatalf("expected no duplicate warning job after restart: before=%d after=%d", jobsBefore, jobsAfter)
	}
	if len(fake.SMTPMessages()) != msgsBefore {
		t.Fatalf("expected no duplicate SMTP messages after restart: before=%d after=%d", msgsBefore, len(fake.SMTPMessages()))
	}
}

func TestStorageWarningsIsolateRecipientFailuresAndRetryWithoutDuplicates(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		EnablePlain:     true,
		SMTPAllowNoAuth: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	plainHost, plainPortRaw, err := net.SplitHostPort(fake.SMTPPlainAddr())
	if err != nil {
		t.Fatalf("split plain addr: %v", err)
	}
	plainPort, _ := strconv.Atoi(plainPortRaw)

	f := newSettingsFixture(t, testutil.WithJobBaseBackoff(time.Second))
	createOrdinaryDriveFolders(t, f)
	configureFakeSMTP(t, f.TI, f.AdminCookie, plainHost, plainPort, "local_bridge", "", "")

	aliceThresholdPath := adminUserPath + "/" + f.Alice.ID + "/storage/usage"
	res, raw := apiclient.DoJSON(t, f.TI, http.MethodPatch, aliceThresholdPath,
		map[string]int64{"threshold_bytes": 20}, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	headers := apiclient.SameOriginHeaders(f.TI)

	// 1. Permanent 550 refusal on the first recipient (Alice) still delivers to Admin.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "mailbox unavailable"})
	res, raw = uploadBytes(t, f.TI, uploadURL(files.ID, "warn.txt", ""), []byte("0123456789abcdefg"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")

	msgs, err := fake.WaitSMTPMessages(t.Context(), 1)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs, []string{f.Admin.Email}, []string{"85%"}, nil)
	eventuallyDrive(t, "permanent recipient refusal marks job failed without retries", func() bool {
		status, attempts := latestStorageWarningJobState(t, f.TI, f.Alice.WorkspaceID)
		return status == "failed" && attempts == 1
	})

	// 2. Temporary 451 failure on the first recipient (Alice) delivers to Admin on
	//    attempt 1, then retries and delivers to Alice without duplicating Admin.
	fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 451, Message: "try again later"})
	res, raw = uploadBytes(t, f.TI, uploadURL(files.ID, "exceed.txt", ""), []byte("abcd"), f.AliceCookie, headers)
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")

	// Admin gets the 100% message on attempt 1 while Alice waits for retry.
	msgs, err = fake.WaitSMTPMessages(t.Context(), 2)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[1:], []string{f.Admin.Email}, []string{"100%"}, nil)
	eventuallyDrive(t, "temporary failure requeues job for retry", func() bool {
		status, attempts := latestStorageWarningJobState(t, f.TI, f.Alice.WorkspaceID)
		return status == "queued" && attempts == 1
	})

	f.TI.Clock.Advance(time.Minute)
	msgs, err = fake.WaitSMTPMessages(t.Context(), 3)
	if err != nil {
		t.Fatal(err)
	}
	assertIndividualMessages(t, msgs[2:], []string{f.Alice.Email}, []string{"100%"}, nil)
	eventuallyDrive(t, "retry succeeds without duplicating already-delivered recipient", func() bool {
		status, _ := latestStorageWarningJobState(t, f.TI, f.Alice.WorkspaceID)
		return status == "succeeded"
	})
	if len(fake.SMTPMessages()) != 3 {
		t.Fatalf("expected 3 total SMTP messages (no duplicate for Admin on retry), got %d", len(fake.SMTPMessages()))
	}
}

func TestStorageWarningsUpgradeMigration(t *testing.T) {
	t.Parallel()

	previous := testutil.MigrationsBefore(t, "storage_warnings")
	f := newSettingsFixture(t, testutil.WithMigrationsFS(previous))
	createOrdinaryDriveFolders(t, f)
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")
	res, raw := uploadBytes(t, f.TI, uploadURL(files.ID, "pre-upgrade.txt", ""), []byte("0123456789abcdefg"), f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")

	if err := f.TI.Instance.Close(); err != nil {
		t.Fatalf("close pre-upgrade instance: %v", err)
	}
	upgraded := testutil.NewTestInstance(t, testutil.WithDataDir(f.TI.DataDir))
	adminCookie := apiclient.Login(t, upgraded, f.Admin.Email, testPassword)
	apiclient.StepUp(t, upgraded, adminCookie, testPassword)

	aliceThresholdPath := adminUserPath + "/" + f.Alice.ID + "/storage/usage"
	res, raw = apiclient.DoJSON(t, upgraded, http.MethodPatch, aliceThresholdPath,
		map[string]int64{"threshold_bytes": 20}, adminCookie, apiclient.SameOriginHeaders(upgraded))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	if got := storageWarningThresholdsInDB(t, upgraded, f.Alice.WorkspaceID); !slices.Equal(got, []int{85}) {
		t.Fatalf("warnings after upgrade and setting threshold = %v, want [85]", got)
	}
}
