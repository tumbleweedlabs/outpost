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

func TestIsGmailAccount(t *testing.T) {
	t.Parallel()
	cases := []struct {
		provider string
		host     string
		want     bool
	}{
		{ProviderGmail, "imap.example.test", true},
		{"GMAIL", "mail.internal", true},
		{ProviderGeneric, "imap.gmail.com", true},
		{ProviderGeneric, "IMAP.GMAIL.COM.", true},
		{ProviderGeneric, "imap.googlemail.com", true},
		{ProviderGeneric, "pop.gmail.com", false},
		{ProviderGeneric, "imap.fastmail.com", false},
		{ProviderGeneric, "notgmail.com", false},
		{ProviderGeneric, "imap.gmail.com.evil.example", false},
		{ProviderGeneric, "127.0.0.1", false},
		{ProviderGeneric, "", false},
	}
	for _, tc := range cases {
		if got := isGmailAccount(tc.provider, tc.host); got != tc.want {
			t.Errorf("isGmailAccount(%q, %q) = %v, want %v", tc.provider, tc.host, got, tc.want)
		}
	}
}

func TestFilterGmailListedFolders(t *testing.T) {
	t.Parallel()

	t.Run("excludes Starred, Important, and empty [Gmail] container while keeping role folders and custom labels", func(t *testing.T) {
		t.Parallel()
		in := []listedFolder{
			listed("INBOX"),
			listed("[Gmail]", imap.MailboxAttrNoSelect, imap.MailboxAttrHasChildren),
			listed("[Gmail]/All Mail", imap.MailboxAttrAll),
			listed("[Gmail]/Drafts", imap.MailboxAttrDrafts),
			listed("[Gmail]/Important", imap.MailboxAttrImportant),
			listed("[Gmail]/Sent Mail", imap.MailboxAttrSent),
			listed("[Gmail]/Spam", imap.MailboxAttrJunk),
			listed("[Gmail]/Starred", imap.MailboxAttrFlagged),
			listed("[Gmail]/Trash", imap.MailboxAttrTrash),
			listed("Events"),
			listed("Events/2026"),
			listed("Starred"),       // custom user label, not virtual
			listed("Important"),     // custom user label, not virtual
			listed("INBOX/TW Labs"), // legacy label preserved verbatim
		}
		filtered := excludeGmailVirtualFolders(in)
		roles := detectFolderRoles(filtered)
		got := pruneEmptyGmailContainers(filtered, roles)

		names := make(map[string]bool, len(got))
		for _, f := range got {
			names[f.IMAPName] = true
		}
		for _, dropped := range []string{"[Gmail]", "[Gmail]/Starred", "[Gmail]/Important"} {
			if names[dropped] {
				t.Errorf("folder %q should be excluded, got %v", dropped, names)
			}
		}
		for _, kept := range []string{
			"INBOX",
			"[Gmail]/All Mail",
			"[Gmail]/Drafts",
			"[Gmail]/Sent Mail",
			"[Gmail]/Spam",
			"[Gmail]/Trash",
			"Events",
			"Events/2026",
			"Starred",
			"Important",
			"INBOX/TW Labs",
		} {
			if !names[kept] {
				t.Errorf("folder %q should be kept, got %v", kept, names)
			}
		}
		if roles["[Gmail]/All Mail"] != RoleArchive ||
			roles["[Gmail]/Sent Mail"] != RoleSent ||
			roles["[Gmail]/Drafts"] != RoleDrafts ||
			roles["[Gmail]/Spam"] != RoleSpam ||
			roles["[Gmail]/Trash"] != RoleTrash {
			t.Errorf("unexpected Gmail roles: %v", roles)
		}
	})

	t.Run("excludes localized [Google Mail] virtual folders by SPECIAL-USE and prunes container", func(t *testing.T) {
		t.Parallel()
		in := []listedFolder{
			listed("INBOX"),
			listed("[Google Mail]", imap.MailboxAttrNoSelect),
			listed("[Google Mail]/Alle Nachrichten", imap.MailboxAttrAll),
			listed("[Google Mail]/Entwuerfe", imap.MailboxAttrDrafts),
			listed("[Google Mail]/Gesendet", imap.MailboxAttrSent),
			listed("[Google Mail]/Spam", imap.MailboxAttrJunk),
			listed("[Google Mail]/Papierkorb", imap.MailboxAttrTrash),
			listed("[Google Mail]/Markiert", imap.MailboxAttrFlagged),
			listed("[Google Mail]/Wichtig", imap.MailboxAttrImportant),
		}
		filtered := excludeGmailVirtualFolders(in)
		roles := detectFolderRoles(filtered)
		got := pruneEmptyGmailContainers(filtered, roles)

		names := make(map[string]bool, len(got))
		for _, f := range got {
			names[f.IMAPName] = true
		}
		for _, dropped := range []string{"[Google Mail]", "[Google Mail]/Markiert", "[Google Mail]/Wichtig"} {
			if names[dropped] {
				t.Errorf("folder %q should be excluded, got %v", dropped, names)
			}
		}
		if len(got) != 6 {
			t.Errorf("got %d folders (%v), want 6", len(got), names)
		}
	})

	t.Run("keeps [Gmail] container when an unlifted selectable child remains", func(t *testing.T) {
		t.Parallel()
		in := []listedFolder{
			listed("INBOX"),
			listed("[Gmail]", imap.MailboxAttrNoSelect),
			listed("[Gmail]/All Mail", imap.MailboxAttrAll),
			listed("[Gmail]/Starred", imap.MailboxAttrFlagged),
			listed("[Gmail]/Chats"),
		}
		filtered := excludeGmailVirtualFolders(in)
		roles := detectFolderRoles(filtered)
		got := pruneEmptyGmailContainers(filtered, roles)

		names := make(map[string]bool, len(got))
		for _, f := range got {
			names[f.IMAPName] = true
		}
		if !names["[Gmail]"] || !names["[Gmail]/Chats"] {
			t.Errorf("expected [Gmail] and [Gmail]/Chats to remain, got %v", names)
		}
		if names["[Gmail]/Starred"] {
			t.Errorf("[Gmail]/Starred should still be excluded")
		}
	})

	t.Run("excludes English [Gmail]/Starred and [Google Mail]/Important even without SPECIAL-USE attrs", func(t *testing.T) {
		t.Parallel()
		in := []listedFolder{
			listed("INBOX"),
			listed("[Gmail]", imap.MailboxAttrNoSelect),
			listed("[Gmail]/Starred"),
			listed("[Google Mail]/Important"),
		}
		filtered := excludeGmailVirtualFolders(in)
		roles := detectFolderRoles(filtered)
		got := pruneEmptyGmailContainers(filtered, roles)
		if len(got) != 1 || got[0].IMAPName != "INBOX" {
			t.Fatalf("got %+v, want only INBOX", got)
		}
	})
}
