package calendar_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestRestoreTrashMetadataAndPastClock(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	// h.clk starts at 2027-04-10T09:00:00Z.
	cal := h.createCalendar(t, "Personal", false, false)
	acctID := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")

	buildInvite := func(uid, dtstart, dtend, summary string, extra ...string) string {
		lines := []string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
			"BEGIN:VEVENT",
			"UID:" + uid,
			"DTSTAMP:20270401T000000Z",
			"SEQUENCE:0",
			dtstart,
			dtend,
			"SUMMARY:" + summary,
			"ORGANIZER;CN=Ada:mailto:ada@example.org",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		}
		lines = append(lines, extra...)
		lines = append(lines, "END:VEVENT", "END:VCALENDAR", "")
		return strings.Join(lines, "\r\n")
	}

	// 1. Plain-deleted solo event -> WasDeclined=false, IsPast=false, OrganizerCancelled=false.
	var solo sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		solo, err = h.svc.CreateEventTx(ctx, q, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), h.principal.WorkspaceID, cal.ID, "", calendar.Fields{
			Summary:  strPtr("Future solo"),
			Start:    strPtr("2027-04-11T10:00:00"),
			End:      strPtr("2027-04-11T11:00:00"),
			Timezone: strPtr("UTC"),
		})
		return err
	}); err != nil {
		t.Fatalf("CreateEventTx: %v", err)
	}
	if err := h.svc.DeleteEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), solo.ID, calendar.CollectionETag(solo.ID, solo.Version), calendar.EventScope{}); err != nil {
		t.Fatalf("DeleteEvent: %v", err)
	}
	restoredSolo, err := h.svc.RestoreTrashEvent(ctx, h.principal, solo.ID)
	if err != nil {
		t.Fatalf("RestoreTrashEvent(solo): %v", err)
	}
	if restoredSolo.WasDeclined || restoredSolo.IsPast || restoredSolo.OrganizerCancelled || restoredSolo.RecurrenceID != "" {
		t.Fatalf("solo restore meta = {declined:%v past:%v cancelled:%v rid:%q}, want all false/empty",
			restoredSolo.WasDeclined, restoredSolo.IsPast, restoredSolo.OrganizerCancelled, restoredSolo.RecurrenceID)
	}

	// 2. Future declined invite -> WasDeclined=true, IsPast=false.
	futureEvt := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<f1@example.org>",
		buildInvite("meta-future@example.test", "DTSTART:20270410T100000Z", "DTEND:20270410T110000Z", "Future Meeting"))
	decFuture, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), futureEvt.ID, calendar.CollectionETag(futureEvt.ID, futureEvt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("decline future: %v", err)
	}
	resFuture, err := h.svc.RestoreTrashEvent(ctx, h.principal, decFuture.TrashID)
	if err != nil {
		t.Fatalf("restore future: %v", err)
	}
	if !resFuture.WasDeclined || resFuture.IsPast || resFuture.OrganizerCancelled || resFuture.Participation != calendar.ParticipationDeclined {
		t.Fatalf("future restore = {declined:%v past:%v cancelled:%v part:%q}", resFuture.WasDeclined, resFuture.IsPast, resFuture.OrganizerCancelled, resFuture.Participation)
	}

	// 3. In-progress declined invite (08:30–09:30 when clock is 09:00) -> WasDeclined=true, IsPast=false!
	inProgEvt := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<ip1@example.org>",
		buildInvite("meta-inprog@example.test", "DTSTART:20270410T083000Z", "DTEND:20270410T093000Z", "In Progress Meeting"))
	decInProg, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), inProgEvt.ID, calendar.CollectionETag(inProgEvt.ID, inProgEvt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("decline in-progress: %v", err)
	}
	resInProg, err := h.svc.RestoreTrashEvent(ctx, h.principal, decInProg.TrashID)
	if err != nil {
		t.Fatalf("restore in-progress: %v", err)
	}
	if !resInProg.WasDeclined || resInProg.IsPast || resInProg.OrganizerCancelled {
		t.Fatalf("in-progress restore = {declined:%v past:%v cancelled:%v}, want declined=true past=false",
			resInProg.WasDeclined, resInProg.IsPast, resInProg.OrganizerCancelled)
	}

	// 4. Past declined invite (07:00–09:00 exact end == clock 09:00) -> WasDeclined=true, IsPast=true!
	pastEvt := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<p1@example.org>",
		buildInvite("meta-past@example.test", "DTSTART:20270410T070000Z", "DTEND:20270410T090000Z", "Ended Meeting"))
	decPast, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), pastEvt.ID, calendar.CollectionETag(pastEvt.ID, pastEvt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("decline past: %v", err)
	}
	resPast, err := h.svc.RestoreTrashEvent(ctx, h.principal, decPast.TrashID)
	if err != nil {
		t.Fatalf("restore past: %v", err)
	}
	if !resPast.WasDeclined || !resPast.IsPast || resPast.OrganizerCancelled {
		t.Fatalf("past restore = {declined:%v past:%v cancelled:%v}, want declined=true past=true",
			resPast.WasDeclined, resPast.IsPast, resPast.OrganizerCancelled)
	}

	// 5. All-day declined invite today (2027-04-10 to 2027-04-11 exclusive) -> IsPast=false;
	//    yesterday (2027-04-09 to 2027-04-10 exclusive) -> IsPast=true.
	todayAllDay := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<ad1@example.org>",
		buildInvite("meta-allday-today@example.test", "DTSTART;VALUE=DATE:20270410", "DTEND;VALUE=DATE:20270411", "Today Offsite"))
	decTodayAD, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), todayAllDay.ID, calendar.CollectionETag(todayAllDay.ID, todayAllDay.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("decline today all-day: %v", err)
	}
	resTodayAD, err := h.svc.RestoreTrashEvent(ctx, h.principal, decTodayAD.TrashID)
	if err != nil {
		t.Fatalf("restore today all-day: %v", err)
	}
	if !resTodayAD.WasDeclined || resTodayAD.IsPast {
		t.Fatalf("today all-day restore = {declined:%v past:%v}, want declined=true past=false", resTodayAD.WasDeclined, resTodayAD.IsPast)
	}

	yestAllDay := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<ad2@example.org>",
		buildInvite("meta-allday-yest@example.test", "DTSTART;VALUE=DATE:20270409", "DTEND;VALUE=DATE:20270410", "Yesterday Offsite"))
	decYestAD, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), yestAllDay.ID, calendar.CollectionETag(yestAllDay.ID, yestAllDay.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
		Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
	})
	if err != nil {
		t.Fatalf("decline yesterday all-day: %v", err)
	}
	resYestAD, err := h.svc.RestoreTrashEvent(ctx, h.principal, decYestAD.TrashID)
	if err != nil {
		t.Fatalf("restore yesterday all-day: %v", err)
	}
	if !resYestAD.WasDeclined || !resYestAD.IsPast {
		t.Fatalf("yesterday all-day restore = {declined:%v past:%v}, want declined=true past=true", resYestAD.WasDeclined, resYestAD.IsPast)
	}

	// 6. Ongoing recurring series whose first occurrence started in the past (Apr 3)
	//    but has future occurrences (Apr 17, Apr 24) -> whole-series restore is NOT past!
	//    Declining only the past Apr 3 occurrence -> partial occurrence restore IS past with RecurrenceID set;
	//    declining the future Apr 17 occurrence -> partial occurrence restore is NOT past with RecurrenceID set!
	series := seedLocalReceivedInvite(t, h, cal.ID, acctID, "alice@example.test", "<rec1@example.org>",
		buildInvite("meta-recurring@example.test", "DTSTART:20270403T100000Z", "DTEND:20270403T110000Z", "Weekly Sync", "RRULE:FREQ=WEEKLY;COUNT=4"))
	pastOcc := "2027-04-03T10:00:00Z"
	futureOcc := "2027-04-17T10:00:00Z"

	decPastOcc, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.ParticipationDeclined, calendar.EventScope{
		Scope: "occurrence", RecurrenceID: pastOcc,
	}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
	if err != nil {
		t.Fatalf("decline past occ: %v", err)
	}
	resPastOcc, err := h.svc.RestoreTrashEvent(ctx, h.principal, decPastOcc.TrashID)
	if err != nil {
		t.Fatalf("restore past occ: %v", err)
	}
	if !resPastOcc.WasDeclined || !resPastOcc.IsPast || resPastOcc.RecurrenceID != pastOcc {
		t.Fatalf("past occ restore = {declined:%v past:%v rid:%q}, want declined=true past=true rid=%q",
			resPastOcc.WasDeclined, resPastOcc.IsPast, resPastOcc.RecurrenceID, pastOcc)
	}

	curSeries, err := h.svc.GetEvent(ctx, h.principal.WorkspaceID, series.ID, "")
	if err != nil {
		t.Fatalf("GetEvent(series): %v", err)
	}
	decFutureOcc, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(curSeries.Row.ID, curSeries.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
		Scope: "occurrence", RecurrenceID: futureOcc,
	}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
	if err != nil {
		t.Fatalf("decline future occ: %v", err)
	}
	resFutureOcc, err := h.svc.RestoreTrashEvent(ctx, h.principal, decFutureOcc.TrashID)
	if err != nil {
		t.Fatalf("restore future occ: %v", err)
	}
	if !resFutureOcc.WasDeclined || resFutureOcc.IsPast || resFutureOcc.RecurrenceID != futureOcc {
		t.Fatalf("future occ restore = {declined:%v past:%v rid:%q}, want declined=true past=false rid=%q",
			resFutureOcc.WasDeclined, resFutureOcc.IsPast, resFutureOcc.RecurrenceID, futureOcc)
	}

	curSeries, _ = h.svc.GetEvent(ctx, h.principal.WorkspaceID, series.ID, "")
	decWhole, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(curSeries.Row.ID, curSeries.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
		Scope: "series",
	}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
	if err != nil {
		t.Fatalf("decline whole series: %v", err)
	}
	resWhole, err := h.svc.RestoreTrashEvent(ctx, h.principal, decWhole.TrashID)
	if err != nil {
		t.Fatalf("restore whole series: %v", err)
	}
	if !resWhole.WasDeclined || resWhole.IsPast || resWhole.RecurrenceID != "" {
		t.Fatalf("ongoing whole series restore = {declined:%v past:%v rid:%q}, want declined=true past=false rid=''",
			resWhole.WasDeclined, resWhole.IsPast, resWhole.RecurrenceID)
	}

	// Advance clock past the final occurrence (Apr 24 + 1 day -> Apr 25), decline again and restore -> IsPast=true!
	h.clk.Set(time.Date(2027, 4, 25, 0, 0, 0, 0, time.UTC))
	decWholePast, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), resWhole.Row.ID, calendar.CollectionETag(resWhole.Row.ID, resWhole.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
		Scope: "series",
	}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
	if err != nil {
		t.Fatalf("decline ended series: %v", err)
	}
	resWholePast, err := h.svc.RestoreTrashEvent(ctx, h.principal, decWholePast.TrashID)
	if err != nil {
		t.Fatalf("restore ended series: %v", err)
	}
	if !resWholePast.WasDeclined || !resWholePast.IsPast {
		t.Fatalf("ended whole series restore = {declined:%v past:%v}, want declined=true past=true",
			resWholePast.WasDeclined, resWholePast.IsPast)
	}
}

func TestRestoreTrashMailReconciliationAndOccurrenceReplies(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	// h.clk is 2027-04-10T09:00:00Z.
	cal := h.createCalendar(t, "Personal", false, false)
	acctA := seedMailAccountForCalendarTest(t, h, "alice@example.test", "smtp.example.test")
	acctB := seedMailAccountForCalendarTest(t, h, "alice-alt@example.test", "smtp.example.test")

	buildMethodICS := func(method, uid, seq, dtstamp, dtstart, dtend, summary, location string, extra ...string) string {
		lines := []string{
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//Test//EN",
		}
		if method != "" {
			lines = append(lines, "METHOD:"+method)
		}
		lines = append(lines,
			"BEGIN:VEVENT",
			"UID:"+uid,
			"DTSTAMP:"+dtstamp,
			"SEQUENCE:"+seq,
			"DTSTART:"+dtstart,
			"DTEND:"+dtend,
			"SUMMARY:"+summary,
		)
		if location != "" {
			lines = append(lines, "LOCATION:"+location)
		}
		lines = append(lines,
			"ORGANIZER;CN=Ada:mailto:ada@example.org",
			"ATTENDEE;CN=Alice;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.test",
		)
		lines = append(lines, extra...)
		lines = append(lines, "END:VEVENT", "END:VCALENDAR", "")
		return strings.Join(lines, "\r\n")
	}
	mustParse := func(raw string) calendar.Invitation {
		t.Helper()
		inv, err := calendar.ParseInvitation([]byte(raw))
		if err != nil {
			t.Fatalf("ParseInvitation: %v\n%s", err, raw)
		}
		return inv
	}

	t.Run("newer_trusted_request_merges_and_preserves_declined_while_ignoring_untrusted_and_other_account", func(t *testing.T) {
		evt := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<orig-req@example.org>",
			buildMethodICS("", "rec-req-1@example.test", "0", "20270401T000000Z", "20270415T100000Z", "20270415T110000Z", "Design Review", "Room A"))
		dec, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		})
		if err != nil {
			t.Fatalf("decline: %v", err)
		}

		// Seed candidates out of order:
		// 1) Higher SEQUENCE from untrusted spoofed sender -> must be ignored!
		// 2) Higher SEQUENCE on Account B -> must be ignored!
		// 3) Trusted SEQUENCE 1 (Room B) + Trusted SEQUENCE 1 with newer DTSTAMP (Room C, moved to 14:00) -> Room C must win!
		h.mailLookup.set(
			calendar.MailInvitationCandidate{
				MessageID: "msg_spoof", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "mallory@evil.test", MessageIDHeader: "<spoof@evil.test>", SenderVerified: true,
				Invitation: mustParse(buildMethodICS("REQUEST", "rec-req-1@example.test", "99", "20270409T000000Z", "20270415T190000Z", "20270415T200000Z", "Hijacked", "Evil Room")),
			},
			calendar.MailInvitationCandidate{
				MessageID: "msg_unverified", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "ada@example.org", MessageIDHeader: "<forged@example.org>", SenderVerified: false,
				Invitation: mustParse(buildMethodICS("CANCEL", "rec-req-1@example.test", "88", "20270409T000000Z", "20270415T100000Z", "20270415T110000Z", "Forged Unverified Cancel", "")),
			},
			calendar.MailInvitationCandidate{
				MessageID: "msg_acctB", AccountID: acctB, AccountEmail: "alice-alt@example.test",
				From: "ada@example.org", MessageIDHeader: "<acctB@example.org>", SenderVerified: true,
				Invitation: mustParse(buildMethodICS("CANCEL", "rec-req-1@example.test", "50", "20270409T000000Z", "20270415T100000Z", "20270415T110000Z", "Canceled on B", "")),
			},
			calendar.MailInvitationCandidate{
				MessageID: "msg_seq1_later", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "ada@example.org", MessageIDHeader: "<upd2@example.org>", SenderVerified: true,
				References: []string{"<orig-req@example.org>"},
				Invitation: mustParse(buildMethodICS("REQUEST", "rec-req-1@example.test", "1", "20270405T120000Z", "20270415T140000Z", "20270415T150000Z", "Design Review Final", "Room C")),
			},
			calendar.MailInvitationCandidate{
				MessageID: "msg_seq1_early", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "ada@example.org", MessageIDHeader: "<upd1@example.org>", SenderVerified: true,
				Invitation: mustParse(buildMethodICS("REQUEST", "rec-req-1@example.test", "1", "20270403T120000Z", "20270415T120000Z", "20270415T130000Z", "Design Review Intermediate", "Room B")),
			},
		)
		h.mailer.reset()
		res, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec.TrashID)
		if err != nil {
			t.Fatalf("RestoreTrashEvent: %v", err)
		}
		if !res.WasDeclined || res.IsPast || res.OrganizerCancelled || !res.ReconciledUpdate {
			t.Fatalf("restore meta = {declined:%v past:%v cancelled:%v reconciled:%v}", res.WasDeclined, res.IsPast, res.OrganizerCancelled, res.ReconciledUpdate)
		}
		if res.Row.Summary != "Design Review Final" || res.Row.StartsAt != "2027-04-15T14:00:00Z" || !strings.Contains(res.Row.Ical, "LOCATION:Room C") {
			t.Fatalf("restored event details not reconciled: summary=%q start=%q ical=\n%s", res.Row.Summary, res.Row.StartsAt, res.Row.Ical)
		}
		if res.Participation != calendar.ParticipationDeclined || calendar.Participation(res.Row.Ical, "alice@example.test") != calendar.ParticipationDeclined {
			t.Fatalf("restored event failed to preserve PARTSTAT=DECLINED: part=%q ical=\n%s", res.Participation, res.Row.Ical)
		}
		if len(h.mailer.replies) != 0 {
			t.Fatalf("restore must not send emails, got %d", len(h.mailer.replies))
		}
	})

	t.Run("newer_trusted_cancel_supersedes_trashed_invite_without_restoring_live", func(t *testing.T) {
		evt := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<orig-can@example.org>",
			buildMethodICS("", "rec-can-1@example.test", "0", "20270401T000000Z", "20270416T100000Z", "20270416T110000Z", "Canceled Sync", ""))
		dec, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), evt.ID, calendar.CollectionETag(evt.ID, evt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		})
		if err != nil {
			t.Fatalf("decline: %v", err)
		}
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_cancel", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<can1@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("CANCEL", "rec-can-1@example.test", "1", "20270406T000000Z", "20270416T100000Z", "20270416T110000Z", "Canceled Sync", "")),
		})
		res, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec.TrashID)
		if err != nil {
			t.Fatalf("RestoreTrashEvent(canceled): %v", err)
		}
		if !res.OrganizerCancelled || !res.WasDeclined || res.IsPast {
			t.Fatalf("canceled restore meta = {cancelled:%v declined:%v past:%v}, want true/true/false", res.OrganizerCancelled, res.WasDeclined, res.IsPast)
		}
		// Must NOT exist in live calendar_events!
		if _, err := h.svc.GetEvent(ctx, wsID, evt.ID, ""); err == nil {
			t.Fatalf("canceled event was wrongly restored into live calendar_events")
		}
		// Trash row is marked cancelled_at, and second restore is idempotently OrganizerCancelled.
		trashRow, err := h.store.Queries().GetCalendarEventTrash(ctx, sqlcgen.GetCalendarEventTrashParams{
			WorkspaceID: wsID, ID: dec.TrashID, Cutoff: "2000-01-01T00:00:00Z",
		})
		if err != nil || trashRow.CancelledAt == "" {
			t.Fatalf("expected Trash row marked cancelled_at, got (%+v, %v)", trashRow, err)
		}
		h.mailLookup.set() // Even without Mail candidates, cancelled_at keeps restore clean.
		res2, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec.TrashID)
		if err != nil || !res2.OrganizerCancelled || !res2.WasDeclined {
			t.Fatalf("second restore after cancelled_at = (%+v, %v)", res2, err)
		}
	})

	t.Run("single_occurrence_cancel_on_whole_declined_series_only_cancels_that_occurrence", func(t *testing.T) {
		series := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<orig-ser@example.org>",
			buildMethodICS("", "rec-ser-1@example.test", "0", "20270401T000000Z", "20270412T100000Z", "20270412T110000Z", "Weekly Planning", "", "RRULE:FREQ=WEEKLY;COUNT=3"))
		dec, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.ParticipationDeclined, calendar.EventScope{Scope: "series"}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		})
		if err != nil {
			t.Fatalf("decline series: %v", err)
		}
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_occ_can", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<occ-can@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("CANCEL", "rec-ser-1@example.test", "1", "20270406T000000Z", "20270419T100000Z", "20270419T110000Z", "Weekly Planning", "", "RECURRENCE-ID:20270419T100000Z")),
		})
		res, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec.TrashID)
		if err != nil {
			t.Fatalf("restore series with 1 canceled occurrence: %v", err)
		}
		if res.OrganizerCancelled || !res.WasDeclined || !res.ReconciledUpdate {
			t.Fatalf("series restore meta = {cancelled:%v declined:%v reconciled:%v}, want false/true/true",
				res.OrganizerCancelled, res.WasDeclined, res.ReconciledUpdate)
		}
		// Remaining 2 occurrences live, Apr 19 skipped via STATUS:CANCELLED!
		if occs := expandOccurrenceKeys(t, ctx, res.Row.Ical, "2027-04-01", "2027-05-01"); len(occs) != 2 {
			t.Fatalf("expected 2 live occurrences after 1 canceled, got %v", occs)
		}
	})

	t.Run("partial_occurrence_reconciliation_and_fallback_occurrence_scope_reply", func(t *testing.T) {
		series := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<orig-occ-thread@example.org>",
			buildMethodICS("", "rec-occ-1@example.test", "0", "20270401T000000Z", "20270412T100000Z", "20270412T110000Z", "Standup", "Room 1", "RRULE:FREQ=WEEKLY;COUNT=4"))
		occ2 := "2027-04-19T10:00:00Z"
		occ3 := "2027-04-26T10:00:00Z"
		occ4 := "2027-05-03T10:00:00Z"

		// Decline occ2 -> organizer updates occ2 to Room 99 & 15:00 -> restore reconciles occ2 with PARTSTAT=DECLINED.
		dec2, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(series.ID, series.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occ2,
		}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
		if err != nil {
			t.Fatalf("decline occ2: %v", err)
		}
		h.mailLookup.set(
			// Cancel for a DIFFERENT occurrence (occ3) must NOT cancel occ2!
			calendar.MailInvitationCandidate{
				MessageID: "msg_can_occ3", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "ada@example.org", MessageIDHeader: "<can3@example.org>", SenderVerified: true,
				Invitation: mustParse(buildMethodICS("CANCEL", "rec-occ-1@example.test", "1", "20270405T000000Z", "20270426T100000Z", "20270426T110000Z", "Standup", "", "RECURRENCE-ID:20270426T100000Z")),
			},
			// Update for occ2 (Room 99, 15:00-16:00).
			calendar.MailInvitationCandidate{
				MessageID: "msg_upd_occ2", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "ada@example.org", MessageIDHeader: "<upd2@example.org>", SenderVerified: true,
				Invitation: mustParse(buildMethodICS("REQUEST", "rec-occ-1@example.test", "1", "20270405T000000Z", "20270419T150000Z", "20270419T160000Z", "Standup Moved", "Room 99", "RECURRENCE-ID:20270419T100000Z")),
			},
		)
		res2, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec2.TrashID)
		if err != nil {
			t.Fatalf("restore occ2: %v", err)
		}
		if res2.OrganizerCancelled || !res2.WasDeclined || res2.IsPast || !res2.ReconciledUpdate || res2.RecurrenceID != occ2 {
			t.Fatalf("restore occ2 meta = {cancelled:%v declined:%v past:%v reconciled:%v rid:%q}",
				res2.OrganizerCancelled, res2.WasDeclined, res2.IsPast, res2.ReconciledUpdate, res2.RecurrenceID)
		}
		if res2.Participation != calendar.ParticipationDeclined || !strings.Contains(res2.Row.Ical, "LOCATION:Room 99") || !strings.Contains(res2.Row.Ical, "SUMMARY:Standup Moved") {
			t.Fatalf("reconciled occ2 missing details or DECLINED:\n%s", res2.Row.Ical)
		}

		// Decline occ3 -> occ3 has matching CANCEL in Mail -> restore reports OrganizerCancelled without re-attaching occ3!
		cur, _ := h.svc.GetEvent(ctx, wsID, series.ID, "")
		dec3, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(cur.Row.ID, cur.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occ3,
		}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
		if err != nil {
			t.Fatalf("decline occ3: %v", err)
		}
		res3, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec3.TrashID)
		if err != nil {
			t.Fatalf("restore canceled occ3: %v", err)
		}
		if !res3.OrganizerCancelled || !res3.WasDeclined || res3.RecurrenceID != occ3 {
			t.Fatalf("canceled occ3 meta = {cancelled:%v declined:%v rid:%q}", res3.OrganizerCancelled, res3.WasDeclined, res3.RecurrenceID)
		}
		// Verify occ3 was NOT re-attached onto live parent series.
		curAfter3, _ := h.svc.GetEvent(ctx, wsID, series.ID, "")
		for _, k := range expandOccurrenceKeys(t, ctx, curAfter3.Row.Ical, "2027-04-01", "2027-05-15") {
			if k.RecurrenceID == occ3 {
				t.Fatalf("canceled occ3 was wrongly re-attached onto live series")
			}
		}

		// Decline occ4, delete parent series, restore occ4 standalone -> RecurrenceID is set AND RespondToEvent with scope="occurrence" works!
		h.mailLookup.set()
		dec4, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), series.ID, calendar.CollectionETag(curAfter3.Row.ID, curAfter3.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occ4,
		}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
		if err != nil {
			t.Fatalf("decline occ4: %v", err)
		}
		curBeforeDel, _ := h.svc.GetEvent(ctx, wsID, series.ID, "")
		if err := h.svc.DeleteEvent(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), series.ID, calendar.CollectionETag(curBeforeDel.Row.ID, curBeforeDel.Row.Version), calendar.EventScope{Scope: "series"}); err != nil {
			t.Fatalf("delete parent series: %v", err)
		}
		res4, err := h.svc.RestoreTrashEvent(ctx, h.principal, dec4.TrashID)
		if err != nil {
			t.Fatalf("restore standalone occ4: %v", err)
		}
		if !res4.WasDeclined || res4.IsPast || res4.RecurrenceID != occ4 || res4.Participation != calendar.ParticipationDeclined {
			t.Fatalf("standalone occ4 restore = {declined:%v past:%v rid:%q part:%q}", res4.WasDeclined, res4.IsPast, res4.RecurrenceID, res4.Participation)
		}
		h.mailer.reset()
		if _, err := h.svc.RespondToEvent(ctx, h.principal, calendar.OriginInvitation(), res4.Row.ID, calendar.CollectionETag(res4.Row.ID, res4.Row.Version), calendar.ParticipationTentative, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occ4,
		}); err != nil {
			t.Fatalf("RespondToEvent(scope=occurrence) on standalone restored occurrence: %v", err)
		}
		if len(h.mailer.replies) != 1 || h.mailer.replies[0].AccountID != acctA || h.mailer.replies[0].InReplyTo != "<orig-occ-thread@example.org>" || !strings.Contains(string(h.mailer.replies[0].Calendar), "RECURRENCE-ID:20270503T100000Z") || !strings.Contains(string(h.mailer.replies[0].Calendar), "PARTSTAT=TENTATIVE") {
			t.Fatalf("standalone occurrence reply = %+v", h.mailer.replies)
		}
	})

	t.Run("critic_regressions_reschedule_cancel_revival_standalone_occ_partstat_incomplete_and_tz", func(t *testing.T) {
		// Major #2: Rescheduled whole-series REQUEST (DTSTART shifted from 10:00 to 11:00) must NOT falsely report
		// a declined single occurrence as canceled, whereas explicit EXDATE or shortened COUNT MUST report canceled.
		seriesResched := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<resched@example.org>",
			buildMethodICS("", "reg-resched@example.test", "0", "20270401T000000Z", "20270412T100000Z", "20270412T110000Z", "Weekly", "", "RRULE:FREQ=WEEKLY;COUNT=4"))
		occApr19 := "2027-04-19T10:00:00Z"
		occApr26 := "2027-04-26T10:00:00Z"
		occMay03 := "2027-05-03T10:00:00Z"

		decShift, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), seriesResched.ID, calendar.CollectionETag(seriesResched.ID, seriesResched.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occApr19,
		}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
		if err != nil {
			t.Fatalf("decline occApr19: %v", err)
		}
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_shift", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<shift@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("REQUEST", "reg-resched@example.test", "1", "20270405T000000Z", "20270412T110000Z", "20270412T120000Z", "Weekly 11am", "", "RRULE:FREQ=WEEKLY;COUNT=4")),
		})
		resShift, err := h.svc.RestoreTrashEvent(ctx, h.principal, decShift.TrashID)
		if err != nil || resShift.OrganizerCancelled || !resShift.WasDeclined {
			t.Fatalf("rescheduled series falsely canceled occurrence: res=(%+v, err=%v)", resShift, err)
		}

		// Explicit EXDATE for Apr 26 -> OrganizerCancelled=true!
		curRS, _ := h.svc.GetEvent(ctx, wsID, seriesResched.ID, "")
		decExdate, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), seriesResched.ID, calendar.CollectionETag(curRS.Row.ID, curRS.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occApr26,
		}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
		if err != nil {
			t.Fatalf("decline occApr26: %v", err)
		}
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_exdate", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<exdate@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("REQUEST", "reg-resched@example.test", "1", "20270405T000000Z", "20270412T100000Z", "20270412T110000Z", "Weekly", "", "RRULE:FREQ=WEEKLY;COUNT=4", "EXDATE:20270426T100000Z")),
		})
		resExdate, err := h.svc.RestoreTrashEvent(ctx, h.principal, decExdate.TrashID)
		if err != nil || !resExdate.OrganizerCancelled {
			t.Fatalf("explicit EXDATE did not report OrganizerCancelled=true: (%+v, %v)", resExdate, err)
		}

		// Shortened COUNT=2 (ends Apr 19, removing May 3) -> OrganizerCancelled=true!
		curRS, _ = h.svc.GetEvent(ctx, wsID, seriesResched.ID, "")
		decShort, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), seriesResched.ID, calendar.CollectionETag(curRS.Row.ID, curRS.Row.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occMay03,
		}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
		if err != nil {
			t.Fatalf("decline occMay03: %v", err)
		}
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_short", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<short@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("REQUEST", "reg-resched@example.test", "1", "20270405T000000Z", "20270412T100000Z", "20270412T110000Z", "Weekly", "", "RRULE:FREQ=WEEKLY;COUNT=2")),
		})
		resShort, err := h.svc.RestoreTrashEvent(ctx, h.principal, decShort.TrashID)
		if err != nil || !resShort.OrganizerCancelled {
			t.Fatalf("shortened COUNT did not report OrganizerCancelled=true: (%+v, %v)", resShort, err)
		}

		// Major #3: After canceling an occurrence at SEQUENCE=2, a second restore with only an older REQUEST (SEQUENCE=1)
		// MUST NOT revive the canceled occurrence! Also verify Minor #10: no series-wide tombstone while live parent exists!
		seriesRev := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<rev@example.org>",
			buildMethodICS("", "reg-revive@example.test", "0", "20270401T000000Z", "20270412T100000Z", "20270412T110000Z", "Revive Guard", "", "RRULE:FREQ=WEEKLY;COUNT=3"))
		decRev, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), seriesRev.ID, calendar.CollectionETag(seriesRev.ID, seriesRev.Version), calendar.ParticipationDeclined, calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occApr19,
		}, calendar.RespondEventOptions{Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)}})
		if err != nil {
			t.Fatalf("decline rev occ: %v", err)
		}
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_rev_can", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<revcan@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("CANCEL", "reg-revive@example.test", "2", "20270406T000000Z", "20270419T100000Z", "20270419T110000Z", "Revive Guard", "")),
		})
		resRev1, err := h.svc.RestoreTrashEvent(ctx, h.principal, decRev.TrashID)
		if err != nil || !resRev1.OrganizerCancelled {
			t.Fatalf("first restore of canceled occ = (%+v, %v)", resRev1, err)
		}
		// Minor #10: live parent series still exists, so no series-wide cancellation tombstone was written.
		if _, tombErr := h.store.Queries().GetCalendarInvitationCancellation(ctx, sqlcgen.GetCalendarInvitationCancellationParams{
			WorkspaceID: wsID, Uid: "reg-revive@example.test",
		}); tombErr == nil {
			t.Fatalf("unexpected series-wide cancellation tombstone written while live parent series still exists")
		}
		// Second restore with only older SEQUENCE=1 REQUEST MUST NOT revive the SEQUENCE=2 canceled occurrence!
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_rev_old_req", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<revold@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("REQUEST", "reg-revive@example.test", "1", "20270404T000000Z", "20270419T140000Z", "20270419T150000Z", "Older Update", "Room Old", "RECURRENCE-ID:20270419T100000Z")),
		})
		resRev2, err := h.svc.RestoreTrashEvent(ctx, h.principal, decRev.TrashID)
		if err != nil || !resRev2.OrganizerCancelled {
			t.Fatalf("older REQUEST revived canceled occurrence: (%+v, %v)", resRev2, err)
		}

		// Major #4 & Minor #7: Standalone single-occurrence invite (trash_kind='event', no master VEVENT, only RECURRENCE-ID VEVENT).
		// 1) Older SEQUENCE=0 whole-series REQUEST/CANCEL must NOT overwrite a newer SEQUENCE=5 standalone occurrence!
		// 2) Newer SEQUENCE=6 matching RECURRENCE-ID CANCEL cancels the row cleanly (OrganizerCancelled=true, not restored live)!
		standaloneInv := mustParse(buildMethodICS("REQUEST", "reg-standalone@example.test", "5", "20270405T000000Z", "20270420T100000Z", "20270420T110000Z", "Standalone Occ v5", "Room 5", "RECURRENCE-ID:20270420T100000Z"))
		msgStandalone := calendar.EmailInvitationMessage{
			AccountID: acctA, AccountEmail: "alice@example.test", AccountCanSend: true,
			From: "ada@example.org", MessageIDHeader: "<sa5@example.org>",
		}
		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgStandalone, standaloneInv, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		}); err != nil {
			t.Fatalf("decline standalone occurrence: %v", err)
		}
		saTrashRows, _ := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: "reg-standalone@example.test", Cutoff: "2000-01-01T00:00:00Z",
		})
		if len(saTrashRows) != 1 {
			t.Fatalf("expected 1 standalone Trash row, got %d", len(saTrashRows))
		}
		// Older seq-0 series CANCEL + REQUEST must be ignored!
		h.mailLookup.set(
			calendar.MailInvitationCandidate{
				MessageID: "msg_old_ser_req", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "ada@example.org", MessageIDHeader: "<oldser@example.org>", SenderVerified: true,
				Invitation: mustParse(buildMethodICS("REQUEST", "reg-standalone@example.test", "0", "20270401T000000Z", "20270413T100000Z", "20270413T110000Z", "Old Series v0", "", "RRULE:FREQ=WEEKLY;COUNT=3")),
			},
			calendar.MailInvitationCandidate{
				MessageID: "msg_sa_can", AccountID: acctA, AccountEmail: "alice@example.test",
				From: "ada@example.org", MessageIDHeader: "<sacan6@example.org>", SenderVerified: true,
				Invitation: mustParse(buildMethodICS("CANCEL", "reg-standalone@example.test", "6", "20270407T000000Z", "20270420T100000Z", "20270420T110000Z", "Standalone Occ", "", "RECURRENCE-ID:20270420T100000Z")),
			},
		)
		resSA, err := h.svc.RestoreTrashEvent(ctx, h.principal, saTrashRows[0].ID)
		if err != nil || !resSA.OrganizerCancelled || resSA.RecurrenceID != "2027-04-20T10:00:00Z" {
			t.Fatalf("standalone canceled occ restore = (%+v, %v)", resSA, err)
		}
		if _, gerr := h.svc.GetEvent(ctx, wsID, saTrashRows[0].ID, ""); gerr == nil {
			t.Fatalf("canceled standalone occurrence was wrongly restored live")
		}

		// Verify older seq-0 series REQUEST alone does NOT overwrite seq-5 standalone occurrence!
		standaloneInv2 := mustParse(buildMethodICS("REQUEST", "reg-standalone-ver@example.test", "5", "20270405T000000Z", "20270421T100000Z", "20270421T110000Z", "Standalone Keep v5", "Room Keep", "RECURRENCE-ID:20270421T100000Z"))
		if _, _, _, err := h.svc.RespondToEmailInvitationWithOptions(ctx, h.principal, msgStandalone, standaloneInv2, calendar.ParticipationDeclined, cal.ID, calendar.RespondEmailInvitationOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		}); err != nil {
			t.Fatalf("decline standalone2: %v", err)
		}
		sa2Rows, _ := h.store.Queries().ListCalendarEventTrashByUID(ctx, sqlcgen.ListCalendarEventTrashByUIDParams{
			WorkspaceID: wsID, Uid: "reg-standalone-ver@example.test", Cutoff: "2000-01-01T00:00:00Z",
		})
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_old_ser_req2", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<oldser2@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("REQUEST", "reg-standalone-ver@example.test", "0", "20270401T000000Z", "20270414T100000Z", "20270414T110000Z", "Old Series v0", "", "RRULE:FREQ=WEEKLY;COUNT=3")),
		})
		resSA2, err := h.svc.RestoreTrashEvent(ctx, h.principal, sa2Rows[0].ID)
		if err != nil || resSA2.OrganizerCancelled || resSA2.ReconciledUpdate || resSA2.Row.Summary != "Standalone Keep v5" || strings.Contains(resSA2.Row.Ical, "RRULE:") || !strings.Contains(resSA2.Row.Ical, "SEQUENCE:5") {
			t.Fatalf("older series overwrote newer standalone occurrence: (%+v, %v)", resSA2, err)
		}

		// Major #5: Incomplete Mail lookup surfaces ReconciliationIncomplete=true.
		incEvt := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<inc@example.org>",
			buildMethodICS("", "reg-incomplete@example.test", "0", "20270401T000000Z", "20270422T100000Z", "20270422T110000Z", "Incomplete Check", ""))
		decInc, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), incEvt.ID, calendar.CollectionETag(incEvt.ID, incEvt.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		})
		if err != nil {
			t.Fatalf("decline incEvt: %v", err)
		}
		h.mailLookup.setIncomplete(true)
		resInc, err := h.svc.RestoreTrashEvent(ctx, h.principal, decInc.TrashID)
		if err != nil || !resInc.ReconciliationIncomplete {
			t.Fatalf("incomplete lookup flag missing: (%+v, %v)", resInc, err)
		}

		// Minor #6: Deleting an ACCEPTED occurrence WITHOUT declining, then restoring with a newer REQUEST
		// preserves PARTSTAT=ACCEPTED (never forces DECLINED or resets to NEEDS-ACTION)!
		acceptedSeries := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<acc-del@example.org>",
			strings.ReplaceAll(buildMethodICS("", "reg-accepted-del@example.test", "0", "20270401T000000Z", "20270412T100000Z", "20270412T110000Z", "Accepted Weekly", "Room 1", "RRULE:FREQ=WEEKLY;COUNT=3"),
				"PARTSTAT=NEEDS-ACTION", "PARTSTAT=ACCEPTED"))
		delAcc, err := h.svc.DeleteEventWithResult(ctx, h.principal, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), acceptedSeries.ID, calendar.CollectionETag(acceptedSeries.ID, acceptedSeries.Version), calendar.EventScope{
			Scope: "occurrence", RecurrenceID: occApr19,
		}, calendar.EventFollowActionKeep)
		if err != nil {
			t.Fatalf("plain delete accepted occurrence: %v", err)
		}
		h.mailLookup.set(calendar.MailInvitationCandidate{
			MessageID: "msg_acc_upd", AccountID: acctA, AccountEmail: "alice@example.test",
			From: "ada@example.org", MessageIDHeader: "<accupd@example.org>", SenderVerified: true,
			Invitation: mustParse(buildMethodICS("REQUEST", "reg-accepted-del@example.test", "1", "20270405T000000Z", "20270419T140000Z", "20270419T150000Z", "Accepted Weekly Updated", "Room New", "RECURRENCE-ID:20270419T100000Z")),
		})
		resAcc, err := h.svc.RestoreTrashEvent(ctx, h.principal, delAcc.TrashID)
		if err != nil {
			t.Fatalf("restore deleted accepted occurrence: %v", err)
		}
		if resAcc.WasDeclined || !resAcc.ReconciledUpdate || resAcc.Participation != calendar.ParticipationAccepted || !strings.Contains(resAcc.Row.Ical, "LOCATION:Room New") {
			t.Fatalf("deleted accepted occurrence restore = {declined:%v reconciled:%v part:%q}\n%s",
				resAcc.WasDeclined, resAcc.ReconciledUpdate, resAcc.Participation, resAcc.Row.Ical)
		}

		// Minor #12: All-day is_past uses Workspace calendar_timezone (America/Los_Angeles = UTC-7 in April).
		// At 2027-04-11T02:00:00Z it is 2027-04-10 19:00 PDT, so an all-day event on 2027-04-10 is NOT past!
		if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
				WorkspaceID: wsID,
				Document:    `{"calendar_timezone":"America/Los_Angeles"}`,
				Revision:    1,
				UpdatedAt:   "2027-04-10T09:00:00Z",
			})
		}); err != nil {
			t.Fatalf("SavePreferences: %v", err)
		}
		h.clk.Set(time.Date(2027, 4, 11, 2, 0, 0, 0, time.UTC))
		h.mailLookup.set()
		laAllDay := seedLocalReceivedInvite(t, h, cal.ID, acctA, "alice@example.test", "<la@example.org>",
			strings.Join([]string{
				"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
				"BEGIN:VEVENT", "UID:reg-la-tz@example.test", "DTSTAMP:20270401T000000Z", "SEQUENCE:0",
				"DTSTART;VALUE=DATE:20270410", "DTEND;VALUE=DATE:20270411", "SUMMARY:LA Today",
				"ORGANIZER:mailto:ada@example.org", "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:alice@example.test",
				"END:VEVENT", "END:VCALENDAR", "",
			}, "\r\n"))
		decLA, _, err := h.svc.RespondToEventWithOptions(ctx, h.principal, calendar.OriginInvitation(), laAllDay.ID, calendar.CollectionETag(laAllDay.ID, laAllDay.Version), calendar.ParticipationDeclined, calendar.EventScope{}, calendar.RespondEventOptions{
			Decline: calendar.DeclineOptions{Supplied: true, Notify: boolPtr(false)},
		})
		if err != nil {
			t.Fatalf("decline LA all-day: %v", err)
		}
		resLA, err := h.svc.RestoreTrashEvent(ctx, h.principal, decLA.TrashID)
		if err != nil || resLA.IsPast {
			t.Fatalf("all-day event at 19:00 local PDT wrongly marked is_past=true: (%+v, %v)", resLA, err)
		}
	})
}
