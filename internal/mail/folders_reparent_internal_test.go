package mail

import (
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func TestComputeFolderTargetPath(t *testing.T) {
	t.Parallel()

	inboxSlash := sqlcgen.MailFolder{ID: "mfl_inbox", ImapName: "INBOX", Delimiter: "/", Role: RoleInbox}
	inboxDot := sqlcgen.MailFolder{ID: "mfl_inbox", ImapName: "INBOX", Delimiter: ".", Role: RoleInbox}
	personalSlash := sqlcgen.MailFolder{ID: "mfl_personal", ImapName: "Personal", Delimiter: "/"}
	personalDot := sqlcgen.MailFolder{ID: "mfl_personal", ImapName: "INBOX.Personal", Delimiter: "."}

	cases := []struct {
		name      string
		folder    sqlcgen.MailFolder
		dest      *sqlcgen.MailFolder
		params    UpdateFolderParams
		all       []sqlcgen.MailFolder
		personal  *imap.NamespaceDescriptor
		gmail     bool
		wantFull  string
		wantDelim string
	}{
		{
			name:      "Gmail nest Foy Vance under Personal",
			folder:    sqlcgen.MailFolder{ID: "mfl_fv", ImapName: "Foy Vance", DisplayName: "Foy Vance", Delimiter: "/"},
			dest:      &personalSlash,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: personalSlash.ID},
			all:       []sqlcgen.MailFolder{inboxSlash, personalSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "Personal/Foy Vance",
			wantDelim: "/",
		},
		{
			name:      "Gmail move Personal/Foy Vance onto Inbox",
			folder:    sqlcgen.MailFolder{ID: "mfl_fv", ImapName: "Personal/Foy Vance", DisplayName: "Foy Vance", Delimiter: "/"},
			dest:      &inboxSlash,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: inboxSlash.ID},
			all:       []sqlcgen.MailFolder{inboxSlash, personalSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "Foy Vance",
			wantDelim: "/",
		},
		{
			name:      "Gmail move legacy INBOX/TW Labs onto Inbox cleans prefix",
			folder:    sqlcgen.MailFolder{ID: "mfl_tw", ImapName: "INBOX/TW Labs", DisplayName: "TW Labs", Delimiter: "/"},
			dest:      &inboxSlash,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: inboxSlash.ID},
			all:       []sqlcgen.MailFolder{inboxSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "TW Labs",
			wantDelim: "/",
		},
		{
			name:      "Gmail move legacy INBOX/TW Labs to null parent cleans prefix",
			folder:    sqlcgen.MailFolder{ID: "mfl_tw", ImapName: "INBOX/TW Labs", DisplayName: "TW Labs", Delimiter: "/"},
			dest:      nil,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: ""},
			all:       []sqlcgen.MailFolder{inboxSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "TW Labs",
			wantDelim: "/",
		},
		{
			name:      "INBOX.-namespace move nested folder onto Inbox uses INBOX. prefix",
			folder:    sqlcgen.MailFolder{ID: "mfl_work", ImapName: "INBOX.Personal.Work", DisplayName: "Work", Delimiter: "."},
			dest:      &inboxDot,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: inboxDot.ID},
			all:       []sqlcgen.MailFolder{inboxDot, personalDot},
			personal:  &imap.NamespaceDescriptor{Prefix: "INBOX.", Delim: '.'},
			wantFull:  "INBOX.Work",
			wantDelim: ".",
		},
		{
			name:      "INBOX.-namespace move top-level folder onto Inbox is no-op path",
			folder:    sqlcgen.MailFolder{ID: "mfl_work", ImapName: "INBOX.Work", DisplayName: "Work", Delimiter: "."},
			dest:      &inboxDot,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: inboxDot.ID},
			all:       []sqlcgen.MailFolder{inboxDot},
			personal:  &imap.NamespaceDescriptor{Prefix: "INBOX.", Delim: '.'},
			wantFull:  "INBOX.Work",
			wantDelim: ".",
		},
		{
			name:      "INBOX.-namespace nest folder under custom folder",
			folder:    sqlcgen.MailFolder{ID: "mfl_work", ImapName: "INBOX.Work", DisplayName: "Work", Delimiter: "."},
			dest:      &personalDot,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: personalDot.ID},
			all:       []sqlcgen.MailFolder{inboxDot, personalDot},
			personal:  &imap.NamespaceDescriptor{Prefix: "INBOX.", Delim: '.'},
			wantFull:  "INBOX.Personal.Work",
			wantDelim: ".",
		},
		{
			name:      "Combined rename and reparent",
			folder:    sqlcgen.MailFolder{ID: "mfl_fv", ImapName: "Foy Vance", DisplayName: "Foy Vance", Delimiter: "/"},
			dest:      &personalSlash,
			params:    UpdateFolderParams{NameSet: true, Name: "Music", ParentFolderSet: true, ParentFolderID: personalSlash.ID},
			all:       []sqlcgen.MailFolder{inboxSlash, personalSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "Personal/Music",
			wantDelim: "/",
		},
		{
			name:      "Pure move preserves existing percent wildcard",
			folder:    sqlcgen.MailFolder{ID: "mfl_pct", ImapName: "50% Off", DisplayName: "50% Off", Delimiter: "/"},
			dest:      &personalSlash,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: personalSlash.ID},
			all:       []sqlcgen.MailFolder{inboxSlash, personalSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "Personal/50% Off",
			wantDelim: "/",
		},
		{
			name:      "Pure move preserves existing asterisk wildcard",
			folder:    sqlcgen.MailFolder{ID: "mfl_star", ImapName: "VIP*", DisplayName: "VIP*", Delimiter: "/"},
			dest:      &personalSlash,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: personalSlash.ID},
			all:       []sqlcgen.MailFolder{inboxSlash, personalSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "Personal/VIP*",
			wantDelim: "/",
		},
		{
			name:      "Pure move preserves leading and trailing spaces verbatim",
			folder:    sqlcgen.MailFolder{ID: "mfl_sp", ImapName: "Foo ", DisplayName: "Foo ", Delimiter: "/"},
			dest:      &personalSlash,
			params:    UpdateFolderParams{ParentFolderSet: true, ParentFolderID: personalSlash.ID},
			all:       []sqlcgen.MailFolder{inboxSlash, personalSlash},
			personal:  &imap.NamespaceDescriptor{Prefix: "", Delim: '/'},
			wantFull:  "Personal/Foo ",
			wantDelim: "/",
		},
		{
			name:      "Gmail rename legacy INBOX/TW Labs strips INBOX/ prefix",
			folder:    sqlcgen.MailFolder{ID: "mfl_tw", ImapName: "INBOX/TW Labs", DisplayName: "TW Labs", Delimiter: "/"},
			dest:      nil,
			params:    UpdateFolderParams{NameSet: true, Name: "Tumbleweed"},
			all:       []sqlcgen.MailFolder{inboxSlash},
			gmail:     true,
			wantFull:  "Tumbleweed",
			wantDelim: "/",
		},
		{
			name:      "Gmail rename deeper legacy child INBOX/TW Labs/Sub preserves INBOX/TW Labs/",
			folder:    sqlcgen.MailFolder{ID: "mfl_tw_sub", ImapName: "INBOX/TW Labs/Sub", DisplayName: "Sub", Delimiter: "/"},
			dest:      nil,
			params:    UpdateFolderParams{NameSet: true, Name: "Child"},
			all:       []sqlcgen.MailFolder{inboxSlash},
			gmail:     true,
			wantFull:  "INBOX/TW Labs/Child",
			wantDelim: "/",
		},
		{
			name:      "Non-Gmail rename INBOX/Work preserves INBOX/ prefix",
			folder:    sqlcgen.MailFolder{ID: "mfl_work", ImapName: "INBOX/Work", DisplayName: "Work", Delimiter: "/"},
			dest:      nil,
			params:    UpdateFolderParams{NameSet: true, Name: "Projects"},
			all:       []sqlcgen.MailFolder{inboxSlash},
			gmail:     false,
			wantFull:  "INBOX/Projects",
			wantDelim: "/",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gotFull, gotDelim, err := computeFolderTargetPath(tc.folder, tc.dest, tc.params, tc.all, tc.personal, false, tc.gmail)
			if err != nil {
				t.Fatalf("computeFolderTargetPath() error = %v", err)
			}
			if gotFull != tc.wantFull || gotDelim != tc.wantDelim {
				t.Fatalf("computeFolderTargetPath() = (%q, %q), want (%q, %q)", gotFull, gotDelim, tc.wantFull, tc.wantDelim)
			}
		})
	}

	// Pure move rejects only if the existing leaf contains a different destination delimiter.
	t.Run("pure move rejects existing leaf containing destination delimiter", func(t *testing.T) {
		t.Parallel()
		folder := sqlcgen.MailFolder{ID: "mfl_dot", ImapName: "v1.2", DisplayName: "v1.2", Delimiter: "/"}
		if _, _, err := computeFolderTargetPath(folder, &personalDot, UpdateFolderParams{
			ParentFolderSet: true,
			ParentFolderID:  personalDot.ID,
		}, []sqlcgen.MailFolder{inboxDot, personalDot}, nil, false, false); !errors.Is(err, ErrInvalidFolderName) {
			t.Fatalf("err = %v, want ErrInvalidFolderName", err)
		}
	})
}

func TestGmailReparentFolderIMAPSync(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{})
	box, acct := env.addAccount("reparent@gmail.test", ProviderGmail, "imap.gmail.com")
	seedGmailMailboxes(t, box, env.clk.Now())
	for _, extra := range []string{"Personal", "Foy Vance", "Foy Vance/Tour", "INBOX/TW Labs/Sub"} {
		if err := box.CreateMailbox(extra); err != nil {
			t.Fatalf("CreateMailbox(%q): %v", extra, err)
		}
	}
	if _, err := box.DeliverMessage("Foy Vance", fakemail.SeedMessage{
		From:    "fan@example.test",
		To:      []string{box.Username()},
		Subject: "Concert tickets",
		Body:    "Front row",
		Date:    env.clk.Now(),
	}); err != nil {
		t.Fatalf("DeliverMessage(Foy Vance): %v", err)
	}
	if _, err := box.DeliverMessage("Foy Vance/Tour", fakemail.SeedMessage{
		From:    "fan@example.test",
		To:      []string{box.Username()},
		Subject: "Tour dates",
		Body:    "Dublin",
		Date:    env.clk.Now(),
	}); err != nil {
		t.Fatalf("DeliverMessage(Foy Vance/Tour): %v", err)
	}
	env.syncAndWait(acct.ID)

	before := env.listFoldersByIMAPName(acct.ID)
	inbox := before["INBOX"]
	personal := before["Personal"]
	foy := before["Foy Vance"]
	foyTour := before["Foy Vance/Tour"]
	twLabs := before["INBOX/TW Labs"]
	twSub := before["INBOX/TW Labs/Sub"]

	var (
		cmdMu      sync.Mutex
		renameArgs []string
	)
	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd == "RENAME" {
			cmdMu.Lock()
			renameArgs = append(renameArgs, args)
			cmdMu.Unlock()
		}
	})
	popRenames := func() []string {
		cmdMu.Lock()
		defer cmdMu.Unlock()
		out := slices.Clone(renameArgs)
		renameArgs = nil
		return out
	}

	// 1. Nest "Foy Vance" (with child "Tour") under "Personal" -> RENAME "Foy Vance" "Personal/Foy Vance".
	nested, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  personal.ID,
	})
	if err != nil {
		t.Fatalf("nest Foy Vance under Personal: %v", err)
	}
	if nested.ID != foy.ID || nested.IMAPName != "Personal/Foy Vance" || nested.DisplayName != "Foy Vance" || nested.ParentID != personal.ID {
		t.Fatalf("nested = %+v, want Personal/Foy Vance under %s", nested, personal.ID)
	}
	gotRenames := popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"Foy Vance"`) || !strings.Contains(gotRenames[0], `"Personal/Foy Vance"`) {
		t.Fatalf("rename args = %v, want RENAME \"Foy Vance\" \"Personal/Foy Vance\"", gotRenames)
	}
	afterNest := env.listFoldersByIMAPName(acct.ID)
	if afterNest["Personal/Foy Vance/Tour"].ID != foyTour.ID || afterNest["Personal/Foy Vance/Tour"].ParentID != foy.ID {
		t.Fatalf("descendant after nest = %+v, want ID %s under %s", afterNest["Personal/Foy Vance/Tour"], foyTour.ID, foy.ID)
	}

	// 2. No-op move (already under Personal) issues zero IMAP RENAME commands.
	noopRes, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  personal.ID,
	})
	if err != nil {
		t.Fatalf("no-op move onto Personal: %v", err)
	}
	if noopRes.IMAPName != "Personal/Foy Vance" {
		t.Fatalf("no-op res = %+v", noopRes)
	}
	if got := popRenames(); len(got) != 0 {
		t.Fatalf("no-op move issued unexpected RENAME: %v", got)
	}

	// 3. Move "Personal/Foy Vance" onto Inbox -> RENAME "Personal/Foy Vance" "Foy Vance".
	promoted, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  inbox.ID,
	})
	if err != nil {
		t.Fatalf("move Personal/Foy Vance onto Inbox: %v", err)
	}
	if promoted.ID != foy.ID || promoted.IMAPName != "Foy Vance" || promoted.ParentID != "" {
		t.Fatalf("promoted = %+v, want top-level Foy Vance", promoted)
	}
	gotRenames = popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"Personal/Foy Vance"`) || !strings.Contains(gotRenames[0], `"Foy Vance"`) {
		t.Fatalf("rename args = %v, want RENAME \"Personal/Foy Vance\" \"Foy Vance\"", gotRenames)
	}
	afterPromote := env.listFoldersByIMAPName(acct.ID)
	if afterPromote["Foy Vance/Tour"].ID != foyTour.ID || afterPromote["Foy Vance/Tour"].ParentID != foy.ID {
		t.Fatalf("descendant after promote = %+v, want ID %s under %s", afterPromote["Foy Vance/Tour"], foyTour.ID, foy.ID)
	}

	// 4. Move legacy "INBOX/TW Labs" (with child) onto Inbox -> RENAME "INBOX/TW Labs" "TW Labs".
	cleaned, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, twLabs.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  inbox.ID,
	})
	if err != nil {
		t.Fatalf("clean legacy INBOX/TW Labs: %v", err)
	}
	if cleaned.ID != twLabs.ID || cleaned.IMAPName != "TW Labs" || cleaned.DisplayName != "TW Labs" || cleaned.ParentID != "" {
		t.Fatalf("cleaned = %+v, want top-level TW Labs", cleaned)
	}
	gotRenames = popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"INBOX/TW Labs"`) || !strings.Contains(gotRenames[0], `"TW Labs"`) {
		t.Fatalf("rename args = %v, want RENAME \"INBOX/TW Labs\" \"TW Labs\"", gotRenames)
	}
	afterClean := env.listFoldersByIMAPName(acct.ID)
	if afterClean["TW Labs/Sub"].ID != twSub.ID || afterClean["TW Labs/Sub"].ParentID != twLabs.ID {
		t.Fatalf("legacy child after clean = %+v, want ID %s under %s", afterClean["TW Labs/Sub"], twSub.ID, twLabs.ID)
	}

	// 5. Follow-up sync preserves IDs and messages in every moved folder.
	env.syncAndWait(acct.ID)
	synced := env.listFoldersByIMAPName(acct.ID)
	if synced["Foy Vance"].ID != foy.ID || synced["Foy Vance"].TotalCount != 1 {
		t.Fatalf("synced Foy Vance = %+v, want ID %s with 1 message", synced["Foy Vance"], foy.ID)
	}
	if synced["Foy Vance/Tour"].ID != foyTour.ID || synced["Foy Vance/Tour"].TotalCount != 1 {
		t.Fatalf("synced Foy Vance/Tour = %+v, want ID %s with 1 message", synced["Foy Vance/Tour"], foyTour.ID)
	}
	if synced["TW Labs"].ID != twLabs.ID || synced["TW Labs"].TotalCount != 1 {
		t.Fatalf("synced TW Labs = %+v, want ID %s with 1 message", synced["TW Labs"], twLabs.ID)
	}
}

func TestGmailRenameLegacyInboxFolderIMAPSync(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{})
	box, acct := env.addAccount("legacy-rename@gmail.test", ProviderGmail, "imap.gmail.com")
	seedGmailMailboxes(t, box, env.clk.Now())
	if err := box.CreateMailbox("INBOX/TW Labs/Sub"); err != nil {
		t.Fatalf("CreateMailbox(INBOX/TW Labs/Sub): %v", err)
	}
	if _, err := box.DeliverMessage("INBOX/TW Labs/Sub", fakemail.SeedMessage{
		From:    "team@example.test",
		To:      []string{box.Username()},
		Subject: "Nested legacy mail",
		Body:    "Still here",
		Date:    env.clk.Now(),
	}); err != nil {
		t.Fatalf("DeliverMessage(INBOX/TW Labs/Sub): %v", err)
	}
	env.syncAndWait(acct.ID)

	before := env.listFoldersByIMAPName(acct.ID)
	twLabs := before["INBOX/TW Labs"]
	twSub := before["INBOX/TW Labs/Sub"]

	var (
		cmdMu      sync.Mutex
		renameArgs []string
	)
	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd == "RENAME" {
			cmdMu.Lock()
			renameArgs = append(renameArgs, args)
			cmdMu.Unlock()
		}
	})
	popRenames := func() []string {
		cmdMu.Lock()
		defer cmdMu.Unlock()
		out := slices.Clone(renameArgs)
		renameArgs = nil
		return out
	}

	// 1. Renaming a deeper child under INBOX/TW Labs preserves "INBOX/TW Labs/".
	renamedChild, err := env.svc.RenameFolder(t.Context(), env.wsID, env.userID, twSub.ID, "Child")
	if err != nil {
		t.Fatalf("RenameFolder(INBOX/TW Labs/Sub -> Child): %v", err)
	}
	if renamedChild.ID != twSub.ID || renamedChild.IMAPName != "INBOX/TW Labs/Child" || renamedChild.DisplayName != "Child" || renamedChild.ParentID != twLabs.ID {
		t.Fatalf("renamedChild = %+v, want INBOX/TW Labs/Child under %s", renamedChild, twLabs.ID)
	}
	gotRenames := popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"INBOX/TW Labs/Sub"`) || !strings.Contains(gotRenames[0], `"INBOX/TW Labs/Child"`) {
		t.Fatalf("deeper child rename args = %v, want RENAME \"INBOX/TW Labs/Sub\" \"INBOX/TW Labs/Child\"", gotRenames)
	}

	// 2. Renaming the direct INBOX child "INBOX/TW Labs" strips "INBOX/" and carries its descendant.
	renamedParent, err := env.svc.RenameFolder(t.Context(), env.wsID, env.userID, twLabs.ID, "Tumbleweed")
	if err != nil {
		t.Fatalf("RenameFolder(INBOX/TW Labs -> Tumbleweed): %v", err)
	}
	if renamedParent.ID != twLabs.ID || renamedParent.IMAPName != "Tumbleweed" || renamedParent.DisplayName != "Tumbleweed" || renamedParent.ParentID != "" {
		t.Fatalf("renamedParent = %+v, want top-level Tumbleweed", renamedParent)
	}
	gotRenames = popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"INBOX/TW Labs"`) || !strings.Contains(gotRenames[0], `"Tumbleweed"`) {
		t.Fatalf("direct child rename args = %v, want RENAME \"INBOX/TW Labs\" \"Tumbleweed\"", gotRenames)
	}

	after := env.listFoldersByIMAPName(acct.ID)
	if after["Tumbleweed/Child"].ID != twSub.ID || after["Tumbleweed/Child"].ParentID != twLabs.ID {
		t.Fatalf("descendant after legacy parent rename = %+v, want ID %s under %s", after["Tumbleweed/Child"], twSub.ID, twLabs.ID)
	}

	// Follow-up sync preserves both folders, their IDs, and their messages.
	env.syncAndWait(acct.ID)
	synced := env.listFoldersByIMAPName(acct.ID)
	if synced["Tumbleweed"].ID != twLabs.ID || synced["Tumbleweed"].TotalCount != 1 {
		t.Fatalf("synced Tumbleweed = %+v, want ID %s with 1 message", synced["Tumbleweed"], twLabs.ID)
	}
	if synced["Tumbleweed/Child"].ID != twSub.ID || synced["Tumbleweed/Child"].TotalCount != 1 {
		t.Fatalf("synced Tumbleweed/Child = %+v, want ID %s with 1 message", synced["Tumbleweed/Child"], twSub.ID)
	}
}

func TestReparentFolderValidationRejectsInvalidMoves(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{})
	box1, acct1 := env.addAccount("one@gmail.test", ProviderGmail, "imap.gmail.com")
	seedGmailMailboxes(t, box1, env.clk.Now())
	for _, extra := range []string{"Personal", "Events/Dup", "Dup"} {
		if err := box1.CreateMailbox(extra); err != nil {
			t.Fatalf("CreateMailbox(%q): %v", extra, err)
		}
	}
	if err := box1.CreateMailbox("Snoozed", imap.MailboxAttr(`\Snoozed`)); err != nil {
		t.Fatal(err)
	}
	box2, acct2 := env.addAccount("two@gmail.test", ProviderGmail, "imap.gmail.com")
	if err := box2.CreateMailbox("OtherPersonal"); err != nil {
		t.Fatal(err)
	}
	env.syncAndWait(acct1.ID)
	env.syncAndWait(acct2.ID)

	f1 := env.listFoldersByIMAPName(acct1.ID)
	f2 := env.listFoldersByIMAPName(acct2.ID)

	var (
		cmdMu       sync.Mutex
		renameCount int
	)
	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd == "RENAME" {
			cmdMu.Lock()
			renameCount++
			cmdMu.Unlock()
		}
	})

	// Protected source folders -> ErrFolderProtected.
	for _, name := range []string{"INBOX", "[Gmail]/Sent Mail", "[Gmail]/Drafts", "[Gmail]/All Mail", "[Gmail]/Spam", "[Gmail]/Trash", "Snoozed"} {
		_, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, f1[name].ID, UpdateFolderParams{
			ParentFolderSet: true,
			ParentFolderID:  f1["Personal"].ID,
		})
		if !errors.Is(err, ErrFolderProtected) {
			t.Errorf("moving protected %q err = %v, want ErrFolderProtected", name, err)
		}
	}

	// Non-Inbox built-in role destinations -> ErrFolderProtected.
	for _, name := range []string{"[Gmail]/Sent Mail", "[Gmail]/Drafts", "[Gmail]/All Mail", "[Gmail]/Spam", "[Gmail]/Trash", "Snoozed"} {
		_, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, f1["Personal"].ID, UpdateFolderParams{
			ParentFolderSet: true,
			ParentFolderID:  f1[name].ID,
		})
		if !errors.Is(err, ErrFolderProtected) {
			t.Errorf("moving into protected dest %q err = %v, want ErrFolderProtected", name, err)
		}
	}

	// Self and descendant cycle -> ErrFolderMoveCycle.
	if _, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, f1["Events"].ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  f1["Events"].ID,
	}); !errors.Is(err, ErrFolderMoveCycle) {
		t.Errorf("self move err = %v, want ErrFolderMoveCycle", err)
	}
	if _, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, f1["Events"].ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  f1["Events/2026"].ID,
	}); !errors.Is(err, ErrFolderMoveCycle) {
		t.Errorf("descendant move err = %v, want ErrFolderMoveCycle", err)
	}

	// Cross-account destination -> ErrFolderNotFound.
	if _, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, f1["Personal"].ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  f2["OtherPersonal"].ID,
	}); !errors.Is(err, ErrFolderNotFound) {
		t.Errorf("cross-account move err = %v, want ErrFolderNotFound", err)
	}

	// Empty update (neither name nor parent_folder_id set) -> ErrInvalidFolderUpdate.
	if _, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, f1["Personal"].ID, UpdateFolderParams{}); !errors.Is(err, ErrInvalidFolderUpdate) {
		t.Errorf("empty update err = %v, want ErrInvalidFolderUpdate", err)
	}

	cmdMu.Lock()
	gotBeforeCollision := renameCount
	cmdMu.Unlock()
	if gotBeforeCollision != 0 {
		t.Errorf("expected 0 IMAP RENAMEs before collision check, got %d", gotBeforeCollision)
	}

	// Sibling name collision -> ErrFolderExists.
	if _, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, f1["Dup"].ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  f1["Events"].ID,
	}); !errors.Is(err, ErrFolderExists) {
		t.Errorf("sibling collision err = %v, want ErrFolderExists", err)
	}
}

func TestPOP3ReparentFolder(t *testing.T) {
	t.Parallel()
	h := newPOP3Harness(t, pop3HarnessOptions{})
	ctx := t.Context()

	personal, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Personal"})
	if err != nil {
		t.Fatal(err)
	}
	foy, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Foy Vance"})
	if err != nil {
		t.Fatal(err)
	}
	tour, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Tour", ParentFolderID: foy.ID})
	if err != nil {
		t.Fatal(err)
	}
	dup, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{AccountID: h.acctID, Name: "Foy Vance", ParentFolderID: personal.ID})
	if err != nil {
		t.Fatal(err)
	}

	// Deliver and move a message into Foy Vance to verify messages stay attached.
	h.deliver("POP3 message")
	h.mustSync()
	msgs := h.messages()
	if len(msgs) != 1 {
		t.Fatalf("messages = %d, want 1", len(msgs))
	}
	if _, err := h.svc.ActOnMessages(ctx, h.ws, h.userID, MessageActionParams{
		Action:              "move",
		MessageIDs:          []string{msgs[0].ID},
		DestinationFolderID: foy.ID,
	}); err != nil {
		t.Fatalf("move message into Foy Vance: %v", err)
	}

	// Collision when Personal/Foy Vance already exists.
	if _, err := h.svc.UpdateFolder(ctx, h.ws, h.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  personal.ID,
	}); !errors.Is(err, ErrFolderExists) {
		t.Fatalf("collision err = %v, want ErrFolderExists", err)
	}

	// Delete colliding sibling, then nest Foy Vance under Personal.
	if err := h.svc.DeleteFolder(ctx, h.ws, h.userID, dup.ID); err != nil {
		t.Fatal(err)
	}
	nested, err := h.svc.UpdateFolder(ctx, h.ws, h.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  personal.ID,
	})
	if err != nil {
		t.Fatalf("POP3 nest: %v", err)
	}
	if nested.ID != foy.ID || nested.IMAPName != "Personal/Foy Vance" || nested.ParentID != personal.ID {
		t.Fatalf("nested = %+v", nested)
	}

	// Descendant moved along and message stayed in Foy Vance.
	all, err := h.svc.ListFolders(ctx, h.ws, h.acctID)
	if err != nil {
		t.Fatal(err)
	}
	byID := make(map[string]MailFolderResource, len(all))
	for _, f := range all {
		byID[f.ID] = f
	}
	if byID[tour.ID].IMAPName != "Personal/Foy Vance/Tour" || byID[tour.ID].ParentID != foy.ID {
		t.Fatalf("descendant = %+v", byID[tour.ID])
	}
	if got := h.messages(); len(got) != 1 || got[0].FolderID != foy.ID {
		t.Fatalf("messages after POP3 nest = %+v, want folder %s", got, foy.ID)
	}

	// Reject cycle and non-Inbox role destination.
	if _, err := h.svc.UpdateFolder(ctx, h.ws, h.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  tour.ID,
	}); !errors.Is(err, ErrFolderMoveCycle) {
		t.Fatalf("POP3 cycle err = %v, want ErrFolderMoveCycle", err)
	}
	if _, err := h.svc.UpdateFolder(ctx, h.ws, h.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  h.folder(RoleTrash).ID,
	}); !errors.Is(err, ErrFolderProtected) {
		t.Fatalf("POP3 Trash dest err = %v, want ErrFolderProtected", err)
	}

	// Move back to top-level via Inbox ID.
	promoted, err := h.svc.UpdateFolder(ctx, h.ws, h.userID, foy.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  h.folder(RoleInbox).ID,
	})
	if err != nil {
		t.Fatalf("POP3 promote to Inbox: %v", err)
	}
	if promoted.ID != foy.ID || promoted.IMAPName != "Foy Vance" || promoted.ParentID != "" {
		t.Fatalf("promoted = %+v", promoted)
	}

	// Creating under Inbox stores top-level name (no INBOX/ prefix), matching
	// updateLocalFolder and Gmail CreateFolder, and non-Inbox role parents are rejected.
	underInbox, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{
		AccountID:      h.acctID,
		Name:           "Taxes",
		ParentFolderID: h.folder(RoleInbox).ID,
	})
	if err != nil {
		t.Fatalf("POP3 CreateFolder under Inbox: %v", err)
	}
	if underInbox.IMAPName != "Taxes" || underInbox.DisplayName != "Taxes" || underInbox.ParentID != "" {
		t.Fatalf("underInbox = %+v, want top-level Taxes", underInbox)
	}
	for _, role := range []string{RoleTrash, RoleSent, RoleDrafts} {
		if _, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{
			AccountID:      h.acctID,
			Name:           "Blocked",
			ParentFolderID: h.folder(role).ID,
		}); !errors.Is(err, ErrFolderProtected) {
			t.Fatalf("POP3 CreateFolder under %s err = %v, want ErrFolderProtected", role, err)
		}
	}
	nestedTaxes, err := h.svc.CreateFolder(ctx, h.ws, h.userID, CreateFolderParams{
		AccountID:      h.acctID,
		Name:           "Taxes",
		ParentFolderID: personal.ID,
	})
	if err != nil {
		t.Fatalf("POP3 CreateFolder(Personal/Taxes): %v", err)
	}
	if _, err := h.svc.UpdateFolder(ctx, h.ws, h.userID, nestedTaxes.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  h.folder(RoleInbox).ID,
	}); !errors.Is(err, ErrFolderExists) {
		t.Fatalf("moving Personal/Taxes onto Inbox when Taxes was created under Inbox: err = %v, want ErrFolderExists", err)
	}
}

func TestReparentFolderPreservesWildcardsAndTrailingSpaces(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{})
	box, acct := env.addAccount("special-names@gmail.test", ProviderGmail, "imap.gmail.com")
	for _, mb := range []string{"Personal", "50% Off", "VIP*", "Foo "} {
		if err := box.CreateMailbox(mb); err != nil {
			t.Fatalf("CreateMailbox(%q): %v", mb, err)
		}
	}
	env.syncAndWait(acct.ID)

	before := env.listFoldersByIMAPName(acct.ID)
	inbox := before["INBOX"]
	personal := before["Personal"]

	var (
		cmdMu      sync.Mutex
		renameArgs []string
	)
	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd == "RENAME" {
			cmdMu.Lock()
			renameArgs = append(renameArgs, args)
			cmdMu.Unlock()
		}
	})
	popRenames := func() []string {
		cmdMu.Lock()
		defer cmdMu.Unlock()
		out := slices.Clone(renameArgs)
		renameArgs = nil
		return out
	}

	// No-op move of "Foo " onto Inbox must NOT trim spaces or issue a RENAME.
	noopFoo, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, before["Foo "].ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  inbox.ID,
	})
	if err != nil {
		t.Fatalf("no-op move of Foo : %v", err)
	}
	if noopFoo.IMAPName != "Foo " {
		t.Fatalf("noopFoo.IMAPName = %q, want %q", noopFoo.IMAPName, "Foo ")
	}
	if got := popRenames(); len(got) != 0 {
		t.Fatalf("no-op move of \"Foo \" issued unexpected RENAME: %v", got)
	}

	// Pure moves preserve "%", "*", and trailing spaces verbatim.
	for _, name := range []string{"50% Off", "VIP*", "Foo "} {
		moved, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, before[name].ID, UpdateFolderParams{
			ParentFolderSet: true,
			ParentFolderID:  personal.ID,
		})
		if err != nil {
			t.Fatalf("move %q under Personal: %v", name, err)
		}
		want := "Personal/" + name
		if moved.IMAPName != want || moved.ParentID != personal.ID {
			t.Fatalf("moved %q = %+v, want IMAPName %q under %s", name, moved, want, personal.ID)
		}
		got := popRenames()
		if len(got) != 1 || !strings.Contains(got[0], `"`+name+`"`) || !strings.Contains(got[0], `"`+want+`"`) {
			t.Fatalf("move %q rename args = %v, want %q -> %q", name, got, name, want)
		}
	}
}

func TestInboxDotNamespaceReparentFolderIMAPSync(t *testing.T) {
	t.Parallel()
	env := newGmailFolderTestEnv(t, fakemail.Options{
		PersonalNamespace: &imap.NamespaceDescriptor{Prefix: "INBOX.", Delim: '.'},
	})
	box, acct := env.addAccount("dot@example.test", ProviderGeneric, "imap.example.test")
	for _, mb := range []string{"INBOX.Work", "INBOX.Work.Sub", "INBOX.Work.Sub.Deep", "INBOX.Projects"} {
		if err := box.CreateMailbox(mb); err != nil {
			t.Fatalf("CreateMailbox(%q): %v", mb, err)
		}
	}
	env.syncAndWait(acct.ID)

	before := env.listFoldersByIMAPName(acct.ID)
	inbox := before["INBOX"]
	sub := before["INBOX.Work.Sub"]
	deep := before["INBOX.Work.Sub.Deep"]
	projects := before["INBOX.Projects"]
	if sub.Delimiter != "." {
		t.Fatalf("expected dot delimiter, got %q", sub.Delimiter)
	}

	var (
		cmdMu      sync.Mutex
		renameArgs []string
	)
	env.fakeIMAP.SetBeforeCommand(func(cmd, mailbox, args string) {
		if cmd == "RENAME" {
			cmdMu.Lock()
			renameArgs = append(renameArgs, args)
			cmdMu.Unlock()
		}
	})
	popRenames := func() []string {
		cmdMu.Lock()
		defer cmdMu.Unlock()
		out := slices.Clone(renameArgs)
		renameArgs = nil
		return out
	}

	// Promote INBOX.Work.Sub onto Inbox -> RENAME "INBOX.Work.Sub" "INBOX.Sub".
	promoted, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, sub.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  inbox.ID,
	})
	if err != nil {
		t.Fatalf("promote INBOX.Work.Sub to Inbox: %v", err)
	}
	if promoted.ID != sub.ID || promoted.IMAPName != "INBOX.Sub" || promoted.DisplayName != "Sub" || promoted.ParentID != inbox.ID {
		t.Fatalf("promoted = %+v, want INBOX.Sub under %s", promoted, inbox.ID)
	}
	gotRenames := popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"INBOX.Work.Sub"`) || !strings.Contains(gotRenames[0], `"INBOX.Sub"`) {
		t.Fatalf("rename args = %v, want RENAME \"INBOX.Work.Sub\" \"INBOX.Sub\"", gotRenames)
	}
	afterPromote := env.listFoldersByIMAPName(acct.ID)
	if afterPromote["INBOX.Sub.Deep"].ID != deep.ID || afterPromote["INBOX.Sub.Deep"].ParentID != sub.ID {
		t.Fatalf("descendant after promote = %+v, want ID %s under %s", afterPromote["INBOX.Sub.Deep"], deep.ID, sub.ID)
	}

	// No-op move of INBOX.Sub onto Inbox issues zero RENAMEs.
	if _, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, sub.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  inbox.ID,
	}); err != nil {
		t.Fatalf("no-op promote INBOX.Sub: %v", err)
	}
	if got := popRenames(); len(got) != 0 {
		t.Fatalf("no-op move issued unexpected RENAME: %v", got)
	}

	// Nest INBOX.Sub under INBOX.Projects -> RENAME "INBOX.Sub" "INBOX.Projects.Sub".
	nested, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, sub.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  projects.ID,
	})
	if err != nil {
		t.Fatalf("nest INBOX.Sub under INBOX.Projects: %v", err)
	}
	if nested.IMAPName != "INBOX.Projects.Sub" || nested.ParentID != projects.ID {
		t.Fatalf("nested = %+v, want INBOX.Projects.Sub under %s", nested, projects.ID)
	}
	gotRenames = popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"INBOX.Sub"`) || !strings.Contains(gotRenames[0], `"INBOX.Projects.Sub"`) {
		t.Fatalf("rename args = %v, want RENAME \"INBOX.Sub\" \"INBOX.Projects.Sub\"", gotRenames)
	}

	// Promote back to top-level with explicit empty/null parent -> RENAME "INBOX.Projects.Sub" "INBOX.Sub".
	promotedAgain, err := env.svc.UpdateFolder(t.Context(), env.wsID, env.userID, sub.ID, UpdateFolderParams{
		ParentFolderSet: true,
		ParentFolderID:  "",
	})
	if err != nil {
		t.Fatalf("promote via null parent: %v", err)
	}
	if promotedAgain.IMAPName != "INBOX.Sub" || promotedAgain.ParentID != inbox.ID {
		t.Fatalf("promotedAgain = %+v, want INBOX.Sub under %s", promotedAgain, inbox.ID)
	}
	gotRenames = popRenames()
	if len(gotRenames) != 1 || !strings.Contains(gotRenames[0], `"INBOX.Projects.Sub"`) || !strings.Contains(gotRenames[0], `"INBOX.Sub"`) {
		t.Fatalf("rename args = %v, want RENAME \"INBOX.Projects.Sub\" \"INBOX.Sub\"", gotRenames)
	}
}
