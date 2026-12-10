package mail_test

import (
	"database/sql"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func boolPtr(b bool) *bool { return &b }

func seedRuleAccount(t *testing.T, store *db.Store, wsID, name, email string) string {
	t.Helper()
	acctID := id.MustNew(id.PrefixMailAccount)
	now := db.FormatTime(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	if _, err := store.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_accounts (id, workspace_id, name, email, color, provider, imap_host, imap_port, imap_security, imap_username, credential_cipher, state, created_at, updated_at)
		 VALUES (?, ?, ?, ?, '#3b82f6', 'generic', 'imap.example.test', 993, 'tls', ?, 'cipher', 'ready', ?, ?)`,
		acctID, wsID, name, email, email, now, now); err != nil {
		t.Fatalf("seedAccount %s: %v", name, err)
	}
	return acctID
}

func seedRuleFolder(t *testing.T, store *db.Store, wsID, accountID, name, role string, selectable bool) string {
	t.Helper()
	folderID := id.MustNew(id.PrefixMailFolder)
	now := db.FormatTime(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	sel := 0
	if selectable {
		sel = 1
	}
	if _, err := store.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, selectable, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, '/', ?, ?, ?, ?, ?)`,
		folderID, wsID, accountID, name, name, role, role, sel, now, now); err != nil {
		t.Fatalf("seedFolder %s: %v", name, err)
	}
	return folderID
}

func TestListHeadersExtraction(t *testing.T) {
	t.Parallel()

	t.Run("full message with folded RFC2047 List-Id and multiline List-Unsubscribe", func(t *testing.T) {
		raw := "From: News <news@example.test>\r\n" +
			"To: alice@example.test\r\n" +
			"Subject: Weekly Digest\r\n" +
			"List-Id: =?UTF-8?Q?Engineering_Updates?=\r\n" +
			" <eng-updates.lists.example.test>\r\n" +
			"List-Unsubscribe: <mailto:unsub@lists.example.test>,\r\n" +
			" <https://lists.example.test/unsub?token=abc>\r\n" +
			"Content-Type: text/plain; charset=utf-8\r\n" +
			"\r\n" +
			"Hello world\r\n"

		lh := mail.ExtractListHeaders([]byte(raw))
		wantListID := "Engineering Updates <eng-updates.lists.example.test>"
		wantUnsub := "<mailto:unsub@lists.example.test>, <https://lists.example.test/unsub?token=abc>"
		if lh.ListID != wantListID {
			t.Fatalf("ExtractListHeaders.ListID = %q, want %q", lh.ListID, wantListID)
		}
		if lh.ListUnsubscribe != wantUnsub {
			t.Fatalf("ExtractListHeaders.ListUnsubscribe = %q, want %q", lh.ListUnsubscribe, wantUnsub)
		}

		parsed, err := mail.ParseMIME([]byte(raw))
		if err != nil {
			t.Fatalf("ParseMIME: %v", err)
		}
		if parsed.ListID != wantListID || parsed.ListUnsubscribe != wantUnsub {
			t.Fatalf("ParseMIME list headers = (%q, %q), want (%q, %q)", parsed.ListID, parsed.ListUnsubscribe, wantListID, wantUnsub)
		}
	})

	t.Run("header-only block without trailing blank line", func(t *testing.T) {
		rawHeaderOnly := "From: alerts@ci.example.test\r\n" +
			"List-ID: <builds.ci.example.test>\r\n" +
			"list-unsubscribe: <https://ci.example.test/unsub>"

		lh := mail.ExtractListHeaders([]byte(rawHeaderOnly))
		if lh.ListID != "<builds.ci.example.test>" {
			t.Fatalf("ListID = %q, want <builds.ci.example.test>", lh.ListID)
		}
		if lh.ListUnsubscribe != "<https://ci.example.test/unsub>" {
			t.Fatalf("ListUnsubscribe = %q, want <https://ci.example.test/unsub>", lh.ListUnsubscribe)
		}
	})

	t.Run("malformed header falls back to tolerant scanner", func(t *testing.T) {
		raw := "Not-A-Valid-Header-Line\r\n" +
			"List-Id: \"Daily Notes\"\r\n" +
			"\t<notes.example.test>\r\n" +
			"List-Unsubscribe: <mailto:leave@example.test>\r\n" +
			"\r\n" +
			"Body line\r\n"

		lh := mail.ExtractListHeaders([]byte(raw))
		if lh.ListID != `"Daily Notes" <notes.example.test>` {
			t.Fatalf("fallback ListID = %q", lh.ListID)
		}
		if lh.ListUnsubscribe != "<mailto:leave@example.test>" {
			t.Fatalf("fallback ListUnsubscribe = %q", lh.ListUnsubscribe)
		}
	})

	t.Run("message without list headers returns empty", func(t *testing.T) {
		raw := "From: a@example.test\r\nSubject: Plain\r\n\r\nHi\r\n"
		lh := mail.ExtractListHeaders([]byte(raw))
		if lh.ListID != "" || lh.ListUnsubscribe != "" {
			t.Fatalf("expected empty list headers, got %+v", lh)
		}
	})
}

func TestMailRuleValidation(t *testing.T) {
	t.Parallel()
	svc, store, _, userID, workspaceID := newTestMailService(t, nil, false)
	acct1 := seedRuleAccount(t, store, workspaceID, "Work", "alice@work.test")
	acct2 := seedRuleAccount(t, store, workspaceID, "Personal", "alice@personal.test")

	validFolder := seedRuleFolder(t, store, workspaceID, acct1, "Receipts", "", true)
	otherAcctFolder := seedRuleFolder(t, store, workspaceID, acct2, "Bills", "", true)
	nonSelectable := seedRuleFolder(t, store, workspaceID, acct1, "Container", "", false)
	snoozedFolder := seedRuleFolder(t, store, workspaceID, acct1, "Snoozed", mail.RoleSnoozed, true)
	draftsFolder := seedRuleFolder(t, store, workspaceID, acct1, "Drafts", mail.RoleDrafts, true)
	sentFolder := seedRuleFolder(t, store, workspaceID, acct1, "Sent", mail.RoleSent, true)
	archiveFolder := seedRuleFolder(t, store, workspaceID, acct1, "Archive", mail.RoleArchive, true)

	validConds := []mail.MailRuleCondition{{Field: mail.RuleFieldFrom, Operator: mail.RuleOpContains, Value: "billing@example.test"}}
	validActs := []mail.MailRuleAction{{Type: mail.RuleActionStar}}

	cases := []struct {
		name    string
		params  mail.CreateMailRuleParams
		wantErr error
	}{
		{
			name:    "empty name",
			params:  mail.CreateMailRuleParams{Name: "   ", MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "name too long",
			params:  mail.CreateMailRuleParams{Name: strings.Repeat("a", 101), MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "invalid utf8 name",
			params:  mail.CreateMailRuleParams{Name: string([]byte{0xff, 0xfe}), MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "invalid match mode",
			params:  mail.CreateMailRuleParams{Name: "Bad mode", MatchMode: "none", Conditions: validConds, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "zero conditions",
			params:  mail.CreateMailRuleParams{Name: "No conds", MatchMode: mail.RuleMatchAll, Conditions: nil, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name: "too many conditions (21)",
			params: func() mail.CreateMailRuleParams {
				conds := make([]mail.MailRuleCondition, 21)
				for i := range conds {
					conds[i] = mail.MailRuleCondition{Field: mail.RuleFieldSubject, Operator: mail.RuleOpContains, Value: "x"}
				}
				return mail.CreateMailRuleParams{Name: "21 conds", MatchMode: mail.RuleMatchAll, Conditions: conds, Actions: validActs}
			}(),
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "boolean op on text field",
			params:  mail.CreateMailRuleParams{Name: "Bad op", MatchMode: mail.RuleMatchAll, Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldFrom, Operator: mail.RuleOpIsTrue}}, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "text op on has_attachment",
			params:  mail.CreateMailRuleParams{Name: "Bad att op", MatchMode: mail.RuleMatchAll, Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldHasAttachment, Operator: mail.RuleOpContains, Value: "yes"}}, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "empty value on text op",
			params:  mail.CreateMailRuleParams{Name: "Empty val", MatchMode: mail.RuleMatchAll, Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldSubject, Operator: mail.RuleOpEquals, Value: "   "}}, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "empty value on mailing_list text op",
			params:  mail.CreateMailRuleParams{Name: "Empty list val", MatchMode: mail.RuleMatchAll, Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpContains, Value: ""}}, Actions: validActs},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "zero actions",
			params:  mail.CreateMailRuleParams{Name: "No acts", MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: nil},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "duplicate action type",
			params:  mail.CreateMailRuleParams{Name: "Dup star", MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionStar}, {Type: mail.RuleActionStar}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "two move actions archive+trash",
			params:  mail.CreateMailRuleParams{Name: "Two moves", MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionArchive}, {Type: mail.RuleActionTrash}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "two move actions move_to_folder+archive",
			params:  mail.CreateMailRuleParams{Name: "Move+Archive", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: validFolder}, {Type: mail.RuleActionArchive}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "pin combined with archive",
			params:  mail.CreateMailRuleParams{Name: "Pin+Archive", MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionPin}, {Type: mail.RuleActionArchive}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "pin combined with trash",
			params:  mail.CreateMailRuleParams{Name: "Pin+Trash", MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionPin}, {Type: mail.RuleActionTrash}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "pin combined with move_to_folder",
			params:  mail.CreateMailRuleParams{Name: "Pin+Move", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionPin}, {Type: mail.RuleActionMoveToFolder, FolderID: validFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "move_to_folder without mail_account_id",
			params:  mail.CreateMailRuleParams{Name: "No acct", MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: validFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "move_to_folder without folder_id",
			params:  mail.CreateMailRuleParams{Name: "No folder", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "non-move action with folder_id",
			params:  mail.CreateMailRuleParams{Name: "Archive with folder", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionArchive, FolderID: validFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "move_to_folder cross-account folder in same workspace",
			params:  mail.CreateMailRuleParams{Name: "Wrong acct folder", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: otherAcctFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "move_to_folder non-selectable folder",
			params:  mail.CreateMailRuleParams{Name: "Non-selectable", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: nonSelectable}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "move_to_folder snoozed role forbidden",
			params:  mail.CreateMailRuleParams{Name: "Snoozed", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: snoozedFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "move_to_folder drafts role forbidden",
			params:  mail.CreateMailRuleParams{Name: "Drafts", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: draftsFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "move_to_folder sent role forbidden",
			params:  mail.CreateMailRuleParams{Name: "Sent", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: sentFolder}}},
			wantErr: mail.ErrInvalidRule,
		},
		{
			name:    "unknown mail_account_id",
			params:  mail.CreateMailRuleParams{Name: "Missing acct", MailAccountID: id.MustNew(id.PrefixMailAccount), MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: validActs},
			wantErr: mail.ErrAccountNotFound,
		},
		{
			name:    "unknown folder_id",
			params:  mail.CreateMailRuleParams{Name: "Missing folder", MailAccountID: acct1, MatchMode: mail.RuleMatchAll, Conditions: validConds, Actions: []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: id.MustNew(id.PrefixMailFolder)}}},
			wantErr: mail.ErrFolderNotFound,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.CreateRule(t.Context(), workspaceID, userID, tc.params)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("CreateRule(%s) err = %v, want %v", tc.name, err, tc.wantErr)
			}
		})
	}

	// Boundary accepted: 20 conditions, pin + star + mark_read, mailing_list boolean + text.
	conds20 := make([]mail.MailRuleCondition, 20)
	conds20[0] = mail.MailRuleCondition{Field: mail.RuleFieldHasAttachment, Operator: mail.RuleOpIsTrue}
	conds20[1] = mail.MailRuleCondition{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpIsFalse}
	conds20[2] = mail.MailRuleCondition{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpContains, Value: "news"}
	for i := 3; i < 20; i++ {
		conds20[i] = mail.MailRuleCondition{Field: mail.RuleFieldSubject, Operator: mail.RuleOpContains, Value: "k"}
	}
	if _, err := svc.CreateRule(t.Context(), workspaceID, userID, mail.CreateMailRuleParams{
		Name:       "Max valid",
		MatchMode:  mail.RuleMatchAny,
		Conditions: conds20,
		Actions:    []mail.MailRuleAction{{Type: mail.RuleActionPin}, {Type: mail.RuleActionStar}, {Type: mail.RuleActionMarkRead}},
	}); err != nil {
		t.Fatalf("valid 20-condition pin+star+mark_read rule failed: %v", err)
	}

	// Valid move_to_folder targeting Archive role folder.
	if _, err := svc.CreateRule(t.Context(), workspaceID, userID, mail.CreateMailRuleParams{
		Name:          "Move to Archive folder",
		MailAccountID: acct1,
		MatchMode:     mail.RuleMatchAll,
		Conditions:    validConds,
		Actions:       []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: archiveFolder}, {Type: mail.RuleActionMarkRead}},
	}); err != nil {
		t.Fatalf("valid move_to_folder(archive) failed: %v", err)
	}
}

func TestMailRuleEvaluator(t *testing.T) {
	t.Parallel()

	msg := mail.RuleEvalMessage{
		From:            []mail.MailAddress{{Name: "GitHub Notifications", Address: "notifications@github.com"}},
		To:              []mail.MailAddress{{Name: "Alice", Address: "alice@example.test"}},
		Cc:              []mail.MailAddress{{Name: "Platform Team", Address: "platform@example.test"}},
		Subject:         "[Outpost] PR #729 Ready for Review",
		TextBody:        "Please review the attached invoice PDF.",
		HasAttachments:  true,
		ListID:          "Outpost Repo <outpost.tumbleweedlabs.github.com>",
		ListUnsubscribe: "<mailto:unsub@github.com>, <https://github.com/unsub>",
	}

	plainMsg := mail.RuleEvalMessage{
		FromName:    "Bob",
		FromAddress: "bob@friend.test",
		Subject:     "Lunch?",
		TextBody:    "Tacos at noon",
	}

	cases := []struct {
		name    string
		rule    mail.MailRuleResource
		msg     mail.RuleEvalMessage
		acctID  string
		wantHit bool
	}{
		{
			name: "disabled rule never matches",
			rule: mail.MailRuleResource{
				Enabled:    false,
				MatchMode:  mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldSubject, Operator: mail.RuleOpContains, Value: "outpost"}},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: false,
		},
		{
			name: "account scope mismatch",
			rule: mail.MailRuleResource{
				Enabled:       true,
				MailAccountID: "mac_2",
				MatchMode:     mail.RuleMatchAll,
				Conditions:    []mail.MailRuleCondition{{Field: mail.RuleFieldSubject, Operator: mail.RuleOpContains, Value: "outpost"}},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: false,
		},
		{
			name: "from equals address case-insensitive",
			rule: mail.MailRuleResource{
				Enabled:    true,
				MatchMode:  mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldFrom, Operator: mail.RuleOpEquals, Value: "NOTIFICATIONS@GITHUB.COM"}},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "from starts_with display name and ends_with domain",
			rule: mail.MailRuleResource{
				Enabled:   true,
				MatchMode: mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{
					{Field: mail.RuleFieldFrom, Operator: mail.RuleOpStartsWith, Value: "github"},
					{Field: mail.RuleFieldFrom, Operator: mail.RuleOpEndsWith, Value: "@github.com"},
				},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "from not_contains rejects when sender contains needle",
			rule: mail.MailRuleResource{
				Enabled:    true,
				MatchMode:  mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldFrom, Operator: mail.RuleOpNotContains, Value: "github"}},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: false,
		},
		{
			name: "from not_contains matches when absent",
			rule: mail.MailRuleResource{
				Enabled:    true,
				MatchMode:  mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldFrom, Operator: mail.RuleOpNotContains, Value: "github"}},
			},
			msg:     plainMsg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "to_cc matches Cc address",
			rule: mail.MailRuleResource{
				Enabled:    true,
				MatchMode:  mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldToCC, Operator: mail.RuleOpEquals, Value: "platform@example.test"}},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "body contains case-insensitive and has_attachment is_true",
			rule: mail.MailRuleResource{
				Enabled:   true,
				MatchMode: mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{
					{Field: mail.RuleFieldBody, Operator: mail.RuleOpContains, Value: "INVOICE PDF"},
					{Field: mail.RuleFieldHasAttachment, Operator: mail.RuleOpIsTrue},
				},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "has_attachment is_false on plain message",
			rule: mail.MailRuleResource{
				Enabled:    true,
				MatchMode:  mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldHasAttachment, Operator: mail.RuleOpIsFalse}},
			},
			msg:     plainMsg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "mailing_list boolean is_true and text equals inner angle-bracket id",
			rule: mail.MailRuleResource{
				Enabled:   true,
				MatchMode: mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{
					{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpIsTrue},
					{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpEquals, Value: "outpost.tumbleweedlabs.github.com"},
					{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpContains, Value: "github.com/unsub"},
				},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "mailing_list is_false and not_contains on non-list message",
			rule: mail.MailRuleResource{
				Enabled:   true,
				MatchMode: mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{
					{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpIsFalse},
					{Field: mail.RuleFieldMailingList, Operator: mail.RuleOpNotContains, Value: "github"},
				},
			},
			msg:     plainMsg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "any match mode matches when only second condition hits",
			rule: mail.MailRuleResource{
				Enabled:   true,
				MatchMode: mail.RuleMatchAny,
				Conditions: []mail.MailRuleCondition{
					{Field: mail.RuleFieldSubject, Operator: mail.RuleOpEquals, Value: "No match"},
					{Field: mail.RuleFieldSubject, Operator: mail.RuleOpStartsWith, Value: "[outpost]"},
				},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: true,
		},
		{
			name: "all match mode fails when second condition misses",
			rule: mail.MailRuleResource{
				Enabled:   true,
				MatchMode: mail.RuleMatchAll,
				Conditions: []mail.MailRuleCondition{
					{Field: mail.RuleFieldSubject, Operator: mail.RuleOpStartsWith, Value: "[outpost]"},
					{Field: mail.RuleFieldSubject, Operator: mail.RuleOpEndsWith, Value: "Nope"},
				},
			},
			msg:     msg,
			acctID:  "mac_1",
			wantHit: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := mail.EvaluateMailRule(tc.rule, tc.msg, tc.acctID); got != tc.wantHit {
				t.Fatalf("EvaluateMailRule(%s) = %v, want %v", tc.name, got, tc.wantHit)
			}
		})
	}
}

func TestMailRuleCRUDReorderAndMissingFolder(t *testing.T) {
	t.Parallel()
	svc, store, _, userID, workspaceID := newTestMailService(t, nil, false)
	acct := seedRuleAccount(t, store, workspaceID, "Work", "alice@work.test")
	receipts := seedRuleFolder(t, store, workspaceID, acct, "Receipts", "", true)
	backup := seedRuleFolder(t, store, workspaceID, acct, "Finance", "", true)

	// Empty list initially.
	initial, err := svc.ListRules(t.Context(), workspaceID)
	if err != nil {
		t.Fatalf("ListRules: %v", err)
	}
	if initial == nil || len(initial) != 0 {
		t.Fatalf("initial = %#v, want empty non-nil slice", initial)
	}

	r1, err := svc.CreateRule(t.Context(), workspaceID, userID, mail.CreateMailRuleParams{
		Name:           "File receipts",
		MailAccountID:  acct,
		MatchMode:      mail.RuleMatchAll,
		Conditions:     []mail.MailRuleCondition{{Field: mail.RuleFieldSubject, Operator: mail.RuleOpContains, Value: "receipt"}},
		Actions:        []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: receipts}, {Type: mail.RuleActionMarkRead}},
		StopProcessing: true,
	})
	if err != nil {
		t.Fatalf("CreateRule(r1): %v", err)
	}
	if !id.IsValid(id.PrefixMailRule, r1.ID) || r1.Position != 0 || !r1.Enabled || !r1.StopProcessing || r1.MissingFolder || r1.LastMatchedAt != nil || r1.MatchCount != 0 {
		t.Fatalf("unexpected r1: %+v", r1)
	}

	r2, err := svc.CreateRule(t.Context(), workspaceID, userID, mail.CreateMailRuleParams{
		Name:       "VIP star",
		Enabled:    boolPtr(false),
		MatchMode:  mail.RuleMatchAny,
		Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldFrom, Operator: mail.RuleOpEndsWith, Value: "@vip.test"}},
		Actions:    []mail.MailRuleAction{{Type: mail.RuleActionStar}, {Type: mail.RuleActionPin}},
	})
	if err != nil {
		t.Fatalf("CreateRule(r2): %v", err)
	}
	if r2.Position != 1 || r2.Enabled || r2.MailAccountID != "" {
		t.Fatalf("unexpected r2: %+v", r2)
	}

	// UpdateRule requires If-Match.
	if _, err := svc.UpdateRule(t.Context(), workspaceID, userID, r1.ID, "", mail.UpdateMailRulePatch{Name: strPtr("Renamed")}); !errors.Is(err, mail.ErrIfMatchRequired) {
		t.Fatalf("UpdateRule without If-Match: got %v, want ErrIfMatchRequired", err)
	}

	// Stale ETag returns VersionConflictError.
	var conflict *mail.VersionConflictError
	if _, err := svc.UpdateRule(t.Context(), workspaceID, userID, r1.ID, `"`+r1.ID+`-99"`, mail.UpdateMailRulePatch{Name: strPtr("Renamed")}); !errors.As(err, &conflict) || conflict.CurrentETag != r1.ETag {
		t.Fatalf("UpdateRule stale ETag: got %v, want VersionConflictError(%s)", err, r1.ETag)
	}

	// Reorder validation errors do not mutate order.
	if _, err := svc.ReorderRules(t.Context(), workspaceID, userID, nil); !errors.Is(err, mail.ErrInvalidRule) {
		t.Fatalf("ReorderRules(nil) = %v", err)
	}
	if _, err := svc.ReorderRules(t.Context(), workspaceID, userID, []string{r1.ID, r1.ID}); !errors.Is(err, mail.ErrInvalidRule) {
		t.Fatalf("ReorderRules(dup) = %v", err)
	}
	if _, err := svc.ReorderRules(t.Context(), workspaceID, userID, []string{r1.ID}); !errors.Is(err, mail.ErrInvalidRule) {
		t.Fatalf("ReorderRules(incomplete) = %v", err)
	}
	if _, err := svc.ReorderRules(t.Context(), workspaceID, userID, []string{r1.ID, id.MustNew(id.PrefixMailRule)}); !errors.Is(err, mail.ErrRuleNotFound) {
		t.Fatalf("ReorderRules(unknown) = %v", err)
	}

	// Valid reorder swaps positions transactionally without bumping ETags.
	origR1ETag, origR2ETag := r1.ETag, r2.ETag
	reordered, err := svc.ReorderRules(t.Context(), workspaceID, userID, []string{r2.ID, r1.ID})
	if err != nil {
		t.Fatalf("ReorderRules: %v", err)
	}
	if len(reordered) != 2 || reordered[0].ID != r2.ID || reordered[0].Position != 0 || reordered[1].ID != r1.ID || reordered[1].Position != 1 {
		t.Fatalf("reordered = %+v", reordered)
	}
	if reordered[0].ETag != origR2ETag || reordered[1].ETag != origR1ETag {
		t.Fatalf("reorder changed ETags: got (%s, %s), want (%s, %s)", reordered[0].ETag, reordered[1].ETag, origR2ETag, origR1ETag)
	}
	r1 = reordered[1]
	r2 = reordered[0]

	// Deleting the target folder flips missing_folder = true on r1.
	if _, err := store.Writer().ExecContext(t.Context(), `DELETE FROM mail_folders WHERE id = ?`, receipts); err != nil {
		t.Fatal(err)
	}
	listed, err := svc.ListRules(t.Context(), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if !listed[1].MissingFolder || listed[0].MissingFolder {
		t.Fatalf("missing_folder flags = (%v, %v), want (false, true)", listed[0].MissingFolder, listed[1].MissingFolder)
	}

	// User can still disable a broken rule without changing actions.
	disabledR1, err := svc.UpdateRule(t.Context(), workspaceID, userID, r1.ID, r1.ETag, mail.UpdateMailRulePatch{
		Enabled: boolPtr(false),
	})
	if err != nil {
		t.Fatalf("disable rule with missing folder: %v", err)
	}
	if disabledR1.Enabled || !disabledR1.MissingFolder {
		t.Fatalf("disabledR1 = %+v, want enabled=false missing_folder=true", disabledR1)
	}

	// Pointing actions to a valid folder clears missing_folder.
	fixedActions := []mail.MailRuleAction{{Type: mail.RuleActionMoveToFolder, FolderID: backup}}
	fixedR1, err := svc.UpdateRule(t.Context(), workspaceID, userID, r1.ID, disabledR1.ETag, mail.UpdateMailRulePatch{
		Actions: &fixedActions,
		Enabled: boolPtr(true),
	})
	if err != nil {
		t.Fatalf("fix missing folder: %v", err)
	}
	if fixedR1.MissingFolder || !fixedR1.Enabled || fixedR1.Actions[0].FolderID != backup {
		t.Fatalf("fixedR1 = %+v", fixedR1)
	}

	// Making the folder non-selectable also reports missing_folder = true.
	if _, err := store.Writer().ExecContext(t.Context(), `UPDATE mail_folders SET selectable = 0 WHERE id = ?`, backup); err != nil {
		t.Fatal(err)
	}
	listed, err = svc.ListRules(t.Context(), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if !listed[1].MissingFolder {
		t.Fatalf("expected missing_folder=true when folder becomes non-selectable")
	}

	// DeleteRule checks stale If-Match and deletes cleanly on matching ETag.
	if err := svc.DeleteRule(t.Context(), workspaceID, userID, fixedR1.ID, `"`+fixedR1.ID+`-999"`); !errors.As(err, &conflict) {
		t.Fatalf("DeleteRule stale ETag: got %v, want VersionConflictError", err)
	}
	if err := svc.DeleteRule(t.Context(), workspaceID, userID, fixedR1.ID, fixedR1.ETag); err != nil {
		t.Fatalf("DeleteRule: %v", err)
	}
	remaining, err := svc.ListRules(t.Context(), workspaceID)
	if err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 1 || remaining[0].ID != r2.ID {
		t.Fatalf("remaining = %+v, want [%s]", remaining, r2.ID)
	}

	// Deleting a Mail Account deletes its account-scoped rules while keeping
	// workspace-wide ("All accounts") rules intact.
	acctRule, err := svc.CreateRule(t.Context(), workspaceID, userID, mail.CreateMailRuleParams{
		Name:          "Work only",
		MailAccountID: acct,
		MatchMode:     mail.RuleMatchAll,
		Conditions:    []mail.MailRuleCondition{{Field: mail.RuleFieldSubject, Operator: mail.RuleOpContains, Value: "work"}},
		Actions:       []mail.MailRuleAction{{Type: mail.RuleActionArchive}},
	})
	if err != nil {
		t.Fatalf("CreateRule(acctRule): %v", err)
	}
	if err := svc.DeleteAccount(t.Context(), workspaceID, userID, acct, ""); err != nil {
		t.Fatalf("DeleteAccount: %v", err)
	}
	afterAcctDelete, err := svc.ListRules(t.Context(), workspaceID)
	if err != nil {
		t.Fatalf("ListRules after DeleteAccount: %v", err)
	}
	if len(afterAcctDelete) != 1 || afterAcctDelete[0].ID != r2.ID {
		t.Fatalf("rules after DeleteAccount = %+v, want only workspace-wide rule %s (account rule %s should be removed)", afterAcctDelete, r2.ID, acctRule.ID)
	}

	// Per-workspace cap (500 rules) rejects the 501st rule with ErrInvalidRule.
	now := db.FormatTime(time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC))
	for i := 1; i < 500; i++ {
		if _, err := store.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_rules (id, workspace_id, mail_account_id, name, enabled, position, match_mode, conditions_json, actions_json, stop_processing, created_at, updated_at)
			 VALUES (?, ?, '', 'Bulk', 1, ?, 'all', '[{"field":"subject","operator":"contains","value":"x"}]', '[{"type":"star"}]', 0, ?, ?)`,
			id.MustNew(id.PrefixMailRule), workspaceID, i+10, now, now); err != nil {
			t.Fatalf("seed rule %d: %v", i, err)
		}
	}
	if _, err := svc.CreateRule(t.Context(), workspaceID, userID, mail.CreateMailRuleParams{
		Name:       "Rule 501",
		MatchMode:  mail.RuleMatchAll,
		Conditions: []mail.MailRuleCondition{{Field: mail.RuleFieldSubject, Operator: mail.RuleOpContains, Value: "overflow"}},
		Actions:    []mail.MailRuleAction{{Type: mail.RuleActionStar}},
	}); !errors.Is(err, mail.ErrInvalidRule) {
		t.Fatalf("CreateRule(501st) err = %v, want ErrInvalidRule", err)
	}
}

func TestMailRuleMigration(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "mail_rules")

	older, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir, MigrationsFS: previous})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate pre-migration db: %v", err)
	}

	now := db.FormatTime(time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC))
	userID := id.MustNew(id.PrefixUser)
	wsID := "wks_" + strings.TrimPrefix(userID, "usr_")
	acctID := id.MustNew(id.PrefixMailAccount)
	folderID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)

	for _, stmt := range []struct {
		query string
		args  []any
	}{
		{
			`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
			 VALUES (?, 'alice@example.test', 'alice', 'Alice', 'hash', 0, 'active', 'alice', ?, ?)`,
			[]any{userID, now, now},
		},
		{
			`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
			[]any{wsID, userID, now},
		},
		{
			`INSERT INTO mail_accounts (id, workspace_id, name, email, color, provider, imap_host, imap_port, imap_security, imap_username, credential_cipher, state, created_at, updated_at)
			 VALUES (?, ?, 'Work', 'alice@example.test', '#3b82f6', 'generic', 'imap.example.test', 993, 'tls', 'alice@example.test', 'cipher', 'ready', ?, ?)`,
			[]any{acctID, wsID, now, now},
		},
		{
			`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, selectable, created_at, updated_at)
			 VALUES (?, ?, ?, 'INBOX', 'Inbox', '/', 'inbox', 'inbox', 1, ?, ?)`,
			[]any{folderID, wsID, acctID, now, now},
		},
		{
			`INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, subject, sent_at, received_at, created_at, updated_at, sort_at)
			 VALUES (?, ?, ?, ?, 1, 1, 'Pre-migration mail', ?, ?, ?, ?, ?)`,
			[]any{msgID, wsID, acctID, folderID, now, now, now, now, now},
		},
	} {
		if _, err := older.Writer().ExecContext(t.Context(), stmt.query, stmt.args...); err != nil {
			t.Fatalf("seed pre-migration row: %v", err)
		}
	}
	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	upgraded, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	t.Cleanup(func() { _ = upgraded.Close() })
	if err := upgraded.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	// Existing mail_messages row defaults list_id and list_unsubscribe to ''.
	var listID, listUnsub string
	if err := upgraded.Reader().QueryRowContext(t.Context(),
		`SELECT list_id, list_unsubscribe FROM mail_messages WHERE id = ?`, msgID).Scan(&listID, &listUnsub); err != nil {
		t.Fatalf("read upgraded mail_messages row: %v", err)
	}
	if listID != "" || listUnsub != "" {
		t.Fatalf("pre-migration message list headers = (%q, %q), want empty", listID, listUnsub)
	}

	// Index idx_mail_rules_workspace_position exists.
	var indexNames []string
	idxRows, err := upgraded.Reader().QueryContext(t.Context(), `PRAGMA index_list(mail_rules)`)
	if err != nil {
		t.Fatalf("PRAGMA index_list: %v", err)
	}
	for idxRows.Next() {
		var seq int
		var name, origin string
		var unique, partial int
		if err := idxRows.Scan(&seq, &name, &unique, &origin, &partial); err != nil {
			t.Fatal(err)
		}
		indexNames = append(indexNames, name)
	}
	_ = idxRows.Close()
	if !slices.Contains(indexNames, "idx_mail_rules_workspace_position") {
		t.Fatalf("mail_rules indexes = %v, missing idx_mail_rules_workspace_position", indexNames)
	}

	// CHECK constraint rejects invalid match_mode.
	badRuleID := id.MustNew(id.PrefixMailRule)
	if _, err := upgraded.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_rules (id, workspace_id, mail_account_id, name, enabled, position, match_mode, conditions_json, actions_json, stop_processing, created_at, updated_at)
		 VALUES (?, ?, '', 'Bad', 1, 0, 'invalid', '[]', '[]', 0, ?, ?)`,
		badRuleID, wsID, now, now); err == nil {
		t.Fatal("expected CHECK constraint error for invalid match_mode")
	}

	// Valid rule cascades on Workspace deletion.
	goodRuleID := id.MustNew(id.PrefixMailRule)
	if _, err := upgraded.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_rules (id, workspace_id, mail_account_id, name, enabled, position, match_mode, conditions_json, actions_json, stop_processing, created_at, updated_at)
		 VALUES (?, ?, '', 'Good', 1, 0, 'all', '[]', '[]', 0, ?, ?)`,
		goodRuleID, wsID, now, now); err != nil {
		t.Fatalf("insert valid rule: %v", err)
	}
	if _, err := upgraded.Writer().ExecContext(t.Context(), `DELETE FROM workspaces WHERE id = ?`, wsID); err != nil {
		t.Fatalf("delete workspace: %v", err)
	}
	var remaining string
	err = upgraded.Reader().QueryRowContext(t.Context(), `SELECT id FROM mail_rules WHERE id = ?`, goodRuleID).Scan(&remaining)
	if !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected mail_rules cascade delete, got id=%q err=%v", remaining, err)
	}
}
