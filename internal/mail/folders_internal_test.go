package mail

import (
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func listed(name string, attrs ...imap.MailboxAttr) listedFolder {
	return listedFolder{IMAPName: name, Delimiter: "/", Attrs: attrs, Selectable: folderSelectable(attrs)}
}

func TestDetectFolderRolesPrefersSpecialUseThenNames(t *testing.T) {
	got := detectFolderRoles([]listedFolder{
		listed("INBOX"),
		listed("Sent"), // name match loses to SPECIAL-USE below
		listed("[Gmail]", imap.MailboxAttrNoSelect),
		listed("[Gmail]/Sent Mail", imap.MailboxAttrSent),
		listed("[Gmail]/All Mail", imap.MailboxAttrAll),
		listed("[Gmail]/Spam", imap.MailboxAttrJunk),
		listed("Deleted Items"),
		listed("Projects/Drafts"), // name heuristic uses the last segment
		listed("Snoozed", imap.MailboxAttr(`\Snoozed`)),
		listed("Trash", imap.MailboxAttrNoSelect), // never a role when it cannot be opened
	})
	want := map[string]string{
		"INBOX":             RoleInbox,
		"[Gmail]/Sent Mail": RoleSent,
		"[Gmail]/All Mail":  RoleArchive,
		"[Gmail]/Spam":      RoleSpam,
		"Deleted Items":     RoleTrash,
		"Projects/Drafts":   RoleDrafts,
		"Snoozed":           RoleSnoozed,
	}
	if len(got) != len(want) {
		t.Fatalf("roles = %v, want %v", got, want)
	}
	for name, role := range want {
		if got[name] != role {
			t.Errorf("role of %q = %q, want %q (all: %v)", name, got[name], role, got)
		}
	}
}

func TestDetectFolderRolesArchiveAttrBeatsAllMail(t *testing.T) {
	got := detectFolderRoles([]listedFolder{
		listed("INBOX"),
		listed("All Mail", imap.MailboxAttrAll),
		listed("Saved", imap.MailboxAttrArchive),
	})
	if got["Saved"] != RoleArchive || got["All Mail"] != "" {
		t.Fatalf("roles = %v, want Saved as archive and All Mail without a role", got)
	}
}

func TestEffectiveFolderRolesAppliesOverrides(t *testing.T) {
	folders := []sqlcgen.MailFolder{
		{ID: "inbox", DetectedRole: RoleInbox},
		{ID: "sent", DetectedRole: RoleSent},
		{ID: "junk", DetectedRole: RoleSpam},
		{ID: "old", DetectedRole: ""},
	}
	got := effectiveFolderRoles(folders, []folderRoleOverride{
		{Role: RoleSent, FolderID: "old"}, // moves Sent
		{Role: RoleSpam, FolderID: ""},    // no folder is Spam
		{Role: RoleTrash, FolderID: "inbox"},
	})
	want := map[string]string{"inbox": RoleInbox, "sent": "", "junk": "", "old": RoleSent}
	for id, role := range want {
		if got[id] != role {
			t.Errorf("role of %s = %q, want %q (all: %v)", id, got[id], role, got)
		}
	}
}

func TestAssignFolderParents(t *testing.T) {
	items := []MailFolderResource{
		{ID: "a", AccountID: "acct", IMAPName: "Work", Delimiter: "."},
		{ID: "b", AccountID: "acct", IMAPName: "Work.Clients", Delimiter: "."},
		{ID: "c", AccountID: "acct", IMAPName: "Work.Clients.Acme", Delimiter: "."},
		{ID: "d", AccountID: "other", IMAPName: "Work.Clients", Delimiter: "."},
		{ID: "e", AccountID: "acct", IMAPName: "Orphan/Child", Delimiter: "/"},
	}
	assignFolderParents(items)
	want := map[string]string{"a": "", "b": "a", "c": "b", "d": "", "e": ""}
	for _, f := range items {
		if f.ParentID != want[f.ID] {
			t.Errorf("parent of %s = %q, want %q", f.ID, f.ParentID, want[f.ID])
		}
	}
}
