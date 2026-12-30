package calendar_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func boolPtr(v bool) *bool { return &v }

func seedMailAccountForCalendarTest(t *testing.T, h *testHarness, email, smtpHost string) string {
	t.Helper()
	acctID := id.MustNew(id.PrefixMailAccount)
	now := db.FormatTime(h.clk.Now())
	smtpPort := int64(0)
	smtpSec := ""
	smtpUser := ""
	if smtpHost != "" {
		smtpPort = 587
		smtpSec = "starttls"
		smtpUser = email
	}
	err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: h.principal.WorkspaceID, Name: "Work Mail", Email: email,
			Color: "#3b82f6", Provider: "custom", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: email,
			SmtpHost: smtpHost, SmtpPort: smtpPort, SmtpSecurity: smtpSec, SmtpUsername: smtpUser,
			CredentialCipher: "enc", State: "ready", CreatedAt: now, UpdatedAt: now,
		})
		return err
	})
	if err != nil {
		t.Fatalf("seed mail_accounts: %v", err)
	}
	return acctID
}

func seedLocalReceivedInvite(t *testing.T, h *testHarness, calID, acctID, attendeeEmail, msgIDHeader, rawICal string) sqlcgen.CalendarEvent {
	t.Helper()
	ctx := t.Context()
	var row sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(rawICal)
		if err != nil {
			return err
		}
		evtID, err := id.New(id.PrefixEvent)
		if err != nil {
			return err
		}
		row, err = h.svc.InsertEventTx(ctx, q, calendar.OriginInvitation(), h.principal.WorkspaceID, calID, evtID, "", payload)
		if err != nil {
			return err
		}
		refsJSON, _ := json.Marshal([]string{msgIDHeader})
		return q.UpsertCalendarEventInvitation(ctx, sqlcgen.UpsertCalendarEventInvitationParams{
			EventID:         row.ID,
			WorkspaceID:     h.principal.WorkspaceID,
			MailAccountID:   acctID,
			AttendeeAddress: attendeeEmail,
			MessageIDHeader: msgIDHeader,
			ReferencesJson:  string(refsJSON),
			Now:             db.FormatTime(h.clk.Now()),
		})
	})
	if err != nil {
		t.Fatalf("seed local received invite: %v", err)
	}
	return row
}

func TestLocalDeclineToTrashNotifyCommentSilentAndSideEffects(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	cal := h.createCalendar(t, "Personal", false, false)
	smtpAcctID := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")
	noSMTPAcctID := seedMailAccountForCalendarTest(t, h, "alice-nosmtp@example.test", "")

	inviteWithAlarm := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:decline-alarm-1@example.test",
		"DTSTAMP:20270301T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270315T100000Z",
		"DTEND:20270315T110000Z",
		"SUMMARY:Quarterly DeclineToken Sync",
		"ORGANIZER;CN=Ada:mailto:ada@example.org",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"TRIGGER:-PT15M",
		"DESCRIPTION:Reminder",
		"END:VALARM",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	evt := seedLocalReceivedInvite(t, h, cal.ID, smtpAcctID, "alice@example.test", "<orig-thread@example.org>", inviteWithAlarm)

	// Confirm reminder fires and live search finds the event before decline.
	remWin := calendar.ReminderWindow{
		From:    time.Date(2027, 3, 15, 9, 30, 0, 0, time.UTC),
		Through: time.Date(2027, 3, 15, 10, 0, 0, 0, time.UTC),
		Zone:    time.UTC,
	}
	beforeRems, err := calendar.ListWorkspaceDueReminders(ctx, h.store.Queries(), wsID, remWin)
	if err != nil || len(beforeRems) != 1 {
		t.Fatalf("reminders before decline = (%+v, %v), want 1", beforeRems, err)
	}
	beforeSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "DeclineToken", Limit: 10})
	if err != nil || len(beforeSearch.Items) != 1 {
		t.Fatalf("live search before decline = (%+v, %v), want 1", beforeSearch.Items, err)
	}

	// MCP stays blocked for attendee-bearing events on both RSVP and Delete with decline options.
	mcpOrigin := calendar.OriginMCP(h.principal.UserID)
	if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, mcpOrigin, evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	}); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("MCP RespondToEventWithOptions = %v, want ErrMCPAttendeesForbidden", err)
	}
	if _, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, mcpOrigin, evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.EventScope{}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	}); !errors.Is(err, calendar.ErrMCPAttendeesForbidden) {
		t.Fatalf("MCP DeleteEventWithOptions = %v, want ErrMCPAttendeesForbidden", err)
	}

	// Decline with notify=true and a plain-text comment.
	detail, replayed, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{
			Supplied: true,
			Notify:   boolPtr(true),
			Comment:  "Travel conflict this morning",
		},
	})
	if err != nil || replayed {
		t.Fatalf("RespondToEventWithOptions(declined) = (replayed=%v, err=%v)", replayed, err)
	}
	if detail.Participation != calendar.ParticipationDeclined || detail.TrashID != evt.ID {
		t.Fatalf("decline detail = participation:%q trashID:%q, want declined/%q", detail.Participation, detail.TrashID, evt.ID)
	}

	// 1 reply queued with COMMENT on VEVENT and plain-text Comment for email body.
	if len(h.mailer.replies) != 1 {
		t.Fatalf("queued replies = %d, want 1", len(h.mailer.replies))
	}
	reply := h.mailer.replies[0]
	if reply.Comment != "Travel conflict this morning" || reply.Status != calendar.ParticipationDeclined || reply.InReplyTo != "<orig-thread@example.org>" {
		t.Fatalf("queued reply metadata = %+v", reply)
	}
	if !strings.Contains(string(reply.Calendar), "COMMENT:Travel conflict this morning") || !strings.Contains(string(reply.Calendar), "PARTSTAT=DECLINED") {
		t.Fatalf("reply VCALENDAR missing COMMENT or PARTSTAT=DECLINED:\n%s", string(reply.Calendar))
	}

	// Event disappeared from live calendar_events and moved to calendar_event_trash with trash_reason='decline'.
	if _, err := h.svc.GetEvent(ctx, wsID, evt.ID, ""); err == nil {
		t.Fatalf("expected declined event to be removed from live calendar_events")
	}
	trashedRow, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: evt.ID, Cutoff: "2000-01-01T00:00:00Z",
	})
	if err != nil {
		t.Fatalf("GetCalendarEventTrash: %v", err)
	}
	if trashedRow.TrashKind != calendar.TrashKindEvent || trashedRow.TrashReason != calendar.TrashReasonDecline || trashedRow.InvitationJson == "" {
		t.Fatalf("trashed row metadata = kind:%q reason:%q invJSON:%q", trashedRow.TrashKind, trashedRow.TrashReason, trashedRow.InvitationJson)
	}
	if got := calendar.Participation(trashedRow.Ical, "alice@example.test"); got != calendar.ParticipationDeclined {
		t.Fatalf("trashed iCal participation = %q, want declined", got)
	}

	// Reminders stop firing, live search excludes it, and in:trash search finds it.
	afterRems, err := calendar.ListWorkspaceDueReminders(ctx, h.store.Queries(), wsID, remWin)
	if err != nil || len(afterRems) != 0 {
		t.Fatalf("reminders after decline = (%+v, %v), want 0", afterRems, err)
	}
	afterLiveSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "DeclineToken", Limit: 10})
	if err != nil || len(afterLiveSearch.Items) != 0 {
		t.Fatalf("live search after decline = (%+v, %v), want 0", afterLiveSearch.Items, err)
	}
	afterTrashSearch, err := h.svc.Search(ctx, wsID, calendar.SearchParams{Query: "in:trash DeclineToken", Limit: 10})
	if err != nil || len(afterTrashSearch.Items) != 1 || !afterTrashSearch.Items[0].Trashed {
		t.Fatalf("in:trash search after decline = (%+v, %v), want 1 trashed hit", afterTrashSearch.Items, err)
	}

	// Silent decline (notify=false) succeeds EVEN WITHOUT SMTP configured and queues zero replies.
	silentInvite := strings.ReplaceAll(inviteWithAlarm, "decline-alarm-1@example.test", "decline-silent-2@example.test")
	silentInvite = strings.ReplaceAll(silentInvite, "alice@example.test", "alice-nosmtp@example.test")
	evtSilent := seedLocalReceivedInvite(t, h, cal.ID, noSMTPAcctID, "alice-nosmtp@example.test", "<silent-thread@example.org>", silentInvite)
	h.mailer.reset()
	silentDetail, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), evtSilent.ID, calendar.CollectionETag(evtSilent.ID, evtSilent.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{
			Supplied: true,
			Notify:   boolPtr(false),
			Comment:  "Should not be emailed",
		},
	})
	if err != nil {
		t.Fatalf("silent decline without SMTP failed: %v", err)
	}
	if silentDetail.TrashID != evtSilent.ID || len(h.mailer.replies) != 0 {
		t.Fatalf("silent decline trashID=%q replies=%d, want %q/0", silentDetail.TrashID, len(h.mailer.replies), evtSilent.ID)
	}
}

func TestLocalDeclineSingleOccurrencePartialTrashAndFallbackRestore(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	cal := h.createCalendar(t, "Work", false, false)
	acctID := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

	recurringInvite := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:recurring-decline-1@example.test",
		"DTSTAMP:20270301T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270315T100000Z",
		"DTEND:20270315T110000Z",
		"RRULE:FREQ=WEEKLY;COUNT=4",
		"SUMMARY:Weekly Team Sync",
		"ORGANIZER;CN=Ada:mailto:ada@example.org",
		"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	series := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<series-thread@example.org>", recurringInvite)
	occ2 := "2027-03-22T10:00:00Z"
	occ3 := "2027-03-29T10:00:00Z"

	// 1. Decline occurrence #2 -> partial Calendar Trash with preserved invitation_json.
	declinedOcc2, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.ParticipationDeclined, calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: occ2,
	}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Dentist"},
	})
	if err != nil {
		t.Fatalf("decline occ2: %v", err)
	}
	if declinedOcc2.TrashID == "" || declinedOcc2.TrashID == series.ID || declinedOcc2.Participation != calendar.ParticipationDeclined {
		t.Fatalf("declinedOcc2 = trashID:%q part:%q", declinedOcc2.TrashID, declinedOcc2.Participation)
	}
	if len(h.mailer.replies) != 1 || h.mailer.replies[0].Comment != "Dentist" || !strings.Contains(string(h.mailer.replies[0].Calendar), "RECURRENCE-ID:20270322T100000Z") {
		t.Fatalf("occ2 reply = %+v", h.mailer.replies)
	}

	// Remaining 3 occurrences stay live; partial trash row has trash_kind='occurrence', trash_reason='decline', and non-empty invitation_json.
	liveSeries, err := h.svc.GetEvent(ctx, wsID, series.ID, "")
	if err != nil {
		t.Fatalf("GetEvent(series): %v", err)
	}
	if occs := expandOccurrenceKeys(t, ctx, liveSeries.Row.Ical, "2027-03-01", "2027-04-30"); len(occs) != 3 {
		t.Fatalf("live occurrences after declining occ2 = %d, want 3", len(occs))
	}
	partialRow2, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: declinedOcc2.TrashID, Cutoff: "2000-01-01T00:00:00Z",
	})
	if err != nil {
		t.Fatalf("GetCalendarEventTrash(occ2): %v", err)
	}
	if partialRow2.TrashKind != calendar.TrashKindOccurrence || partialRow2.TrashReason != calendar.TrashReasonDecline || partialRow2.InvitationJson == "" {
		t.Fatalf("partial trash row = kind:%q reason:%q invJSON:%q", partialRow2.TrashKind, partialRow2.TrashReason, partialRow2.InvitationJson)
	}

	// 2. Primary restore re-attaches occ2 into intact parent with PARTSTAT=DECLINED, then Accept uses original account & thread.
	restoredOcc2, err := h.svc.RestoreTrashEvent(ctx, h.principal, declinedOcc2.TrashID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent(occ2): %v", err)
	}
	if restoredOcc2.Row.ID != series.ID || restoredOcc2.Participation != calendar.ParticipationDeclined {
		t.Fatalf("primary restore occ2 = id:%q part:%q, want %q/declined", restoredOcc2.Row.ID, restoredOcc2.Participation, series.ID)
	}
	h.mailer.reset()
	acceptedOcc2, err := h.svc.RespondToEvent(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(restoredOcc2.Row.ID, restoredOcc2.Row.Version), calendar.ParticipationAccepted, calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: occ2,
	})
	if err != nil {
		t.Fatalf("accept restored occ2: %v", err)
	}
	if acceptedOcc2.Participation != calendar.ParticipationAccepted || len(h.mailer.replies) != 1 || h.mailer.replies[0].AccountID != acctID || h.mailer.replies[0].InReplyTo != "<series-thread@example.org>" {
		t.Fatalf("accept restored occ2 = part:%q replies:%+v", acceptedOcc2.Participation, h.mailer.replies)
	}

	// 3. Fallback restore path: decline occ3, delete the parent series, then restore occ3.
	// Must preserve original UID and invitation_json so accepting the restored standalone occurrence still replies on the original thread.
	declinedOcc3, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(acceptedOcc2.Row.ID, acceptedOcc2.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: occ3,
	}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("decline occ3: %v", err)
	}
	curSeries, _ := h.svc.GetEvent(ctx, wsID, series.ID, "")
	if err := h.svc.DeleteEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), series.ID, calendar.CollectionETag(curSeries.Row.ID, curSeries.Row.Version), calendar.EventScope{Scope: "series"}); err != nil {
		t.Fatalf("delete parent series: %v", err)
	}
	fbOcc3, err := h.svc.RestoreTrashEvent(ctx, h.principal, declinedOcc3.TrashID)
	if err != nil {
		t.Fatalf("fallback restore occ3: %v", err)
	}
	if fbOcc3.Row.Uid != "recurring-decline-1@example.test" || fbOcc3.Participation != calendar.ParticipationDeclined {
		t.Fatalf("fallback restored occ3 = uid:%q part:%q", fbOcc3.Row.Uid, fbOcc3.Participation)
	}
	h.mailer.reset()
	acceptedFB, err := h.svc.RespondToEvent(ctx, h.principal, calendar.OriginInvitation(), fbOcc3.Row.ID, calendar.CollectionETag(fbOcc3.Row.ID, fbOcc3.Row.Version), calendar.ParticipationAccepted, calendar.EventScope{})
	if err != nil {
		t.Fatalf("accept fallback restored occ3: %v", err)
	}
	if acceptedFB.Participation != calendar.ParticipationAccepted || len(h.mailer.replies) != 1 || h.mailer.replies[0].AccountID != acctID || h.mailer.replies[0].InReplyTo != "<series-thread@example.org>" {
		t.Fatalf("accept fallback occ3 = part:%q replies:%+v", acceptedFB.Participation, h.mailer.replies)
	}
	if !strings.Contains(string(h.mailer.replies[0].Calendar), "UID:recurring-decline-1@example.test") || !strings.Contains(string(h.mailer.replies[0].Calendar), "RECURRENCE-ID:20270329T100000Z") {
		t.Fatalf("fallback reply missing original UID or RECURRENCE-ID:\n%s", string(h.mailer.replies[0].Calendar))
	}
}

func TestDeleteReceivedInvitationDeclineOptionsAndScopeGuards(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})

	cal := h.createCalendar(t, "Work", false, false)
	acctID := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

	recurringInvite := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:delete-scope-1@example.test",
		"DTSTAMP:20270301T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270315T100000Z",
		"DTEND:20270315T110000Z",
		"RRULE:FREQ=WEEKLY;COUNT=4",
		"SUMMARY:Recurring Guest Delete",
		"ORGANIZER;CN=Ada:mailto:ada@example.org",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")

	series := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<del-scope@example.org>", recurringInvite)

	// 1. Recurring Received Invitation DELETE rejects scope="following" when decline params are supplied.
	_, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-03-22T10:00:00Z",
	}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true)},
	})
	var prob *httpx.Problem
	if !errors.As(err, &prob) || prob.Status != 422 || prob.Code != "invalid_recurrence_scope" {
		t.Fatalf("DELETE following with decline params = %v, want 422 invalid_recurrence_scope", err)
	}

	// 2. Legacy plain DELETE without decline params stays backward-compatible on recurring Received Invitation (zero emails).
	legacySeries := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<legacy-del@example.org>",
		strings.ReplaceAll(recurringInvite, "delete-scope-1@example.test", "legacy-delete-scope@example.test"))
	h.mailer.reset()
	legacyRes, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, userOrigin, legacySeries.ID, calendar.CollectionETag(legacySeries.ID, legacySeries.Version), calendar.EventScope{
		Scope:        "following",
		RecurrenceID: "2027-03-22T10:00:00Z",
	}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{})
	if err != nil || legacyRes.TrashID == "" || len(h.mailer.replies) != 0 {
		t.Fatalf("legacy plain DELETE following = (res=%+v, replies=%d, err=%v)", legacyRes, len(h.mailer.replies), err)
	}

	// 3. DELETE with decline params (occurrence) moves occurrence to partial Trash + queues 1 reply with comment.
	h.mailer.reset()
	delOccRes, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.EventScope{
		Scope:        "occurrence",
		RecurrenceID: "2027-03-22T10:00:00Z",
	}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Out sick"},
	})
	if err != nil || delOccRes.TrashID == "" || delOccRes.TrashID == series.ID || len(h.mailer.replies) != 1 || h.mailer.replies[0].Comment != "Out sick" {
		t.Fatalf("DELETE occurrence with decline = (res=%+v, replies=%+v, err=%v)", delOccRes, h.mailer.replies, err)
	}

	// 4. DELETE with decline params (series, notify=false) moves whole series to Trash with zero emails.
	curSeries, _ := h.svc.GetEvent(ctx, wsID, series.ID, "")
	h.mailer.reset()
	delSeriesRes, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, userOrigin, series.ID, calendar.CollectionETag(curSeries.Row.ID, curSeries.Row.Version), calendar.EventScope{
		Scope: "series",
	}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil || delSeriesRes.TrashID != series.ID || len(h.mailer.replies) != 0 {
		t.Fatalf("DELETE series silent decline = (res=%+v, replies=%d, err=%v)", delSeriesRes, len(h.mailer.replies), err)
	}

	// 5. Already-declined Received Invitation: plain DELETE without decline options
	//    moves straight to Trash with zero emails, whereas explicit notify=true
	//    after a silent decline sends the METHOD:REPLY.
	alreadyDeclinedInvite := strings.ReplaceAll(
		strings.ReplaceAll(recurringInvite, "delete-scope-1@example.test", "already-declined@example.test"),
		"PARTSTAT=NEEDS-ACTION", "PARTSTAT=DECLINED",
	)
	alreadyEvt := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<already@example.org>", alreadyDeclinedInvite)
	h.mailer.reset()
	alreadyRes, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, userOrigin, alreadyEvt.ID, calendar.CollectionETag(alreadyEvt.ID, alreadyEvt.Version), calendar.EventScope{
		Scope: "series",
	}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{})
	if err != nil || alreadyRes.TrashID != alreadyEvt.ID || len(h.mailer.replies) != 0 {
		t.Fatalf("already-declined plain DELETE should send 0 emails: res=%+v replies=%d err=%v", alreadyRes, len(h.mailer.replies), err)
	}
}

func TestSyncedCalendarDeclineStaysLiveWithoutUpstreamDelete(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	// Create a synced calendar whose dav_connections account_label is alice@synced.test.
	connID := id.MustNew(id.PrefixSyncConnection)
	var calID string
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		cal, err := h.svc.CreateCalendarTx(ctx, q, wsID, "Google", "")
		if err != nil {
			return err
		}
		calID = cal.ID
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID: connID, WorkspaceID: wsID, Kind: "google",
		}); err != nil {
			return err
		}
		if err := q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
			ConnectionID: connID, Provider: "google", AccountLabel: "alice@synced.test",
			ServerUrl: "https://www.googleapis.com", Origin: "https://www.googleapis.com",
			AuthKind: "oauth", CredentialCipher: "enc",
		}); err != nil {
			return err
		}
		if _, err := q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
			WorkspaceID: wsID, ID: calID, Color: cal.Color, ReadOnly: false,
			ConnectionID: sql.NullString{String: connID, Valid: true},
		}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed synced calendar: %v", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx, `
		INSERT INTO dav_collections (id, connection_id, workspace_id, pillar, href, remote_name, remote_color, remote_writable, calendar_id)
		VALUES (?, ?, ?, 'calendar', 'primary', 'Google', '#3b82f6', 1, ?)`,
		id.MustNew(id.PrefixSyncCollection), connID, wsID, calID,
	); err != nil {
		t.Fatalf("seed dav_collections: %v", err)
	}

	raw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"BEGIN:VEVENT",
		"UID:synced-decline-1@example.test",
		"DTSTAMP:20270301T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270315T100000Z",
		"DTEND:20270315T110000Z",
		"SUMMARY:Synced Team Meeting",
		"ORGANIZER:mailto:boss@synced.test",
		"ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@synced.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	var row sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		payload, err := calendar.Inspect(raw)
		if err != nil {
			return err
		}
		evtID := id.MustNew(id.PrefixEvent)
		row, err = h.svc.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), wsID, calID, evtID, "", payload)
		return err
	})
	if err != nil {
		t.Fatalf("seed synced event: %v", err)
	}
	h.outbox.reset()

	// 1. Respond declined on synced Received Invitation -> moves to Trash with
	// trash_reason='decline', queues decline push with notify+comment+toTrash,
	// and never triggers upstream delete.
	detail, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), row.ID, calendar.CollectionETag(row.ID, row.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Busy"},
	})
	if err != nil {
		t.Fatalf("synced RespondToEventWithOptions: %v", err)
	}
	if detail.Participation != calendar.ParticipationDeclined || detail.TrashID != row.ID {
		t.Fatalf("synced decline = part:%q trashID:%q, want declined/%q", detail.Participation, detail.TrashID, row.ID)
	}
	if _, err := h.svc.GetEvent(ctx, wsID, row.ID, ""); err == nil {
		t.Fatalf("synced declined event should have moved out of live calendar_events")
	}
	calls := h.outbox.snapshot()
	if len(calls) != 1 || calls[0].op != string(calendar.EventPushPut) || !calls[0].notify || calls[0].comment != "Busy" || !calls[0].isDecline || calls[0].push.LinkTrashEventID != row.ID {
		t.Fatalf("outbox calls after synced decline = %+v", calls)
	}
	trashed, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
		WorkspaceID: wsID, ID: row.ID, Cutoff: "2000-01-01T00:00:00Z",
	})
	if err != nil || trashed.TrashReason != calendar.TrashReasonDecline {
		t.Fatalf("expected trashed declined row, got %+v err=%v", trashed, err)
	}

	// 2. Restore whole-event synced declined invite -> keeps original UID, calls
	// UpdateEventTrashLinkTx(EventTrashLinkRestore), queues zero upstream push.
	h.outbox.reset()
	restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, row.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent(synced declined): %v", err)
	}
	if !restored.WasDeclined || restored.Row.Uid != row.Uid || restored.Participation != calendar.ParticipationDeclined {
		t.Fatalf("restored synced declined = %+v", restored)
	}
	calls = h.outbox.snapshot()
	if len(calls) != 1 || calls[0].op != string(calendar.EventTrashLinkRestore) {
		t.Fatalf("restore should only relink provider object without queuing push, got %+v", calls)
	}

	// 3. Plain DELETE of already-declined synced Received Invitation -> moves to
	// Trash locally without queuing any upstream push or delete.
	h.outbox.reset()
	delRes, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), restored.Row.ID, calendar.CollectionETag(restored.Row.ID, restored.Row.Version), calendar.EventScope{}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{})
	if err != nil {
		t.Fatalf("plain DELETE already-declined synced invite: %v", err)
	}
	if delRes.TrashID != restored.Row.ID {
		t.Fatalf("expected TrashID=%q, got %q", restored.Row.ID, delRes.TrashID)
	}
	calls = h.outbox.snapshot()
	if len(calls) != 1 || calls[0].op != string(calendar.EventTrashLinkToTrash) {
		t.Fatalf("already-declined delete should queue zero upstream push/delete, got %+v", calls)
	}

	// 4. Restore again, then DELETE with decline options (notify=false) ->
	// moves to Trash and queues decline push with notify=false, zero deletes.
	restored2, err := h.svc.RestoreTrashEvent(ctx, h.principal, restored.Row.ID)
	if err != nil {
		t.Fatalf("second RestoreTrashEvent: %v", err)
	}
	h.outbox.reset()
	delDecline, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), restored2.Row.ID, calendar.CollectionETag(restored2.Row.ID, restored2.Row.Version), calendar.EventScope{}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("synced DELETE with decline options: %v", err)
	}
	if delDecline.TrashID != restored2.Row.ID {
		t.Fatalf("expected TrashID=%q, got %q", restored2.Row.ID, delDecline.TrashID)
	}
	calls = h.outbox.snapshot()
	if len(calls) != 1 || calls[0].op != string(calendar.EventPushPut) || calls[0].notify || !calls[0].isDecline || calls[0].push.LinkTrashEventID != restored2.Row.ID {
		t.Fatalf("outbox calls after synced decline delete = %+v", calls)
	}
}

func TestMailInvitationDeclineToTrashLifecycle(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID

	cal := h.createCalendar(t, "Personal", false, false)
	acctID := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

	reqRaw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"METHOD:REQUEST",
		"BEGIN:VEVENT",
		"UID:mail-card-decline-1@example.test",
		"DTSTAMP:20270301T000000Z",
		"SEQUENCE:0",
		"DTSTART:20270320T140000Z",
		"DTEND:20270320T150000Z",
		"SUMMARY:Architecture Sync",
		"ORGANIZER;CN=Ada:mailto:ada@example.org",
		"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	reqInv, err := calendar.ParseInvitation([]byte(reqRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(req): %v", err)
	}
	reqMsg := calendar.EmailInvitationMessage{
		AccountID:       acctID,
		AccountEmail:    "alice@example.test",
		AccountCanSend:  true,
		From:            "ada@example.org",
		MessageIDHeader: "<arch-invite-1@example.org>",
	}

	// 1. Declining a never-saved invite from Mail Invite Card creates ONE Trash row, ZERO live rows, and ONE reply with comment.
	_, view, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, reqMsg, reqInv, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Conflict with offsite"},
	})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(decline never-saved): %v", err)
	}
	if view.Status != calendar.ParticipationDeclined || view.Saved == nil || !view.Saved.Trashed || view.Saved.EventID == "" {
		t.Fatalf("post-decline mail view = %+v, want status=declined saved.trashed=true", view)
	}
	if len(h.mailer.replies) != 1 || h.mailer.replies[0].Comment != "Conflict with offsite" {
		t.Fatalf("replies after never-saved decline = %+v, want 1 with comment", h.mailer.replies)
	}
	liveByUID, err := h.store.Queries().ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: wsID, Uid: reqInv.UID})
	if err != nil || len(liveByUID) != 0 {
		t.Fatalf("live rows after decline = (%d, %v), want 0", len(liveByUID), err)
	}
	trashByUID, err := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
		WorkspaceID: wsID, Uid: reqInv.UID, Cutoff: "2000-01-01T00:00:00Z",
	})
	if err != nil || len(trashByUID) != 1 || trashByUID[0].TrashReason != calendar.TrashReasonDecline {
		t.Fatalf("trash rows after decline = (%+v, %v), want 1 decline row", trashByUID, err)
	}

	// 2. Reading the Mail Invite Card reports status="declined" and saved.trashed=true.
	readView, err := h.svc.ReadEmailInvitation(ctx, wsID, reqMsg, reqInv)
	if err != nil {
		t.Fatalf("ReadEmailInvitation(trashed): %v", err)
	}
	if readView.Status != calendar.ParticipationDeclined || readView.Saved == nil || !readView.Saved.Trashed || !readView.CanReply {
		t.Fatalf("read trashed view = %+v", readView)
	}

	// 3. Choosing Accept from the Mail Invite Card brings the trashed copy back live (0 Trash rows, 1 live row, 0 duplicates).
	h.mailer.reset()
	_, acceptedView, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, reqMsg, reqInv, calendar.ParticipationAccepted, cal.ID, calendar.RespondEmailInvitationOptions{})
	if err != nil {
		t.Fatalf("RespondToEmailInvitationWithOptions(accept trashed): %v", err)
	}
	if acceptedView.Status != calendar.ParticipationAccepted || acceptedView.Saved == nil || acceptedView.Saved.Trashed {
		t.Fatalf("post-accept view = %+v, want accepted + live", acceptedView)
	}
	liveByUID, _ = h.store.Queries().ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: wsID, Uid: reqInv.UID})
	trashByUID, _ = h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
		WorkspaceID: wsID, Uid: reqInv.UID, Cutoff: "2000-01-01T00:00:00Z",
	})
	if len(liveByUID) != 1 || len(trashByUID) != 0 || len(h.mailer.replies) != 1 {
		t.Fatalf("after accept bring-back-live: live=%d trash=%d replies=%d, want 1/0/1", len(liveByUID), len(trashByUID), len(h.mailer.replies))
	}

	// 4. Decline again silently (notify=false) -> moves back to Trash with 0 new replies.
	h.mailer.reset()
	_, declinedAgain, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, reqMsg, reqInv, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("decline again silently: %v", err)
	}
	if declinedAgain.Status != calendar.ParticipationDeclined || declinedAgain.Saved == nil || !declinedAgain.Saved.Trashed || len(h.mailer.replies) != 0 {
		t.Fatalf("declinedAgain = (%+v, replies=%d)", declinedAgain, len(h.mailer.replies))
	}

	// 5. Trusted METHOD:CANCEL marks the trashed declined copy canceled and blocks replying to the original invite.
	cancelRaw := strings.Join([]string{
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Test//EN",
		"METHOD:CANCEL",
		"BEGIN:VEVENT",
		"UID:mail-card-decline-1@example.test",
		"DTSTAMP:20270302T000000Z",
		"SEQUENCE:1",
		"DTSTART:20270320T140000Z",
		"DTEND:20270320T150000Z",
		"SUMMARY:Architecture Sync",
		"STATUS:CANCELLED",
		"ORGANIZER;CN=Ada:mailto:ada@example.org",
		"ATTENDEE;CN=Alice:mailto:alice@example.test",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	}, "\r\n")
	cancelInv, err := calendar.ParseInvitation([]byte(cancelRaw))
	if err != nil {
		t.Fatalf("ParseInvitation(cancel): %v", err)
	}
	cancelMsg := calendar.EmailInvitationMessage{
		AccountID:       acctID,
		AccountEmail:    "alice@example.test",
		AccountCanSend:  true,
		From:            "ada@example.org",
		MessageIDHeader: "<arch-cancel-1@example.org>",
	}
	cancelView, err := h.svc.ReadEmailInvitation(ctx, wsID, cancelMsg, cancelInv)
	if err != nil || !cancelView.CanApply || !cancelView.Trusted {
		t.Fatalf("cancelView before apply = (%+v, %v), want CanApply=true Trusted=true", cancelView, err)
	}
	if err := h.svc.ApplyEmailInvitation(ctx, h.principal, cancelMsg, cancelInv); err != nil {
		t.Fatalf("ApplyEmailInvitation(cancel trashed): %v", err)
	}
	trashByUID, _ = h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
		WorkspaceID: wsID, Uid: reqInv.UID, Cutoff: "2000-01-01T00:00:00Z",
	})
	if len(trashByUID) != 1 || trashByUID[0].CancelledAt == "" || !strings.Contains(trashByUID[0].Ical, "STATUS:CANCELLED") {
		t.Fatalf("trashed row after trusted CANCEL = %+v, want cancelled_at set and STATUS:CANCELLED", trashByUID)
	}
	afterCancelReqView, err := h.svc.ReadEmailInvitation(ctx, wsID, reqMsg, reqInv)
	if err != nil || afterCancelReqView.CanReply || afterCancelReqView.Saved == nil || !afterCancelReqView.Saved.Cancelled {
		t.Fatalf("original request view after trusted CANCEL = (%+v, %v), want CanReply=false Saved.Cancelled=true", afterCancelReqView, err)
	}
}

// Regression tests for #1428 critic findings #1-#11.
func TestDeclineToTrashCriticRegressions(t *testing.T) {
	t.Parallel()

	buildICS := func(method, uid, stamp, seq, start, end, summary string, extra ...string) string {
		lines := []string{"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN"}
		if method != "" {
			lines = append(lines, "METHOD:"+method)
		}
		lines = append(lines,
			"BEGIN:VEVENT",
			"UID:"+uid,
			"DTSTAMP:"+stamp,
			"SEQUENCE:"+seq,
			"DTSTART:"+start,
			"DTEND:"+end,
			"SUMMARY:"+summary,
			"ORGANIZER;CN=Ada:mailto:ada@example.org",
		)
		hasAtt := false
		for _, e := range extra {
			if strings.HasPrefix(e, "ATTENDEE") {
				hasAtt = true
			}
		}
		if !hasAtt {
			lines = append(lines, "ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test")
		}
		lines = append(lines, extra...)
		lines = append(lines, "END:VEVENT", "END:VCALENDAR", "")
		return strings.Join(lines, "\r\n")
	}
	mustInv := func(t *testing.T, raw string) calendar.Invitation {
		t.Helper()
		inv, err := calendar.ParseInvitation([]byte(raw))
		if err != nil {
			t.Fatalf("ParseInvitation: %v", err)
		}
		return inv
	}
	msgFor := func(acctID, email, msgID string) calendar.EmailInvitationMessage {
		return calendar.EmailInvitationMessage{
			AccountID:       acctID,
			AccountEmail:    email,
			AccountCanSend:  true,
			From:            "ada@example.org",
			MessageIDHeader: msgID,
		}
	}
	const rrule4 = "RRULE:FREQ=WEEKLY;COUNT=4"

	t.Run("1_single_occurrence_cancel_does_not_cancel_whole_declined_series", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "P", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		req := mustInv(t, buildICS("REQUEST", "reg-1@example.test", "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Weekly", rrule4))
		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<1@x>"), req, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{}); err != nil {
			t.Fatalf("decline series: %v", err)
		}
		occCancel := mustInv(t, buildICS("CANCEL", "reg-1@example.test", "20270302T000000Z", "1", "20270322T100000Z", "20270322T110000Z", "Weekly", "RECURRENCE-ID:20270322T100000Z", "STATUS:CANCELLED"))
		if applied, err := h.svc.AutoApplyEmailInvitation(ctx, wsID, msgFor(acct, "alice@example.test", "<2@x>"), occCancel); err != nil || !applied {
			t.Fatalf("AutoApply single-occurrence CANCEL = (%v, %v), want (true, nil)", applied, err)
		}
		trashRows, err := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: "reg-1@example.test", Cutoff: "2000-01-01T00:00:00Z",
		})
		if err != nil || len(trashRows) != 1 || trashRows[0].CancelledAt != "" {
			t.Fatalf("whole series Trash row should NOT have cancelled_at set: %+v (err=%v)", trashRows, err)
		}
		seriesView, err := h.svc.ReadEmailInvitation(ctx, wsID, msgFor(acct, "alice@example.test", "<1@x>"), req)
		if err != nil || !seriesView.CanReply || seriesView.Saved == nil || seriesView.Saved.Cancelled {
			t.Fatalf("series card after single-occurrence cancel = (%+v, %v), want CanReply=true Cancelled=false", seriesView, err)
		}
		h.mailer.reset()
		if _, acceptedView, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<1@x>"), req, calendar.ParticipationAccepted, cal.ID, calendar.RespondEmailInvitationOptions{}); err != nil || acceptedView.Status != calendar.ParticipationAccepted || acceptedView.Saved == nil || acceptedView.Saved.Trashed {
			t.Fatalf("accept series after single-occurrence cancel = (%+v, %v)", acceptedView, err)
		}
		liveRows, _ := h.store.Queries().ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: wsID, Uid: "reg-1@example.test"})
		if len(liveRows) != 1 || len(expandOccurrenceKeys(t, ctx, liveRows[0].Ical, "2027-03-01", "2027-04-30")) != 3 {
			t.Fatalf("expected 1 live series with 3 non-canceled occurrences, got live=%d", len(liveRows))
		}
	})

	t.Run("2_unrelated_standalone_occurrences_same_uid_do_not_collide", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "P", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		occ1 := mustInv(t, buildICS("REQUEST", "reg-2@example.test", "20270301T000000Z", "0", "20270322T100000Z", "20270322T110000Z", "Occ One", "RECURRENCE-ID:20270322T100000Z"))
		occ2 := mustInv(t, buildICS("REQUEST", "reg-2@example.test", "20270301T000000Z", "0", "20270329T100000Z", "20270329T110000Z", "Occ Two", "RECURRENCE-ID:20270329T100000Z"))

		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<1@x>"), occ1, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{}); err != nil {
			t.Fatalf("decline occ1: %v", err)
		}
		view2, err := h.svc.ReadEmailInvitation(ctx, wsID, msgFor(acct, "alice@example.test", "<2@x>"), occ2)
		if err != nil || view2.Saved != nil || view2.Status != calendar.ParticipationNeedsAction || view2.State != "new" {
			t.Fatalf("occ2 card should be new/unsaved, got %+v (err=%v)", view2, err)
		}
		h.mailer.reset()
		if _, dec2View, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<2@x>"), occ2, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{}); err != nil || dec2View.Status != calendar.ParticipationDeclined || len(h.mailer.replies) != 1 || !strings.Contains(string(h.mailer.replies[0].Calendar), "RECURRENCE-ID:20270329T100000Z") {
			t.Fatalf("decline occ2 = (view=%+v, replies=%+v, err=%v)", dec2View, h.mailer.replies, err)
		}
		trashRows, _ := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: "reg-2@example.test", Cutoff: "2000-01-01T00:00:00Z",
		})
		if len(trashRows) != 2 {
			t.Fatalf("expected 2 separate Trash rows for occ1 & occ2, got %d", len(trashRows))
		}
	})

	t.Run("3_update_to_trashed_single_occurrence_updates_snapshot_and_override", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "P", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		series := seedLocalReceivedInvite(t, h, cal.ID, acct, "alice@example.test", "<1@x>", buildICS("", "reg-3@example.test", "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Weekly", rrule4))
		dec, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: "2027-03-22T10:00:00Z",
		}, calendar.RespondEventOptions{})
		if err != nil {
			t.Fatalf("decline occ: %v", err)
		}
		upd := mustInv(t, buildICS("REQUEST", "reg-3@example.test", "20270305T000000Z", "1", "20270322T150000Z", "20270322T160000Z", "Weekly moved", "RECURRENCE-ID:20270322T100000Z"))
		updView, err := h.svc.ReadEmailInvitation(ctx, wsID, msgFor(acct, "alice@example.test", "<2@x>"), upd)
		if err != nil || !updView.CanApply || updView.State != "newer" || len(updView.Changes) == 0 {
			t.Fatalf("update view on trashed occurrence = (%+v, %v), want CanApply=true newer with changes", updView, err)
		}
		if err := h.svc.ApplyEmailInvitation(ctx, h.principal, msgFor(acct, "alice@example.test", "<2@x>"), upd); err != nil {
			t.Fatalf("ApplyEmailInvitation(update trashed occurrence): %v", err)
		}
		restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec.TrashID)
		if err != nil {
			t.Fatalf("RestoreTrashEvent(updated trashed occurrence): %v", err)
		}
		if !strings.Contains(restored.Row.Ical, "SUMMARY:Weekly moved") || !strings.Contains(restored.Row.Ical, "DTSTART:20270322T150000Z") || restored.Participation != calendar.ParticipationDeclined {
			t.Fatalf("restored occurrence did not carry updated time/summary or declined status:\n%s", restored.Row.Ical)
		}
	})

	t.Run("4_accept_declined_occurrence_after_parent_edited_and_11_preserve_exdate_on_series_update", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "P", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		series := seedLocalReceivedInvite(t, h, cal.ID, acct, "alice@example.test", "<1@x>", buildICS("", "reg-4@example.test", "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Weekly", rrule4))
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: "2027-03-22T10:00:00Z",
		}, calendar.RespondEventOptions{}); err != nil {
			t.Fatalf("decline occ: %v", err)
		}
		// Organizer renames the whole series WITHOUT EXDATE:20270322T100000Z (Finding #11: must NOT resurrect Mar 22!).
		seriesRename := mustInv(t, buildICS("REQUEST", "reg-4@example.test", "20270304T000000Z", "1", "20270315T100000Z", "20270315T110000Z", "Weekly renamed", rrule4))
		if err := h.svc.ApplyEmailInvitation(ctx, h.principal, msgFor(acct, "alice@example.test", "<2@x>"), seriesRename); err != nil {
			t.Fatalf("ApplyEmailInvitation(series rename): %v", err)
		}
		liveAfterRename, err := h.svc.GetEvent(ctx, wsID, series.ID, "")
		if err != nil {
			t.Fatalf("GetEvent after rename: %v", err)
		}
		if occs := expandOccurrenceKeys(t, ctx, liveAfterRename.Row.Ical, "2027-03-01", "2027-04-30"); len(occs) != 3 {
			t.Fatalf("series update resurrected declined occurrence: got %d live occurrences, want 3", len(occs))
		}

		// Now Accept Mar 22 from Mail Invite Card after parent series fingerprint changed (Finding #4).
		h.mailer.reset()
		occReq := mustInv(t, buildICS("REQUEST", "reg-4@example.test", "20270301T000000Z", "0", "20270322T100000Z", "20270322T110000Z", "Weekly", "RECURRENCE-ID:20270322T100000Z"))
		_, accView, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<3@x>"), occReq, calendar.ParticipationAccepted, cal.ID, calendar.RespondEmailInvitationOptions{})
		if err != nil {
			t.Fatalf("accept occ after parent edit: %v", err)
		}
		if accView.Status != calendar.ParticipationAccepted || accView.Saved == nil || accView.Saved.Trashed {
			t.Fatalf("accView after accepting edited-parent occurrence = %+v, want accepted & live", accView)
		}
		if len(h.mailer.replies) != 1 || !strings.Contains(string(h.mailer.replies[0].Calendar), "UID:reg-4@example.test") || !strings.Contains(string(h.mailer.replies[0].Calendar), "RECURRENCE-ID:20270322T100000Z") {
			t.Fatalf("expected single-occurrence ACCEPTED reply with original UID & RECURRENCE-ID, got %+v", h.mailer.replies)
		}
		liveAll, _ := h.store.Queries().ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: wsID, Uid: "reg-4@example.test"})
		if len(liveAll) != 1 {
			t.Fatalf("expected 1 live series row (no duplicate), got %d", len(liveAll))
		}
	})

	t.Run("5_silent_decline_followed_by_notify_true_queues_reply", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "P", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		req := mustInv(t, buildICS("REQUEST", "reg-5@example.test", "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Once"))
		// Mail card: silent decline -> 0 replies, then Decline & send (notify:true, no comment) -> 1 reply!
		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<1@x>"), req, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		}); err != nil {
			t.Fatalf("silent decline: %v", err)
		}
		if len(h.mailer.replies) != 0 {
			t.Fatalf("silent decline queued %d replies, want 0", len(h.mailer.replies))
		}
		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<1@x>"), req, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true)},
		}); err != nil {
			t.Fatalf("notify=true decline on mail card: %v", err)
		}
		if len(h.mailer.replies) != 1 {
			t.Fatalf("notify=true after silent decline on mail card queued %d replies, want 1", len(h.mailer.replies))
		}

		// Calendar RSVP: restore silently-declined event, then Edit RSVP -> Decline & send (notify:true, no comment) -> 1 reply!
		tr, _ := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: "reg-5@example.test", Cutoff: "2000-01-01T00:00:00Z",
		})
		restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, tr[0].ID)
		if err != nil {
			t.Fatalf("restore: %v", err)
		}
		h.mailer.reset()
		if _, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), restored.Row.ID, calendar.CollectionETag(restored.Row.ID, restored.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true)},
		}); err != nil {
			t.Fatalf("calendar decline notify=true after restore: %v", err)
		}
		if len(h.mailer.replies) != 1 {
			t.Fatalf("calendar notify=true after restore queued %d replies, want 1", len(h.mailer.replies))
		}
	})

	t.Run("6_plain_deleted_occurrence_fallback_restore_preserves_recurrence_id", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "P", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		row := seedLocalReceivedInvite(t, h, cal.ID, acct, "alice@example.test", "<1@x>", buildICS("", "reg-6@example.test", "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Weekly", rrule4))
		userOrigin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{})
		delOcc, err := h.svc.DeleteEventWithResult(ctx, h.principal, userOrigin, row.ID, calendar.CollectionETag(row.ID, row.Version), calendar.EventScope{
			Scope: "occurrence", RecurrenceID: "2027-03-22T10:00:00Z",
		}, calendar.EventFollowActionKeep)
		if err != nil {
			t.Fatalf("plain delete occurrence: %v", err)
		}
		cur, _ := h.svc.GetEvent(ctx, wsID, row.ID, "")
		if err := h.svc.DeleteEvent(ctx, h.principal, userOrigin, row.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.EventScope{Scope: "series"}); err != nil {
			t.Fatalf("delete parent series: %v", err)
		}
		restored, err := h.svc.RestoreTrashEvent(ctx, h.principal, delOcc.TrashID)
		if err != nil {
			t.Fatalf("fallback restore plain-deleted occurrence: %v", err)
		}
		h.mailer.reset()
		if _, err := h.svc.RespondToEvent(ctx, h.principal, calendar.OriginInvitation(), restored.Row.ID, calendar.CollectionETag(restored.Row.ID, restored.Row.Version), calendar.ParticipationAccepted, calendar.EventScope{}); err != nil {
			t.Fatalf("accept restored plain-deleted occurrence: %v", err)
		}
		if len(h.mailer.replies) != 1 || !strings.Contains(string(h.mailer.replies[0].Calendar), "RECURRENCE-ID:20270322T100000Z") || !strings.Contains(string(h.mailer.replies[0].Calendar), "UID:reg-6@example.test") {
			t.Fatalf("reply after plain-deleted occurrence fallback restore missing RECURRENCE-ID or UID:\n%+v", h.mailer.replies)
		}
	})

	t.Run("7_multi_account_trashed_decline_does_not_leak_across_accounts", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "P", false, false)
		acctA := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")
		acctB := seedMailAccountForCalendarTest(t, h, "alice.work@example.test", "smtp.example.test")

		req := mustInv(t, buildICS("REQUEST", "reg-7@example.test", "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Shared Invite",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
			"ATTENDEE;CN=AliceWork;PARTSTAT=NEEDS-ACTION:mailto:alice.work@example.test",
		))
		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acctA, "alice@example.test", "<a@x>"), req, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{}); err != nil {
			t.Fatalf("account A decline: %v", err)
		}
		viewB, err := h.svc.ReadEmailInvitation(ctx, wsID, msgFor(acctB, "alice.work@example.test", "<b@x>"), req)
		if err != nil || viewB.Saved != nil || viewB.Status != calendar.ParticipationNeedsAction {
			t.Fatalf("account B card saw account A's decline: %+v (err=%v)", viewB, err)
		}
		h.mailer.reset()
		if _, accB, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acctB, "alice.work@example.test", "<b@x>"), req, calendar.ParticipationAccepted, cal.ID, calendar.RespondEmailInvitationOptions{}); err != nil || accB.Status != calendar.ParticipationAccepted {
			t.Fatalf("account B accept = (%+v, %v)", accB, err)
		}
		if len(h.mailer.replies) != 1 || h.mailer.replies[0].AccountID != acctB || !strings.Contains(string(h.mailer.replies[0].Calendar), "mailto:alice.work@example.test") {
			t.Fatalf("account B reply used wrong account/address: %+v", h.mailer.replies)
		}
	})

	t.Run("8_counter_proposal_on_trashed_invite_restores_without_duplicate_and_9_honors_calendar_id", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		calA := h.createCalendar(t, "CalA", false, false)
		calB := h.createCalendar(t, "CalB", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")
		// CreateMailAccount auto-provisions the account's primary mail_identities row.
		idents, err := h.store.Queries().ListMailIdentitiesForAccount(ctx, sqlcgen.ListMailIdentitiesForAccountParams{
			WorkspaceID: wsID, MailAccountID: acct,
		})
		if err != nil || len(idents) == 0 {
			t.Fatalf("ListMailIdentitiesForAccount: idents=%+v err=%v", idents, err)
		}
		h.mailer.sender = calendar.InvitationSender{
			IdentityID: idents[0].ID,
			AccountID:  acct,
			From:       calendar.Party{Name: "Alice", Address: "alice@example.test"},
		}

		req := mustInv(t, buildICS("REQUEST", "reg-8@example.test", "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Counter Me"))
		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgFor(acct, "alice@example.test", "<1@x>"), req, calendar.ParticipationDeclined, calA.ID, calendar.RespondEmailInvitationOptions{}); err != nil {
			t.Fatalf("decline into calA: %v", err)
		}
		// Counter-proposing on the trashed invite into calB restores cleanly (0 Trash rows, 1 live row in calB, 1 COUNTER email).
		if _, err := h.svc.CounterEmailInvitation(ctx, h.principal, msgFor(acct, "alice@example.test", "<1@x>"), req, calendar.CounterProposal{
			Status: calendar.ParticipationTentative,
			Start:  "2027-03-15T12:00:00Z",
			End:    "2027-03-15T13:00:00Z",
		}, calB.ID); err != nil {
			t.Fatalf("CounterEmailInvitation on trashed invite: %v", err)
		}
		liveRows, _ := h.store.Queries().ListCalendarEventsByUID(ctx, sqlcgen.ListCalendarEventsByUIDParams{WorkspaceID: wsID, Uid: "reg-8@example.test"})
		trashRows, _ := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: "reg-8@example.test", Cutoff: "2000-01-01T00:00:00Z",
		})
		if len(liveRows) != 1 || liveRows[0].CalendarID != calB.ID || len(trashRows) != 0 || len(h.mailer.organizerMessages()) != 1 {
			t.Fatalf("after counter on trashed: live=%+v trash=%d orgMsgs=%d", liveRows, len(trashRows), len(h.mailer.organizerMessages()))
		}
	})

	t.Run("10_mail_cancel_does_not_mutate_synced_calendar_trash_rows", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		localCal := h.createCalendar(t, "Local", false, false)
		syncedCal := h.createCalendar(t, "Synced", true, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		const sharedUID = "reg-10@example.test"
		// Seed a live local event + a trashed row belonging to the synced calendar with the same UID.
		seedLocalReceivedInvite(t, h, localCal.ID, acct, "alice@example.test", "<1@x>", buildICS("", sharedUID, "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Sync Safe"))
		syncedTrashID := id.MustNew(id.PrefixEvent)
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := q.InsertCalendarEventTrash(ctx, sqlcgen.InsertCalendarEventTrashParams{
				ID: syncedTrashID, WorkspaceID: wsID,
				CalendarID: sql.NullString{String: syncedCal.ID, Valid: true}, OriginalCalendarID: syncedCal.ID,
				CalendarName: syncedCal.Name, CalendarColor: syncedCal.Color,
				TrashKind: calendar.TrashKindEvent, TrashReason: calendar.TrashReasonDecline,
				Uid: sharedUID, Ical: buildICS("", sharedUID, "20270301T000000Z", "0", "20270315T100000Z", "20270315T110000Z", "Sync Safe"),
				Summary: "Sync Safe", StartsAt: "2027-03-15T10:00:00Z", EndsAt: "2027-03-15T11:00:00Z",
				DeletedAt: db.FormatTime(h.clk.Now()),
			})
			return err
		}); err != nil {
			t.Fatalf("seed synced trash row: %v", err)
		}
		cancelInv := mustInv(t, buildICS("CANCEL", sharedUID, "20270302T000000Z", "1", "20270315T100000Z", "20270315T110000Z", "Sync Safe", "STATUS:CANCELLED"))
		if err := h.svc.ApplyEmailInvitation(ctx, h.principal, msgFor(acct, "alice@example.test", "<2@x>"), cancelInv); err != nil {
			t.Fatalf("ApplyEmailInvitation(cancel): %v", err)
		}
		syncedTrashAfter, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
			WorkspaceID: wsID, ID: syncedTrashID, Cutoff: "2000-01-01T00:00:00Z",
		})
		if err != nil {
			t.Fatalf("GetCalendarEventTrash(synced): %v", err)
		}
		if syncedTrashAfter.CancelledAt != "" {
			t.Fatalf("Mail METHOD:CANCEL unexpectedly mutated synced calendar Trash row: cancelled_at=%q", syncedTrashAfter.CancelledAt)
		}
	})

	t.Run("11_local_single_occurrence_decline_restore_decline_again_leaves_no_duplicate_trash", func(t *testing.T) {
		t.Parallel()
		h := newTestHarness(t)
		ctx := t.Context()
		wsID := h.principal.WorkspaceID
		cal := h.createCalendar(t, "Work", false, false)
		acct := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

		const uid = "reg-11-occ@example.test"
		recurringInvite := strings.Join([]string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"BEGIN:VEVENT",
			"UID:" + uid,
			"DTSTAMP:20270301T000000Z",
			"SEQUENCE:0",
			"DTSTART:20270315T100000Z",
			"DTEND:20270315T110000Z",
			"RRULE:FREQ=WEEKLY;COUNT=4",
			"SUMMARY:Weekly Local Sync",
			"ORGANIZER;CN=Ada:mailto:ada@example.org",
			"ATTENDEE;CN=Alice;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:alice@example.test",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		}, "\r\n")
		series := seedLocalReceivedInvite(t, h, cal.ID, acct, "alice@example.test", "<reg11@example.org>", recurringInvite)
		occ2 := "2027-03-22T10:00:00Z"

		// 1. Decline occ2 -> 1 partial decline Trash row.
		firstDecline, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope:        "occurrence",
			RecurrenceID: occ2,
		}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		})
		if err != nil {
			t.Fatalf("first decline occ2: %v", err)
		}
		trashAfterFirst, err := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: uid, Cutoff: "2000-01-01T00:00:00Z",
		})
		if err != nil || len(trashAfterFirst) != 1 || trashAfterFirst[0].TrashReason != calendar.TrashReasonDecline {
			t.Fatalf("trash after first decline = (%+v, %v), want 1 decline row", trashAfterFirst, err)
		}

		// 2. Restore occ2 (keeping private as declined) -> 0 Trash rows.
		restored1, err := h.svc.RestoreTrashEvent(ctx, h.principal, firstDecline.TrashID)
		if err != nil {
			t.Fatalf("first restore occ2: %v", err)
		}
		if restored1.Row.ID != series.ID || restored1.Participation != calendar.ParticipationDeclined {
			t.Fatalf("first restore = id:%q part:%q", restored1.Row.ID, restored1.Participation)
		}

		// 3. Decline occ2 again via RespondToEventWithOptions -> exactly 1 Trash row (no duplicates).
		secondDecline, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(restored1.Row.ID, restored1.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope:        "occurrence",
			RecurrenceID: occ2,
		}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(true), Comment: "Still busy"},
		})
		if err != nil {
			t.Fatalf("second decline occ2: %v", err)
		}
		trashAfterSecond, err := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: uid, Cutoff: "2000-01-01T00:00:00Z",
		})
		if err != nil || len(trashAfterSecond) != 1 || trashAfterSecond[0].ID != secondDecline.TrashID || trashAfterSecond[0].TrashReason != calendar.TrashReasonDecline {
			t.Fatalf("trash after second decline = (%+v, %v), want 1 decline row (%q)", trashAfterSecond, err, secondDecline.TrashID)
		}

		// 4. Restore occ2 again and move it back to Trash via plain DeleteEvent
		//    (already-declined occurrence) -> still exactly 1 Trash row with trash_reason='decline'.
		restored2, err := h.svc.RestoreTrashEvent(ctx, h.principal, secondDecline.TrashID)
		if err != nil {
			t.Fatalf("second restore occ2: %v", err)
		}
		plainDelRes, _, err := h.svc.DeleteEventWithOptions(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), series.ID, calendar.CollectionETag(restored2.Row.ID, restored2.Row.Version), calendar.EventScope{
			Scope:        "occurrence",
			RecurrenceID: occ2,
		}, calendar.EventFollowActionKeep, calendar.DeleteEventOptions{})
		if err != nil {
			t.Fatalf("plain delete of restored already-declined occ2: %v", err)
		}
		trashAfterThird, err := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: uid, Cutoff: "2000-01-01T00:00:00Z",
		})
		if err != nil || len(trashAfterThird) != 1 || trashAfterThird[0].ID != plainDelRes.TrashID || trashAfterThird[0].TrashReason != calendar.TrashReasonDecline {
			t.Fatalf("trash after plain delete of already-declined occ2 = (%+v, %v), want 1 decline row (%q)", trashAfterThird, err, plainDelRes.TrashID)
		}
	})
}
