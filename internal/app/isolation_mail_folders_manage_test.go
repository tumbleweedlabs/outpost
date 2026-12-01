package app_test

import (
	"net/http"
	"testing"
)

// Cross-Workspace isolation cases for renaming and deleting folders. The
// target is Alice's Inbox, which Alice may neither rename nor delete, so her
// own call answers 409 without reaching a mail server. Creating a folder takes
// no ID in its path; TestMailFoldersManageHTTP covers another User's create.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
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
