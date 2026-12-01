package app_test

import (
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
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

	t.Run("another user's account and folders are not found", func(t *testing.T) {
		t.Parallel()
		a := newTriageAccount(t, fakemail.Options{}, nil)
		h := sameOriginHeaders(a.f.ti)
		resp, raw := doJSONReq(t, a.f.ti, http.MethodPost, mailFoldersManagePath,
			map[string]any{"account_id": a.acct.ID, "name": "Bob was here"}, a.f.bobCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
		resp, raw = doJSONReq(t, a.f.ti, http.MethodPost, mailFoldersManagePath,
			map[string]any{"account_id": a.acct.ID, "name": "Bob was here", "parent_folder_id": a.folders["Projects"].ID}, a.f.bobCookie, h)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
		if got := serverMailboxes(t, a.server); slices.Contains(got, "Bob was here") || slices.Contains(got, "Projects/Bob was here") {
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
