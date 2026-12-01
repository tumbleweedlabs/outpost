package app_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

type mailDriveSaveResult struct {
	Items []drive.Item `json:"items"`
}

func mailPartSaveToDrivePath(msgID, partID string) string {
	return mailMessagesPath + "/" + msgID + "/parts/" + partID + "/save-to-drive"
}

func mailAttachmentsSaveToDrivePath(msgID string) string {
	return mailMessagesPath + "/" + msgID + "/attachments/save-to-drive"
}

// seedMailWithAttachments stores raw as a synced message in the Workspace of
// the user owning f.aliceCookie, with its attachments list filled in, and
// returns the message ID and its attachments.
func seedMailWithAttachments(t *testing.T, f isolationFixture, raw []byte, subject string) (string, []mail.MailAttachmentMeta) {
	t.Helper()
	msgID := seedAliceRawMailMessage(t, f, raw, subject, false)
	parsed, err := mail.ParseMIME(raw)
	if err != nil {
		t.Fatal(err)
	}
	atts, err := json.Marshal(parsed.Attachments)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET attachments_json = ?, has_attachments = 1 WHERE id = ?`, string(atts), msgID); err != nil {
		t.Fatalf("set attachments: %v", err)
	}
	return msgID, parsed.Attachments
}

func saveToDrive(t *testing.T, f isolationFixture, path, folderID, key string, wantStatus int, wantCode string) []drive.Item {
	t.Helper()
	headers := sameOriginHeaders(f.ti)
	if key != "" {
		headers["Idempotency-Key"] = key
	}
	body := map[string]string{}
	if folderID != "" {
		body["folder_id"] = folderID
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, path, body, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusCreated {
		return nil
	}
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("Cache-Control = %q", resp.Header.Get("Cache-Control"))
	}
	return decodeIsolation[mailDriveSaveResult](t, raw).Items
}

func assertSavedDriveBytes(t *testing.T, f isolationFixture, item drive.Item, want []byte) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, itemDownloadPath(item.ID), nil, f.aliceCookie, nil)
	if resp.StatusCode != http.StatusOK || !bytes.Equal(body, want) {
		t.Fatalf("%s in Drive: %d, %d bytes, want %d", item.Name, resp.StatusCode, len(body), len(want))
	}
}

func driveNames(items []drive.Item) []string {
	names := make([]string, len(items))
	for i, item := range items {
		names[i] = item.Name
	}
	return names
}

// Attachments are copied into Drive one at a time or all at once, with
// numbered names on a collision, safe to retry with an Idempotency-Key, and
// only ever into a folder of the caller's own Workspace.
func TestMailSaveAttachmentsToDriveHTTP(t *testing.T) {
	t.Parallel()
	all := attachmentFixtures(t)
	png, pdf, notes, notes2, passwd, evil := all[0], all[1], all[3], all[4], all[10], all[11]
	fixtures := []attachmentFixture{png, pdf, notes, notes2, passwd, evil}
	raw := attachmentsRaw(t, "Race kit", time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC), fixtures)

	f := newIsolationFixture(t)
	msgID, atts := seedMailWithAttachments(t, f, raw, "Race kit")
	if len(atts) != len(fixtures) {
		t.Fatalf("attachments = %+v, want %d", atts, len(fixtures))
	}
	folder := driveCreateFolder(t, f, "", "Mail saves", nil)
	inFolder := func() []drive.Item {
		return listDrive(t, f.ti, f.aliceCookie, "?parent_id="+folder.ID).Items
	}

	// Save to Drive copies one attachment's decoded bytes into the folder.
	onePath := mailPartSaveToDrivePath(msgID, atts[1].PartID)
	key := uuid.NewString()
	saved := saveToDrive(t, f, onePath, folder.ID, key, http.StatusCreated, "")
	if len(saved) != 1 || saved[0].Name != "route.pdf" || saved[0].ParentID != folder.ID || saved[0].Kind != "file" ||
		saved[0].SizeBytes != int64(len(pdf.data)) {
		t.Fatalf("saved = %+v, want route.pdf in %s", saved, folder.ID)
	}
	assertSavedDriveBytes(t, f, saved[0], pdf.data)
	if listed := driveItemNamed(t, inFolder(), "route.pdf"); listed.ID != saved[0].ID {
		t.Fatalf("listed route.pdf = %+v, want %s", listed, saved[0].ID)
	}

	// A retry with the same key answers with the same file and adds none.
	retried := saveToDrive(t, f, onePath, folder.ID, key, http.StatusCreated, "")
	if len(retried) != 1 || retried[0].ID != saved[0].ID {
		t.Fatalf("retry = %+v, want %s again", retried, saved[0].ID)
	}
	if names := driveNames(inFolder()); len(names) != 1 {
		t.Fatalf("folder after retry = %v, want only route.pdf", names)
	}
	// The same key for a different destination is a mistake, not a replay.
	saveToDrive(t, f, onePath, "", key, http.StatusUnprocessableEntity, "idempotency_key_reused")
	saveToDrive(t, f, onePath, folder.ID, "not-a-uuid", http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// Saving again without a key keeps both, with a numbered name.
	again := saveToDrive(t, f, onePath, folder.ID, "", http.StatusCreated, "")
	if len(again) != 1 || again[0].Name != "route (1).pdf" || again[0].ID == saved[0].ID {
		t.Fatalf("second save = %+v, want route (1).pdf", again)
	}
	assertSavedDriveBytes(t, f, again[0], pdf.data)

	// Save all to Drive copies every attachment, with names that are safe
	// in Drive and never replace what is there.
	allPath := mailAttachmentsSaveToDrivePath(msgID)
	allKey := uuid.NewString()
	savedAll := saveToDrive(t, f, allPath, folder.ID, allKey, http.StatusCreated, "")
	wantNames := []string{"trail map.png", "route (2).pdf", "notes.txt", "notes (2).txt", "passwd", "evil_name_.bin"}
	if got := driveNames(savedAll); len(got) != len(wantNames) {
		t.Fatalf("saved all = %v, want %v", got, wantNames)
	}
	for i, item := range savedAll {
		if item.Name != wantNames[i] || item.ParentID != folder.ID {
			t.Fatalf("saved all[%d] = %+v, want %q in %s", i, item, wantNames[i], folder.ID)
		}
		assertSavedDriveBytes(t, f, item, fixtures[i].data)
	}
	if n := len(inFolder()); n != 2+len(fixtures) {
		t.Fatalf("folder holds %d items, want %d", n, 2+len(fixtures))
	}
	replayed := saveToDrive(t, f, allPath, folder.ID, allKey, http.StatusCreated, "")
	for i := range replayed {
		if replayed[i].ID != savedAll[i].ID {
			t.Fatalf("save all retry = %v, want the same files", driveNames(replayed))
		}
	}
	if n := len(inFolder()); n != 2+len(fixtures) {
		t.Fatalf("folder after save-all retry holds %d items, want %d", n, 2+len(fixtures))
	}

	// With no folder the attachment goes to the top of Drive.
	top := saveToDrive(t, f, mailPartSaveToDrivePath(msgID, atts[0].PartID), "", "", http.StatusCreated, "")
	if len(top) != 1 || top[0].ParentID != "" || top[0].Name != "trail map.png" {
		t.Fatalf("save to top = %+v", top)
	}
	assertSavedDriveBytes(t, f, top[0], png.data)

	// Mistakes are a Problem and save nothing.
	file := driveItemNamed(t, inFolder(), "notes.txt")
	saveToDrive(t, f, onePath, file.ID, "", http.StatusNotFound, "not_found")
	saveToDrive(t, f, onePath, "fld_doesnotexist", "", http.StatusNotFound, "not_found")
	saveToDrive(t, f, mailPartSaveToDrivePath(msgID, "99"), folder.ID, "", http.StatusNotFound, "not_found")
	if n := len(inFolder()); n != 2+len(fixtures) {
		t.Fatalf("folder after mistakes holds %d items, want %d", n, 2+len(fixtures))
	}

	// Bob cannot save his own mail into Alice's folder.
	bob := f
	bob.aliceCookie = f.bobCookie
	bobMsg, bobAtts := seedMailWithAttachments(t, bob, raw, "Race kit")
	saveToDrive(t, bob, mailPartSaveToDrivePath(bobMsg, bobAtts[0].PartID), folder.ID, "", http.StatusNotFound, "not_found")
	saveToDrive(t, bob, mailAttachmentsSaveToDrivePath(bobMsg), folder.ID, "", http.StatusNotFound, "not_found")
	if n := len(inFolder()); n != 2+len(fixtures) {
		t.Fatalf("Alice's folder after Bob's saves holds %d items, want %d", n, 2+len(fixtures))
	}

	// A finished Save all still answers its retry after the message is gone.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_messages WHERE id = ?`, msgID); err != nil {
		t.Fatalf("delete message: %v", err)
	}
	saveToDrive(t, f, onePath, folder.ID, "", http.StatusNotFound, "not_found")
	afterDelete := saveToDrive(t, f, allPath, folder.ID, allKey, http.StatusCreated, "")
	if got, want := driveNames(afterDelete), driveNames(savedAll); len(got) != len(want) || got[0] != want[0] || afterDelete[0].ID != savedAll[0].ID {
		t.Fatalf("save all retry after delete = %v, want %v", got, want)
	}
}
