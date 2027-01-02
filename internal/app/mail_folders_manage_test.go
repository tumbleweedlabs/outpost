package app_test

import (
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailFoldersManagePath = "/api/v1/mail/folders"

// folderReq sends one folder change as Alice and checks its status and code.
func (a triageAccount) folderReq(t *testing.T, method, path string, body any, status int, code string, headers ...map[string]string) []byte {
	t.Helper()
	h := sameOriginHeaders(a.f.ti)
	for _, extra := range headers {
		maps.Copy(h, extra)
	}
	resp, raw := doJSONReq(t, a.f.ti, method, path, body, a.f.aliceCookie, h)
	assertAccountStatus(t, resp, raw, status, code)
	return raw
}

func (a triageAccount) createFolder(t *testing.T, name, parentID string) mail.MailFolderResource {
	t.Helper()
	body := map[string]any{"account_id": a.acct.ID, "name": name}
	if parentID != "" {
		body["parent_folder_id"] = parentID
	}
	raw := a.folderReq(t, http.MethodPost, mailFoldersManagePath, body, http.StatusCreated, "")
	var f mail.MailFolderResource
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func serverMailboxes(t *testing.T, acct *fakemail.Account) []string {
	t.Helper()
	names, err := acct.MailboxNames()
	if err != nil {
		t.Fatal(err)
	}
	return names
}

func folderIDs(folders map[string]mail.MailFolderResource) map[string]string {
	out := make(map[string]string, len(folders))
	for name, f := range folders {
		out[name] = f.ID
	}
	return out
}

// TestMailFoldersManageHTTP creates, renames and deletes folders through the
// API and checks the fake server and Outpost's own rows agree afterwards.
func TestMailFoldersManageHTTP(t *testing.T) {
	t.Parallel()

	t.Run("create at the top and inside a folder", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, nil)

		// Non-ASCII and quotes reach the server as one name.
		name := `Reçus "2026" \ €`
		h := sameOriginHeaders(a.f.ti)
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailFoldersManagePath,
			map[string]any{"account_id": a.acct.ID, "name": "  " + name + " "}, a.f.aliceCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusCreated, "")
		var top mail.MailFolderResource
		if err := json.Unmarshal(raw, &top); err != nil {
			t.Fatal(err)
		}
		if top.IMAPName != name || top.DisplayName != name || top.AccountID != a.acct.ID || top.ParentID != "" {
			t.Fatalf("created %+v, want %q at the top of the account", top, name)
		}
		if got := resp.Header.Get("Location"); got != mailFoldersManagePath+"/"+top.ID {
			t.Fatalf("Location = %q", got)
		}

		child := a.createFolder(t, "Q4", a.folders["Projects"].ID)
		if child.IMAPName != "Projects/Q4" || child.DisplayName != "Q4" || child.ParentID != a.folders["Projects"].ID {
			t.Fatalf("child = %+v, want Projects/Q4 under Projects", child)
		}
		if got := serverMailboxes(t, a.server); !slices.Contains(got, name) || !slices.Contains(got, "Projects/Q4") {
			t.Fatalf("server mailboxes = %v, want %q and Projects/Q4", got, name)
		}

		// The next sync finds them already there, under the same IDs.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		after := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if after[name].ID != top.ID || after["Projects/Q4"].ID != child.ID {
			t.Fatalf("after sync %q=%s Projects/Q4=%s, want %s and %s", name, after[name].ID, after["Projects/Q4"].ID, top.ID, child.ID)
		}

		// Names the server can't take as one folder, and names in use.
		for _, bad := range []string{"a/b", "   ", "50%", "all*", "line\nbreak"} {
			a.folderReq(t, http.MethodPost, mailFoldersManagePath, map[string]any{"account_id": a.acct.ID, "name": bad},
				http.StatusUnprocessableEntity, "validation_failed")
		}
		for _, taken := range []string{"Old", "inbox"} {
			a.folderReq(t, http.MethodPost, mailFoldersManagePath, map[string]any{"account_id": a.acct.ID, "name": taken},
				http.StatusConflict, "folder_exists")
		}
		a.folderReq(t, http.MethodPost, mailFoldersManagePath, map[string]any{"account_id": "mac_missing", "name": "X"},
			http.StatusNotFound, "not_found")
	})

	t.Run("a retried create makes the folder once", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, nil)
		key := map[string]string{"Idempotency-Key": "3f0a8a51-7b8e-4bcb-9b0a-2c1f7c0d9e11"}
		body := map[string]any{"account_id": a.acct.ID, "name": "Receipts"}
		var first, second mail.MailFolderResource
		if err := json.Unmarshal(a.folderReq(t, http.MethodPost, mailFoldersManagePath, body, http.StatusCreated, "", key), &first); err != nil {
			t.Fatal(err)
		}
		// Had the first answer been lost, the retry would find the folder
		// on the server; it answers with the first result instead.
		if err := json.Unmarshal(a.folderReq(t, http.MethodPost, mailFoldersManagePath, body, http.StatusCreated, "", key), &second); err != nil {
			t.Fatal(err)
		}
		if second.ID != first.ID {
			t.Fatalf("retry answered %s, want %s", second.ID, first.ID)
		}
		a.folderReq(t, http.MethodPost, mailFoldersManagePath, map[string]any{"account_id": a.acct.ID, "name": "Other"},
			http.StatusUnprocessableEntity, "idempotency_key_reused", key)
		a.folderReq(t, http.MethodPost, mailFoldersManagePath, body, http.StatusUnprocessableEntity, "invalid_idempotency_key",
			map[string]string{"Idempotency-Key": "not-a-uuid"})
	})

	t.Run("rename keeps messages and moves the folders inside", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Projects", "Kickoff notes")
			deliverSubject(t, s, "Projects/Outpost", "Roadmap")
		})
		before := folderIDs(a.folders)
		kickoff := a.local(t, "Projects")["Kickoff notes"]
		roadmap := a.local(t, "Projects/Outpost")["Roadmap"]

		var renamed mail.MailFolderResource
		raw := a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+before["Projects"], map[string]any{"name": "Clients"}, http.StatusOK, "")
		if err := json.Unmarshal(raw, &renamed); err != nil {
			t.Fatal(err)
		}
		if renamed.ID != before["Projects"] || renamed.IMAPName != "Clients" || renamed.DisplayName != "Clients" {
			t.Fatalf("renamed = %+v, want Clients under ID %s", renamed, before["Projects"])
		}
		got := serverMailboxes(t, a.server)
		if !slices.Contains(got, "Clients") || !slices.Contains(got, "Clients/Outpost") || slices.Contains(got, "Projects") || slices.Contains(got, "Projects/Outpost") {
			t.Fatalf("server mailboxes = %v, want Clients and Clients/Outpost only", got)
		}

		check := func(when string) {
			t.Helper()
			folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
			if folders["Clients"].ID != before["Projects"] || folders["Clients/Outpost"].ID != before["Projects/Outpost"] {
				t.Fatalf("%s: folders = %v, want the old IDs under the new names", when, folderIDs(folders))
			}
			if folders["Clients/Outpost"].ParentID != before["Projects"] || folders["Clients/Outpost"].DisplayName != "Outpost" {
				t.Fatalf("%s: child = %+v", when, folders["Clients/Outpost"])
			}
			if _, ok := folders["Projects"]; ok {
				t.Fatalf("%s: Projects still listed", when)
			}
			if got := subjectsInFolder(t, a.f, a.f.aliceCookie, before["Projects"]); len(got) != 1 || got["Kickoff notes"].ID != kickoff.ID {
				t.Fatalf("%s: Clients = %v, want one message under ID %s", when, got, kickoff.ID)
			}
			if got := subjectsInFolder(t, a.f, a.f.aliceCookie, before["Projects/Outpost"]); len(got) != 1 || got["Roadmap"].ID != roadmap.ID {
				t.Fatalf("%s: Clients/Outpost = %v, want one message under ID %s", when, got, roadmap.ID)
			}
		}
		check("after rename")
		// A sync afterwards keeps one copy of each message under its ID.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		check("after sync")

		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+before["Old"], map[string]any{"name": "Clients"},
			http.StatusConflict, "folder_exists")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+before["Old"], map[string]any{"name": "a/b"},
			http.StatusUnprocessableEntity, "validation_failed")
	})

	t.Run("delete takes only an empty folder", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Old", "Keep this")
		})
		ids := folderIDs(a.folders)

		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids["Projects"], nil, http.StatusConflict, "folder_has_children")
		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids["Old"], nil, http.StatusConflict, "folder_not_empty")
		if got := serverSubjects(t, a.server, "Old"); !slices.Equal(got, []string{"Keep this"}) {
			t.Fatalf("server Old = %v, want its message kept", got)
		}

		// A folder another mail app made inside since the last sync counts.
		empty := a.createFolder(t, "Empty", "")
		if err := a.server.CreateMailbox("Empty/Elsewhere"); err != nil {
			t.Fatal(err)
		}
		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+empty.ID, nil, http.StatusConflict, "folder_has_children")

		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids["Projects/Outpost"], nil, http.StatusNoContent, "")
		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids["Projects"], nil, http.StatusNoContent, "")
		got := serverMailboxes(t, a.server)
		if slices.Contains(got, "Projects") || slices.Contains(got, "Projects/Outpost") || !slices.Contains(got, "Old") {
			t.Fatalf("server mailboxes = %v, want Projects gone and Old kept", got)
		}
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if _, ok := folders["Projects"]; ok {
			t.Fatalf("Projects still listed: %v", folderIDs(folders))
		}
		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids["Projects"], nil, http.StatusNotFound, "not_found")
	})

	t.Run("rename over rows the server no longer has replaces them", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			for _, name := range []string{"Gone", "Gone/Inner"} {
				if err := s.CreateMailbox(name); err != nil {
					t.Fatal(err)
				}
			}
		})
		ids := folderIDs(a.folders)
		// Another mail app removed them since the last sync.
		for _, name := range []string{"Gone/Inner", "Gone"} {
			if err := a.server.DeleteMailbox(name); err != nil {
				t.Fatal(err)
			}
		}

		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Projects"], map[string]any{"name": "Gone"}, http.StatusOK, "")
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["Gone"].ID != ids["Projects"] || folders["Gone/Outpost"].ID != ids["Projects/Outpost"] {
			t.Fatalf("folders = %v, want Projects and its folder under the new name", folderIDs(folders))
		}
		if _, ok := folders["Gone/Inner"]; ok {
			t.Fatalf("the old Gone/Inner row is still listed: %v", folderIDs(folders))
		}
	})

	t.Run("a folder made special-use elsewhere since the last sync stays put", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			for _, name := range []string{"Plain", "Box"} {
				if err := s.CreateMailbox(name); err != nil {
					t.Fatal(err)
				}
			}
		})
		ids := folderIDs(a.folders)
		if err := a.server.DeleteMailbox("Plain"); err != nil {
			t.Fatal(err)
		}
		if err := a.server.CreateMailbox("Plain", imap.MailboxAttrArchive); err != nil {
			t.Fatal(err)
		}
		if err := a.server.CreateMailbox("Box/Outbox", imap.MailboxAttrSent); err != nil {
			t.Fatal(err)
		}

		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Plain"], map[string]any{"name": "Renamed"},
			http.StatusConflict, "folder_protected")
		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids["Plain"], nil, http.StatusConflict, "folder_protected")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Box"], map[string]any{"name": "Renamed"},
			http.StatusConflict, "folder_protected")
		got := serverMailboxes(t, a.server)
		for _, name := range []string{"Plain", "Box", "Box/Outbox"} {
			if !slices.Contains(got, name) {
				t.Fatalf("server lost %s: %v", name, got)
			}
		}
	})

	t.Run("special-use folders stay put", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, nil)
		ids := folderIDs(a.folders)
		for _, name := range []string{"INBOX", "Sent", "Drafts", "Archive", "Trash", "Junk"} {
			a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids[name], map[string]any{"name": "Renamed"},
				http.StatusConflict, "folder_protected")
			a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids[name], nil, http.StatusConflict, "folder_protected")
		}
		got := serverMailboxes(t, a.server)
		for _, name := range []string{"INBOX", "Sent", "Drafts", "Archive", "Trash", "Junk"} {
			if !slices.Contains(got, name) {
				t.Fatalf("server lost %s: %v", name, got)
			}
		}
	})

	t.Run("an account to reconnect refuses folder changes", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, nil)
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_accounts SET state = 'reauthorization_required' WHERE id = ?`, a.acct.ID); err != nil {
			t.Fatal(err)
		}
		ids := folderIDs(a.folders)
		a.folderReq(t, http.MethodPost, mailFoldersManagePath, map[string]any{"account_id": a.acct.ID, "name": "New"},
			http.StatusConflict, "mail_account_reconnect_required")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Old"], map[string]any{"name": "New"},
			http.StatusConflict, "mail_account_reconnect_required")
		a.folderReq(t, http.MethodDelete, mailFoldersManagePath+"/"+ids["Old"], nil,
			http.StatusConflict, "mail_account_reconnect_required")
		if got := serverMailboxes(t, a.server); slices.Contains(got, "New") || !slices.Contains(got, "Old") {
			t.Fatalf("server mailboxes changed: %v", got)
		}
	})

	t.Run("reparent nests, promotes to top-level, and rejects invalid moves", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Old", "Carry me")
			deliverSubject(t, s, "Projects/Outpost", "Nested mail")
		})
		ids := folderIDs(a.folders)
		carry := a.local(t, "Old")["Carry me"]

		// Nest Old under Projects.
		var nested mail.MailFolderResource
		raw := a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Old"], map[string]any{
			"parent_folder_id": ids["Projects"],
		}, http.StatusOK, "")
		if err := json.Unmarshal(raw, &nested); err != nil {
			t.Fatal(err)
		}
		if nested.ID != ids["Old"] || nested.IMAPName != "Projects/Old" || nested.DisplayName != "Old" || nested.ParentID != ids["Projects"] {
			t.Fatalf("nested = %+v, want Projects/Old under %s", nested, ids["Projects"])
		}
		if got := subjectsInFolder(t, a.f, a.f.aliceCookie, ids["Old"]); len(got) != 1 || got["Carry me"].ID != carry.ID {
			t.Fatalf("messages after nest = %v, want Carry me (%s)", got, carry.ID)
		}

		// Promote Projects/Old back to top-level with explicit null parent_folder_id.
		var promoted mail.MailFolderResource
		raw = a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Old"], map[string]any{
			"parent_folder_id": nil,
		}, http.StatusOK, "")
		if err := json.Unmarshal(raw, &promoted); err != nil {
			t.Fatal(err)
		}
		if promoted.ID != ids["Old"] || promoted.IMAPName != "Old" || promoted.ParentID != "" {
			t.Fatalf("promoted = %+v, want top-level Old", promoted)
		}

		// Combined rename + reparent.
		var renamedAndMoved mail.MailFolderResource
		raw = a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Old"], map[string]any{
			"name":             "ArchiveCopy",
			"parent_folder_id": ids["Projects"],
		}, http.StatusOK, "")
		if err := json.Unmarshal(raw, &renamedAndMoved); err != nil {
			t.Fatal(err)
		}
		if renamedAndMoved.IMAPName != "Projects/ArchiveCopy" || renamedAndMoved.ParentID != ids["Projects"] {
			t.Fatalf("renamedAndMoved = %+v", renamedAndMoved)
		}

		// Promote via Inbox folder ID.
		raw = a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Old"], map[string]any{
			"parent_folder_id": ids["INBOX"],
		}, http.StatusOK, "")
		if err := json.Unmarshal(raw, &promoted); err != nil {
			t.Fatal(err)
		}
		if promoted.IMAPName != "ArchiveCopy" || promoted.ParentID != "" {
			t.Fatalf("promoted via Inbox = %+v", promoted)
		}

		// Validation rejections.
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Projects"], map[string]any{},
			http.StatusUnprocessableEntity, "validation_failed")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Projects"], map[string]any{
			"parent_folder_id": ids["Projects"],
		}, http.StatusUnprocessableEntity, "validation_failed")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Projects"], map[string]any{
			"parent_folder_id": ids["Projects/Outpost"],
		}, http.StatusUnprocessableEntity, "validation_failed")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Old"], map[string]any{
			"parent_folder_id": ids["Trash"],
		}, http.StatusConflict, "folder_protected")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["INBOX"], map[string]any{
			"parent_folder_id": ids["Projects"],
		}, http.StatusConflict, "folder_protected")
		a.folderReq(t, http.MethodPatch, mailFoldersManagePath+"/"+ids["Old"], map[string]any{
			"parent_folder_id": "mfl_missing",
		}, http.StatusNotFound, "not_found")
	})

	t.Run("another user's account and folders are not found", func(t *testing.T) {
		t.Parallel()
		a := newTriageIsolationAccount(t, fakemail.Options{}, nil)
		h := sameOriginHeaders(a.f.ti)
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailFoldersManagePath,
			map[string]any{"account_id": a.acct.ID, "name": "Bob was here"}, a.f.bobCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
		resp, raw = doJSONReq(t, a.f.ti, http.MethodPost, mailFoldersManagePath,
			map[string]any{"account_id": a.acct.ID, "name": "Bob was here", "parent_folder_id": a.folders["Projects"].ID}, a.f.bobCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

		// Bob cannot reparent his own custom folder into Alice's folder across workspaces.
		bobServer, err := a.fake.AddAccount("bob@example.test", "bob-pw")
		if err != nil {
			t.Fatal(err)
		}
		if err := bobServer.CreateMailbox("BobFolder"); err != nil {
			t.Fatal(err)
		}
		bobStream := openMailSSE(t, a.f, a.f.bobCookie)
		bobAcct := createMailAccountHTTP(t, a.f, a.f.bobCookie, map[string]any{
			"name":          "Bob Mail",
			"email":         "bob@example.test",
			"imap_host":     "imap.example.test",
			"imap_port":     993,
			"imap_security": "tls",
			"imap_username": "bob@example.test",
			"imap_password": "bob-pw",
		})
		triggerMailSyncAndWaitSSE(t, a.f, bobStream, a.f.bobCookie, bobAcct.ID, "succeeded")
		bobFolders := listMailFoldersHTTP(t, a.f, a.f.bobCookie, bobAcct.ID)
		bobFolder := bobFolders["BobFolder"]

		resp, raw = doJSONReq(t, a.f.ti, http.MethodPatch, mailFoldersManagePath+"/"+bobFolder.ID,
			map[string]any{"parent_folder_id": a.folders["Projects"].ID}, a.f.bobCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

		// Both Alice's and Bob's folders remain untouched locally and on IMAP.
		bobAfter := listMailFoldersHTTP(t, a.f, a.f.bobCookie, bobAcct.ID)
		if bobAfter["BobFolder"].ID != bobFolder.ID || bobAfter["BobFolder"].ParentID != "" {
			t.Fatalf("BobFolder changed after cross-workspace reparent: %+v", bobAfter["BobFolder"])
		}
		if got := serverMailboxes(t, bobServer); !slices.Contains(got, "BobFolder") || slices.Contains(got, "Projects/BobFolder") {
			t.Fatalf("bob server mailboxes = %v", got)
		}
		aliceAfter := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if aliceAfter["Projects"].ID != a.folders["Projects"].ID || aliceAfter["Projects"].ParentID != "" {
			t.Fatalf("Alice Projects changed after cross-workspace reparent: %+v", aliceAfter["Projects"])
		}
		if got := serverMailboxes(t, a.server); slices.Contains(got, "Bob was here") || slices.Contains(got, "Projects/Bob was here") || slices.Contains(got, "Projects/BobFolder") {
			t.Fatalf("server mailboxes = %v", got)
		}
	})
}

// TestMailMoveToFolderHTTP moves messages to a folder the User chose, as
// the drop and the V picker do, through the move action and its job.
func TestMailMoveToFolderHTTP(t *testing.T) {
	t.Parallel()
	a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
		deliverSubject(t, s, "INBOX", "File me")
		deliverSubject(t, s, "INBOX", "Me too")
		deliverSubject(t, s, "INBOX", "Stay")
	})
	inbox := a.local(t, "INBOX")
	ids := []string{inbox["File me"].ID, inbox["Me too"].ID}
	dest := a.folders["Projects/Outpost"]
	got := a.act(t, map[string]any{
		"action": "move", "message_ids": ids, "folder_id": a.folders["INBOX"].ID, "destination_folder_id": dest.ID,
	})
	slices.Sort(got)
	slices.Sort(ids)
	if !slices.Equal(got, ids) {
		t.Fatalf("changed = %v, want %v", got, ids)
	}
	if local := a.local(t, "Projects/Outpost"); len(local) != 2 || local["File me"].ID != inbox["File me"].ID {
		t.Fatalf("local Projects/Outpost = %v, want both under their IDs", local)
	}
	a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	if got := serverSubjects(t, a.server, "Projects/Outpost"); !slices.Equal(got, []string{"File me", "Me too"}) {
		t.Fatalf("server Projects/Outpost = %v", got)
	}
	if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Stay"}) {
		t.Fatalf("server INBOX = %v", got)
	}

	// Messages move only within their own account.
	other, err := a.fake.AddAccount("alice.other@example.test", "other-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := other.CreateMailbox("Elsewhere"); err != nil {
		t.Fatal(err)
	}
	second := createMailAccountHTTP(t, a.f, a.f.aliceCookie, map[string]any{
		"name":          "Other",
		"email":         "alice.other@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice.other@example.test",
		"imap_password": "other-pw",
	})
	triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, second.ID, "succeeded")
	elsewhere := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, second.ID)["Elsewhere"]
	resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailActionsPath, map[string]any{
		"action": "move", "message_ids": []string{inbox["Stay"].ID}, "destination_folder_id": elsewhere.ID,
	}, a.f.aliceCookie, sameOriginHeaders(a.f.ti))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "mail_action_not_allowed")
	if _, ok := a.local(t, "INBOX")["Stay"]; !ok {
		t.Fatal("refused move still took the message out of the Inbox")
	}
}

func (a triageAccount) emptyFolder(t *testing.T, folderID string) mail.EmptyMailFolderResult {
	t.Helper()
	raw := a.folderReq(t, http.MethodPost, mailFoldersManagePath+"/"+folderID+"/empty", nil, http.StatusOK, "")
	var out mail.EmptyMailFolderResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// waitJobRetryKind waits until a job of kind has failed an attempt and is
// queued to try again, returning its job ID.
func waitJobRetryKind(t *testing.T, s *mailSSEStream, kind string) string {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for %s job to retry", kind)
		case err := <-s.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before %s job retried", kind)
			}
			var ev sse.JobUpdatedEvent
			if frame.Event != sse.EventJobUpdated || json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.Kind != kind {
				continue
			}
			if ev.Status == "queued" && ev.LastError != nil {
				return ev.JobID
			}
			if ev.Status == "succeeded" || ev.Status == "failed" {
				t.Fatalf("%s job %s finished %q before any retry", kind, ev.JobID, ev.Status)
			}
		}
	}
}

// TestEmptyMailFolderHTTP exercises Empty Trash and Empty Spam over HTTP:
// permanent deletion, Spam never moving to Trash, role guards, snapshot
// survival for mail arriving after confirmation, retry after reconnect,
// UIDVALIDITY safety, non-UIDPLUS fallback, and POP3 retention/no-redownload.
func TestEmptyMailFolderHTTP(t *testing.T) {
	t.Parallel()

	t.Run("empties Trash and Spam permanently without moving Spam to Trash", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "INBOX", "Keep inbox")
			deliverSubject(t, s, "Trash", "Old trash 1")
			deliverSubject(t, s, "Trash", "Old trash 2")
			deliverSubject(t, s, "Junk", "Spam offer 1")
			deliverSubject(t, s, "Junk", "Spam offer 2")
		})
		ids := folderIDs(a.folders)

		// Only Drafts, Trash and Spam may be emptied.
		for _, name := range []string{"INBOX", "Sent", "Archive", "Projects"} {
			a.folderReq(t, http.MethodPost, mailFoldersManagePath+"/"+ids[name]+"/empty", nil,
				http.StatusUnprocessableEntity, "folder_cannot_empty")
		}
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Keep inbox"}) {
			t.Fatalf("INBOX changed after refused empty: %v", got)
		}

		// Empty Spam deletes permanently and never moves messages to Trash.
		spamRes := a.emptyFolder(t, ids["Junk"])
		if spamRes.DeletedCount != 2 || spamRes.Folder.TotalCount != 0 || spamRes.Folder.UnreadCount != 0 {
			t.Fatalf("empty spam = %+v, want deleted=2 counts=0/0", spamRes)
		}
		if got := a.local(t, "Junk"); len(got) != 0 {
			t.Fatalf("local Junk after empty = %v, want empty", got)
		}
		if got := a.local(t, "Trash"); len(got) != 2 {
			t.Fatalf("local Trash after empty spam = %v, want 2 untouched", got)
		}
		a.stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
		if got := serverSubjects(t, a.server, "Junk"); len(got) != 0 {
			t.Fatalf("server Junk after empty = %v, want empty", got)
		}
		if got := serverSubjects(t, a.server, "Trash"); !slices.Equal(got, []string{"Old trash 1", "Old trash 2"}) {
			t.Fatalf("server Trash after empty spam = %v, want untouched", got)
		}

		// Empty Trash deletes everything in Trash permanently.
		trashRes := a.emptyFolder(t, ids["Trash"])
		if trashRes.DeletedCount != 2 || trashRes.Folder.TotalCount != 0 || trashRes.Folder.UnreadCount != 0 {
			t.Fatalf("empty trash = %+v, want deleted=2 counts=0/0", trashRes)
		}
		a.stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
		if got := serverSubjects(t, a.server, "Trash"); len(got) != 0 {
			t.Fatalf("server Trash after empty = %v, want empty", got)
		}
		if got := serverSubjects(t, a.server, "INBOX"); !slices.Equal(got, []string{"Keep inbox"}) {
			t.Fatalf("server INBOX after empties = %v, want Keep inbox", got)
		}

		// Emptying an already-empty folder is a clean no-op.
		again := a.emptyFolder(t, ids["Trash"])
		if again.DeletedCount != 0 || again.Folder.TotalCount != 0 {
			t.Fatalf("repeat empty trash = %+v, want 0/0", again)
		}

		// Follow-up sync agrees on counts.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["Trash"].TotalCount != 0 || folders["Trash"].UnreadCount != 0 ||
			folders["Junk"].TotalCount != 0 || folders["Junk"].UnreadCount != 0 {
			t.Fatalf("folder counts after sync = Trash %d/%d Junk %d/%d, want 0/0",
				folders["Trash"].TotalCount, folders["Trash"].UnreadCount,
				folders["Junk"].TotalCount, folders["Junk"].UnreadCount)
		}
	})

	t.Run("mail arriving after confirmation survives and interrupted empty retries the same snapshot", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Trash", "Snapshot 1")
			deliverSubject(t, s, "Trash", "Snapshot 2")
		})
		trashID := a.folders["Trash"].ID

		// Simulate a lost connection / temporary server outage when the job first runs.
		a.server.FailLogins(&imap.Error{
			Type: imap.StatusResponseTypeNo,
			Code: imap.ResponseCodeUnavailable,
			Text: "temporarily unavailable",
		})
		res := a.emptyFolder(t, trashID)
		if res.DeletedCount != 2 || res.Folder.TotalCount != 0 {
			t.Fatalf("empty trash = %+v, want deleted=2 total=0", res)
		}

		// Wait until the first attempt fails and the job is queued to retry.
		jobID := waitJobRetryKind(t, a.stream, mail.KindDeleteMessages)

		// New mail arrives in Trash AFTER confirmation while the job waits to retry.
		deliverSubject(t, a.server, "Trash", "Arrived after empty")

		// Connection recovers; advance clock past retry backoff so it retries by itself.
		a.server.FailLogins(nil)
		a.f.ti.Clock.Advance(5 * time.Minute)
		a.stream.waitJob(t, jobID, mail.KindDeleteMessages, "succeeded")

		// Only the snapshot was expunged; the message that arrived later survived.
		if got := serverSubjects(t, a.server, "Trash"); !slices.Equal(got, []string{"Arrived after empty"}) {
			t.Fatalf("server Trash after retry = %v, want [Arrived after empty]", got)
		}

		// Sync brings the surviving message into Outpost with accurate counts.
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")
		if got := a.local(t, "Trash"); len(got) != 1 || got["Arrived after empty"].ID == "" {
			t.Fatalf("local Trash after sync = %v, want only Arrived after empty", got)
		}
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["Trash"].TotalCount != 1 || folders["Trash"].UnreadCount != 1 {
			t.Fatalf("Trash counts = %d/%d, want 1/1", folders["Trash"].TotalCount, folders["Trash"].UnreadCount)
		}
	})

	t.Run("UIDVALIDITY reset refuses stale UIDs and reconciles", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Trash", "Before reset 1")
			deliverSubject(t, s, "Trash", "Before reset 2")
		})
		if err := a.server.ResetUIDValidity("Trash"); err != nil {
			t.Fatal(err)
		}
		a.emptyFolder(t, a.folders["Trash"].ID)
		a.stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")
		triggerMailSyncAndWaitSSE(t, a.f, a.stream, a.f.aliceCookie, a.acct.ID, "succeeded")

		if got := serverSubjects(t, a.server, "Trash"); !slices.Equal(got, []string{"Before reset 1", "Before reset 2"}) {
			t.Fatalf("server Trash after UIDVALIDITY reset = %v, want both preserved", got)
		}
		folders := listMailFoldersHTTP(t, a.f, a.f.aliceCookie, a.acct.ID)
		if folders["Trash"].TotalCount != 2 {
			t.Fatalf("Trash total after reconcile = %d, want 2", folders["Trash"].TotalCount)
		}
	})

	t.Run("without UIDPLUS expunges only snapshot and preserves another client's Deleted flag", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true, DisableUIDPlus: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Trash", "Snapshot item")
		})
		// Another client delivers a message to Trash and flags it \Deleted after sync.
		otherUID, err := a.server.DeliverMessage("Trash", fakemail.SeedMessage{
			From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
			Subject: "Other client deleted", Body: "Keep until other client expunges.",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := a.server.SetFlags("Trash", []imap.UID{otherUID}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
			t.Fatal(err)
		}

		a.emptyFolder(t, a.folders["Trash"].ID)
		a.stream.waitJob(t, "", mail.KindDeleteMessages, "succeeded")

		if got := serverSubjects(t, a.server, "Trash"); !slices.Equal(got, []string{"Other client deleted"}) {
			t.Fatalf("server Trash without UIDPLUS = %v, want [Other client deleted]", got)
		}
		stored, _ := serverMessage(t, a.server, "Trash", "Other client deleted")
		if !slices.Contains(stored.Flags, imap.FlagDeleted) {
			t.Fatalf("Other client deleted flags = %v, want \\Deleted preserved", stored.Flags)
		}
	})

	t.Run("refuses empty while messages are moving in or account needs reconnect", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{DisableIdle: true}, func(s *fakemail.Account) {
			deliverSubject(t, s, "Trash", "Moving in")
		})
		trashID := a.folders["Trash"].ID
		msg := a.local(t, "Trash")["Moving in"]

		// Mark the message as an in-flight placeholder (uidvalidity = 0).
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_messages SET uidvalidity = 0, uid = -1 WHERE id = ?`, msg.ID); err != nil {
			t.Fatal(err)
		}
		a.folderReq(t, http.MethodPost, mailFoldersManagePath+"/"+trashID+"/empty", nil,
			http.StatusConflict, "mail_message_moving")

		// Restore and pause the account.
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_messages SET uidvalidity = 1, uid = 1 WHERE id = ?`, msg.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_accounts SET state = 'reauthorization_required' WHERE id = ?`, a.acct.ID); err != nil {
			t.Fatal(err)
		}
		a.folderReq(t, http.MethodPost, mailFoldersManagePath+"/"+trashID+"/empty", nil,
			http.StatusConflict, "mail_account_reconnect_required")
		// Non-Trash/Spam folders still return folder_cannot_empty.
		a.folderReq(t, http.MethodPost, mailFoldersManagePath+"/"+a.folders["INBOX"].ID+"/empty", nil,
			http.StatusUnprocessableEntity, "folder_cannot_empty")
	})

	t.Run("POP3 empty Trash and Spam honor delete_on_empty_trash and never re-download", func(t *testing.T) {
		t.Parallel()
		fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
		if err != nil {
			t.Fatalf("fakemail.Start: %v", err)
		}
		t.Cleanup(func() { _ = fake.Close() })
		box, err := fake.AddAccount("alice@example.test", "pop3-pw")
		if err != nil {
			t.Fatal(err)
		}
		deliverPOP3 := func(subject string) {
			box.DeliverPOP3Message(fakemail.SeedMessage{
				From: "Samira <samira@studio.example>", To: []string{"alice@example.test"},
				Subject: subject, Body: "Body for " + subject,
			})
		}
		deliverPOP3("Keep server trash")
		deliverPOP3("Keep server spam")

		f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "pop.example.test")))
		stream := openMailSSE(t, f, f.aliceCookie)
		acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
			"provider":      "pop3",
			"name":          "Alice POP3",
			"email":         "alice@example.test",
			"imap_host":     "pop.example.test",
			"imap_port":     995,
			"imap_security": "tls",
			"imap_username": "alice@example.test",
			"imap_password": "pop3-pw",
		})
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

		// Create a local Spam folder and assign it the spam role.
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFoldersManagePath,
			map[string]any{"account_id": acct.ID, "name": "Spam"}, f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusCreated, "")
		var spamFolder mail.MailFolderResource
		if err := json.Unmarshal(raw, &spamFolder); err != nil {
			t.Fatal(err)
		}
		resp, raw = doJSONReq(t, f.ti, http.MethodPut, mailAccountsPath+"/"+acct.ID+"/folder-roles",
			map[string]any{"overrides": []map[string]string{{"role": mail.RoleSpam, "folder_id": spamFolder.ID}}},
			f.aliceCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusOK, "")

		folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
		trashID := folders["Trash"].ID
		spamID := folders["Spam"].ID
		inboxMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)

		// Move one message to Trash and one to Spam.
		actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
			"action": "trash", "message_ids": []string{inboxMsgs["Keep server trash"].ID},
		})
		actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
			"action": "spam", "message_ids": []string{inboxMsgs["Keep server spam"].ID},
		})

		// 1. With delete_on_empty_trash = false (default): both empty locally,
		// remain on the POP3 server, and never download again on sync.
		for _, fid := range []string{trashID, spamID} {
			resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFoldersManagePath+"/"+fid+"/empty", nil,
				f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, raw, http.StatusOK, "")
			var res mail.EmptyMailFolderResult
			if err := json.Unmarshal(raw, &res); err != nil {
				t.Fatal(err)
			}
			if res.DeletedCount != 1 || res.Folder.TotalCount != 0 {
				t.Fatalf("empty POP3 folder %s = %+v, want deleted=1 total=0", fid, res)
			}
		}
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
		if got := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID); len(got) != 0 {
			t.Fatalf("POP3 INBOX re-downloaded deleted mail: %v", got)
		}
		if got := len(box.POP3Messages()); got != 2 {
			t.Fatalf("POP3 server has %d messages with delete_on_empty_trash=false, want 2 kept", got)
		}

		// 2. Enable delete_on_empty_trash = true: emptying Trash AND Spam both
		// request server DELE on the next sync, and never download again.
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = acct.ETag
		resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID+"/pop3", map[string]any{
			"retention":             "keep",
			"retention_days":        14,
			"delete_on_empty_trash": true,
		}, f.aliceCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")

		deliverPOP3("Delete server trash")
		deliverPOP3("Delete server spam")
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
		inboxMsgs = subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
		if len(inboxMsgs) != 2 {
			t.Fatalf("POP3 INBOX after second delivery = %v, want 2 new messages", inboxMsgs)
		}
		actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
			"action": "trash", "message_ids": []string{inboxMsgs["Delete server trash"].ID},
		})
		actOnMailHTTP(t, f, f.aliceCookie, map[string]any{
			"action": "spam", "message_ids": []string{inboxMsgs["Delete server spam"].ID},
		})
		for _, fid := range []string{trashID, spamID} {
			resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFoldersManagePath+"/"+fid+"/empty", nil,
				f.aliceCookie, sameOriginHeaders(f.ti))
			assertAccountStatus(t, resp, raw, http.StatusOK, "")
		}
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
		if got := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID); len(got) != 0 {
			t.Fatalf("POP3 INBOX re-downloaded deleted mail: %v", got)
		}
		// Only the 2 earlier messages (deleted while delete_on_empty_trash=false) remain on server.
		if got := len(box.POP3Messages()); got != 2 {
			t.Fatalf("POP3 server has %d messages after delete_on_empty_trash=true empties, want 2", got)
		}
	})
}
