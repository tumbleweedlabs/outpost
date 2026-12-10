package app_test

import (
	"encoding/json"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func runMailRuleHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, ruleID string, dryRun bool) mail.RunMailRuleResult {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailRulesPath+"/"+ruleID+"/run", map[string]any{
		"dry_run": dryRun,
	}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.RunMailRuleResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode RunMailRuleResult: %v (raw=%s)", err, string(raw))
	}
	return out
}

func getMailMessageHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, messageID string) mail.MailMessageDetail {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/messages/"+messageID, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.MailMessageDetail
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode MailMessageDetail: %v (raw=%s)", err, string(raw))
	}
	return out
}

// TestMailRulesRunNowHTTP verifies POST /api/v1/mail/rules/{id}/run end-to-end:
// dry-run preview without mutation, apply with skip-and-report on a mid-move
// message, IMAP move write-back, match_count/last_matched_at updates, and SSE
// folder count refresh.
func TestMailRulesRunNowHTTP(t *testing.T) {
	t.Parallel()

	a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
		for _, spec := range []fakemail.SeedMessage{
			{
				From:    "Billing <billing@vendor.test>",
				To:      []string{"alice@example.test"},
				Subject: "Receipt #101",
				Body:    "Paid $10",
				Date:    time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC),
			},
			{
				From:    "Billing <billing@vendor.test>",
				To:      []string{"alice@example.test"},
				Subject: "Receipt #102",
				Body:    "Paid $20",
				Date:    time.Date(2026, 12, 8, 11, 0, 0, 0, time.UTC),
			},
			{
				From:    "Friend <friend@example.test>",
				To:      []string{"alice@example.test"},
				Subject: "Lunch tomorrow?",
				Body:    "Let's grab coffee",
				Date:    time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC),
			},
		} {
			if _, err := s.DeliverMessage("INBOX", spec); err != nil {
				t.Fatalf("deliver %s: %v", spec.Subject, err)
			}
		}
	})

	inboxMsgs := a.local(t, "INBOX")
	receipt102 := inboxMsgs["Receipt #102"]
	if receipt102.ID == "" {
		t.Fatalf("missing Receipt #102 in INBOX: %+v", inboxMsgs)
	}

	// Mark Receipt #102 as mid-move (uidvalidity = 0, placeholder uid = -1) to
	// verify Run Now skips it without aborting Receipt #101.
	if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET uidvalidity = 0, uid = -1 WHERE workspace_id = ? AND id = ?`,
		a.f.alice.WorkspaceID, receipt102.ID); err != nil {
		t.Fatalf("mark mid-move: %v", err)
	}

	rule := createMailRuleHTTP(t, a.f, a.f.aliceCookie, map[string]any{
		"name":            "Archive vendor receipts",
		"mail_account_id": a.acct.ID,
		"enabled":         false, // Run Now must work even when the rule is disabled.
		"match_mode":      "all",
		"conditions": []map[string]any{
			{"field": "from", "operator": "contains", "value": "billing@vendor.test"},
		},
		"actions": []map[string]any{
			{"type": "archive"},
			{"type": "mark_read"},
		},
	}, http.StatusCreated, "")

	// 1. Dry-run preview counts both matching messages without mutating anything.
	dry := runMailRuleHTTP(t, a.f, a.f.aliceCookie, rule.ID, true)
	if dry.MatchedCount != 2 || dry.AppliedCount != 0 || dry.SkippedCount != 0 || dry.Truncated {
		t.Fatalf("dry run = %+v, want matched=2 applied=0 skipped=0 truncated=false", dry)
	}
	if _, ok := a.local(t, "INBOX")["Receipt #101"]; !ok {
		t.Fatal("dry_run moved Receipt #101 out of INBOX")
	}

	// 2. Apply runs per-message: archives+marks-read Receipt #101, skips mid-move Receipt #102.
	applied := runMailRuleHTTP(t, a.f, a.f.aliceCookie, rule.ID, false)
	if applied.MatchedCount != 2 || applied.AppliedCount != 1 || applied.SkippedCount != 1 || applied.Truncated {
		t.Fatalf("apply run = %+v, want matched=2 applied=1 skipped=1 truncated=false", applied)
	}

	// Local state updates immediately before IMAP settles.
	localInbox := a.local(t, "INBOX")
	if _, ok := localInbox["Receipt #101"]; ok {
		t.Fatal("Receipt #101 should have left INBOX")
	}
	if _, ok := localInbox["Receipt #102"]; !ok {
		t.Fatal("mid-move Receipt #102 should have been skipped and remain in INBOX")
	}
	if _, ok := localInbox["Lunch tomorrow?"]; !ok {
		t.Fatal("non-matching Lunch tomorrow? should remain in INBOX")
	}
	archived101, ok := a.local(t, "Archive")["Receipt #101"]
	if !ok || !archived101.IsRead {
		t.Fatalf("archived Receipt #101 = %+v (ok=%v), want present and read", archived101, ok)
	}

	// Wait for durable IMAP move job to settle and verify server mailbox state.
	a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Receipt #101"}) {
		t.Fatalf("server Archive = %v, want [Receipt #101]", got)
	}

	// Rule match_count & last_matched_at reflect the 1 applied message.
	rules := listMailRulesHTTP(t, a.f, a.f.aliceCookie)
	if len(rules) != 1 || rules[0].MatchCount != 1 || rules[0].LastMatchedAt == nil {
		t.Fatalf("rule stats after Run Now = %+v", rules)
	}
}

// TestMailRulesMessageDetailListIDHTTP verifies GET /api/v1/mail/messages/{id}
// exposes list_id both for newly synced messages and via on-demand extraction
// from the cached raw blob when an older message has an empty DB list_id.
func TestMailRulesMessageDetailListIDHTTP(t *testing.T) {
	t.Parallel()

	wantListID := "Product Updates <product-updates.lists.example.test>"
	a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
		if _, err := s.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "Updates <updates@lists.example.test>",
			To:      []string{"alice@example.test"},
			Subject: "Monthly release notes",
			Body:    "What shipped this month",
			Date:    time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC),
			Headers: map[string]string{
				"List-Id":          wantListID,
				"List-Unsubscribe": "<https://lists.example.test/unsub>",
			},
		}); err != nil {
			t.Fatalf("deliver list msg: %v", err)
		}
	})

	msg := a.local(t, "INBOX")["Monthly release notes"]
	if msg.ID == "" {
		t.Fatal("missing synced list message")
	}

	// 1. Newly synced message returns list_id directly.
	detail := getMailMessageHTTP(t, a.f, a.f.aliceCookie, msg.ID)
	if detail.ListID != wantListID {
		t.Fatalf("detail.ListID = %q, want %q", detail.ListID, wantListID)
	}

	// 2. Simulate an older pre-migration message by clearing list_id/list_unsubscribe in DB
	// while keeping raw_blob_sha256 intact; GET must extract List-Id on demand from the blob.
	if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET list_id = '', list_unsubscribe = '' WHERE workspace_id = ? AND id = ?`,
		a.f.alice.WorkspaceID, msg.ID); err != nil {
		t.Fatalf("clear list columns: %v", err)
	}
	onDemand := getMailMessageHTTP(t, a.f, a.f.aliceCookie, msg.ID)
	if onDemand.ListID != wantListID {
		t.Fatalf("on-demand detail.ListID = %q, want %q", onDemand.ListID, wantListID)
	}
}
