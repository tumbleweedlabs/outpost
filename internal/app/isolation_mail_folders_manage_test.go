package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for creating, renaming and deleting
// folders. The rename and delete target is Alice's Inbox, which Alice may
// neither rename nor delete, so her own call answers 409 without reaching a
// mail server. A create names Alice's account in its body; Alice's own call
// gets as far as her mail server, which the fixture cannot reach (422).
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailFoldersManagePath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				accountID, folderID, _ := seedAliceMailMessageForIsolation(t, f)
				return isolationTarget{
					id:              accountID,
					payload:         map[string]any{"account_id": accountID, "name": "Bob's folder"},
					assertUnchanged: assertAliceFolderUnchanged(f, accountID, folderID),
				}
			},
			allowed: http.StatusUnprocessableEntity,
		},
		{http.MethodPatch, mailFoldersManagePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				accountID, folderID, _ := seedAliceMailMessageForIsolation(t, f)
				return isolationTarget{
					id:              folderID,
					payload:         map[string]any{"name": "Renamed"},
					assertUnchanged: assertAliceFolderUnchanged(f, accountID, folderID),
				}
			},
			allowed: http.StatusConflict,
		},
		{http.MethodDelete, mailFoldersManagePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				accountID, folderID, _ := seedAliceMailMessageForIsolation(t, f)
				return isolationTarget{
					id:              folderID,
					assertUnchanged: assertAliceFolderUnchanged(f, accountID, folderID),
				}
			},
			allowed: http.StatusConflict,
		},
		{http.MethodPost, mailFoldersManagePath + "/{id}/empty"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				accountID, folderID, msgID := seedAliceMailMessageForIsolation(t, f)
				if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
					`UPDATE mail_folders SET role = 'trash' WHERE id = ?`, folderID); err != nil {
					t.Fatal(err)
				}
				return isolationTarget{
					id: folderID,
					assertUnchanged: func(t *testing.T) {
						t.Helper()
						assertAliceFolderUnchanged(f, accountID, folderID)(t)
						resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+msgID, nil, f.aliceCookie, nil)
						assertAccountStatus(t, resp, body, http.StatusOK, "")
					},
				}
			},
			allowed: http.StatusOK,
		},
	})
}

// assertAliceFolderUnchanged checks Alice's account still has exactly its
// seeded Inbox, under its name.
func assertAliceFolderUnchanged(f isolationFixture, accountID, folderID string) func(*testing.T) {
	return func(t *testing.T) {
		t.Helper()
		folders := listMailFoldersHTTP(t, f, f.aliceCookie, accountID)
		if len(folders) != 1 || folders["INBOX"].ID != folderID {
			t.Fatalf("Alice's folders changed: %v", folderIDs(folders))
		}
	}
}
