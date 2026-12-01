package app_test

import (
	"bytes"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// TestMailUnifiedViewsIsolation moves one of Alice's messages through each
// folder role a unified view reads, flagged, and checks that Bob and Admin
// never see it in any unified view, while Alice does. The unified views take
// no ID of their own, so the per-operation isolation cases for the list
// endpoints (folder_id, account_id) cover the rest.
func TestMailUnifiedViewsIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	aliceAcctID, folderID, msgID := seedAliceMailMessageForIsolation(t, f)
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET is_flagged = 1 WHERE id = ?`, msgID); err != nil {
		t.Fatalf("flag alice message: %v", err)
	}

	views := []string{mail.ViewAllInboxes, mail.ViewFlagged, mail.ViewDrafts, mail.ViewSent, mail.ViewAllMail}
	for _, role := range []string{mail.RoleInbox, mail.RoleDrafts, mail.RoleSent} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`UPDATE mail_folders SET role = ? WHERE id = ?`, role, folderID); err != nil {
			t.Fatalf("set folder role %s: %v", role, err)
		}
		roleView := map[string]string{mail.RoleInbox: mail.ViewAllInboxes, mail.RoleDrafts: mail.ViewDrafts, mail.RoleSent: mail.ViewSent}[role]
		for _, view := range views {
			for _, path := range []string{mailMessagesPath, mailConversationsPath} {
				url := path + "?view=" + view
				_, body := doJSONReq(t, f.ti, http.MethodGet, url, nil, f.aliceCookie, nil)
				wantAlice := view == roleView || view == mail.ViewFlagged || view == mail.ViewAllMail
				if got := bytes.Contains(body, []byte("Private Alice Note")); got != wantAlice {
					t.Fatalf("role %s: Alice %s lists her message = %v, want %v: %s", role, url, got, wantAlice, body)
				}
				for name, cookie := range map[string]*http.Cookie{"bob": f.bobCookie, "admin": f.adminCookie} {
					resp, body := doJSONReq(t, f.ti, http.MethodGet, url, nil, cookie, nil)
					assertAccountStatus(t, resp, body, http.StatusOK, "")
					for _, leak := range []string{msgID, aliceAcctID, "Private Alice Note"} {
						if bytes.Contains(body, []byte(leak)) {
							t.Fatalf("role %s: %s %s leaked Alice's mail (%s): %s", role, name, url, leak, body)
						}
					}
				}
			}
		}
	}

	// Bob and Admin can't take Alice's account out of All Inboxes.
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		headers := sameOriginHeaders(f.ti)
		headers["If-Match"] = `"any"`
		resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+aliceAcctID,
			map[string]any{"include_in_all_inboxes": false}, cookie, headers)
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+aliceAcctID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if acct := decodeIsolation[mail.MailAccountResource](t, body); !acct.IncludeInAllInboxes {
		t.Fatalf("Alice's account left All Inboxes after another User's PATCH: %+v", acct)
	}
}
