package app_test

import (
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailSearchPath = "/api/v1/mail/search"

func searchMailHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, q string) mail.MailSearchResults {
	t.Helper()
	return searchMailParamsHTTP(t, f, cookie, url.Values{"q": {q}})
}

func searchMailParamsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, params url.Values) mail.MailSearchResults {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailSearchPath+"?"+params.Encode(), nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var out mail.MailSearchResults
	if err := json.Unmarshal(body, &out); err != nil {
		t.Fatalf("decode mail search: %v", err)
	}
	return out
}

func searchSubjects(t *testing.T, f isolationFixture, cookie *http.Cookie, q string) []string {
	t.Helper()
	out := []string{}
	for _, hit := range searchMailHTTP(t, f, cookie, q).Items {
		out = append(out, hit.Subject)
	}
	slices.Sort(out)
	return out
}

func assertSearchSubjects(t *testing.T, f isolationFixture, cookie *http.Cookie, q string, want ...string) {
	t.Helper()
	if want == nil {
		want = []string{}
	}
	slices.Sort(want)
	if got := searchSubjects(t, f, cookie, q); !slices.Equal(got, want) {
		t.Fatalf("search %q = %q, want %q", q, got, want)
	}
}

func highlighted(h fts.HighlightedText) []string {
	runes := []rune(h.Text)
	out := []string{}
	for _, s := range h.Spans {
		out = append(out, string(runes[s.Start:s.End]))
	}
	return out
}

// Synced mail is found by subject, sender, recipients, attachment name and
// body. Mail outside the local copy window is found by its headers, and by
// its body once it has been opened.
func TestMailSearchFindsSyncedMailHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Recent trail notes", localCopyRecent), localCopyRecent)
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Old ledger", localCopyOld), localCopyOld)
	deliverSubject(t, fakeAcct, "Archive", "Quarterly harvest")
	deliverRaw(t, fakeAcct, "INBOX", []byte(strings.Join([]string{
		"From: News <news@example.test>",
		"To: alice@example.test",
		"Subject: Weekly digest",
		"Date: " + localCopyRecent.Format(time.RFC1123Z),
		"MIME-Version: 1.0",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<html><body><p>The <b>marmot</b> census opens this week.</p></body></html>",
		"",
	}, "\r\n")), localCopyRecent)

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	res := searchMailHTTP(t, f, f.aliceCookie, "notes")
	if len(res.Items) != 1 || res.TotalCount != 1 {
		t.Fatalf("search notes = %+v, want one hit", res)
	}
	hit := res.Items[0]
	if hit.Subject != "Recent trail notes" || hit.FolderName == "" || hit.FolderRole != "inbox" {
		t.Fatalf("hit = %+v, want the inbox message", hit)
	}
	if got := highlighted(hit.SubjectHighlight); !slices.Equal(got, []string{"notes"}) {
		t.Fatalf("subject highlight = %+v (%q), want notes", hit.SubjectHighlight, got)
	}

	assertSearchSubjects(t, f, f.aliceCookie, "harvest", "Quarterly harvest")
	// Mail with only an HTML part is found by the text of its preview.
	assertSearchSubjects(t, f, f.aliceCookie, "marmot", "Weekly digest")
	assertSearchSubjects(t, f, f.aliceCookie, "samira", "Recent trail notes", "Old ledger", "Quarterly harvest")
	assertSearchSubjects(t, f, f.aliceCookie, "studio.example", "Recent trail notes", "Old ledger", "Quarterly harvest")
	assertSearchSubjects(t, f, f.aliceCookie, `"map.png"`, "Recent trail notes", "Old ledger")
	// Prefix matching while typing.
	assertSearchSubjects(t, f, f.aliceCookie, "harv", "Quarterly harvest")
	// Body text of prefetched mail.
	assertSearchSubjects(t, f, f.aliceCookie, `"body of recent"`, "Recent trail notes")
	// Old mail has only its headers until it is opened.
	assertSearchSubjects(t, f, f.aliceCookie, `"body of old"`)
	assertSearchSubjects(t, f, f.aliceCookie, "ledger", "Old ledger")

	old := searchMailHTTP(t, f, f.aliceCookie, "ledger").Items[0]
	getMailMessageDetailHTTP(t, f, old.ID)
	res = searchMailHTTP(t, f, f.aliceCookie, `"body of old"`)
	if len(res.Items) != 1 || res.Items[0].ID != old.ID {
		t.Fatalf(`search "body of old" after open = %+v, want the opened message`, res)
	}
	if res.Items[0].Excerpt == nil || len(res.Items[0].Excerpt.Spans) == 0 {
		t.Fatalf("excerpt = %+v, want the matching body text highlighted", res.Items[0].Excerpt)
	}

	// Unified search lists Email first-class, and mail: selects only Email.
	for _, tc := range []struct {
		q      string
		others bool
	}{{"notes", true}, {" MAIL:notes", false}} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, unifiedSearchPath+"?"+url.Values{"q": {tc.q}}.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		var unified struct {
			Mail     []mail.MailSearchHit `json:"mail"`
			Drive    []json.RawMessage    `json:"drive"`
			Notes    []json.RawMessage    `json:"notes"`
			Contacts []json.RawMessage    `json:"contacts"`
			Calendar []json.RawMessage    `json:"calendar"`
		}
		if err := json.Unmarshal(body, &unified); err != nil {
			t.Fatalf("decode unified search: %v", err)
		}
		if len(unified.Mail) != 1 || unified.Mail[0].Subject != "Recent trail notes" || len(unified.Mail[0].SubjectHighlight.Spans) != 1 {
			t.Fatalf("unified %q mail = %+v, want the highlighted message", tc.q, unified.Mail)
		}
		if !tc.others && (unified.Drive == nil || len(unified.Drive)+len(unified.Notes)+len(unified.Contacts)+len(unified.Calendar) != 0) {
			t.Fatalf("mail: prefix searched other pillars: %s", body)
		}
	}

	// An empty query and one with only punctuation find nothing.
	assertSearchSubjects(t, f, f.aliceCookie, "")
	assertSearchSubjects(t, f, f.aliceCookie, "!!!")
}

func hitSubjects(res mail.MailSearchResults) []string {
	out := []string{}
	for _, hit := range res.Items {
		out = append(out, hit.Subject)
	}
	return out
}

func deliverSeed(t *testing.T, acct *fakemail.Account, mailbox string, msg fakemail.SeedMessage) imap.UID {
	t.Helper()
	if msg.To == nil {
		msg.To = []string{"alice@example.test"}
	}
	if msg.Body == "" {
		msg.Body = "Body of " + msg.Subject
	}
	uid, err := acct.DeliverMessage(mailbox, msg)
	if err != nil {
		t.Fatalf("deliver %q to %s: %v", msg.Subject, mailbox, err)
	}
	return uid
}

// Each operator narrows the search. Trash and Spam stay out of results
// unless the query asks for them, and a word in the subject outranks the
// same word in the body.
func TestMailSearchOperatorsHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	nov30 := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"Ranger Ode <ode@parks.example>"},
		Subject: "Canyon permit", Date: nov30,
	})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Lee <lee@ledger.example>", Subject: "Canyon budget", Date: time.Date(2026, 10, 5, 9, 0, 0, 0, time.UTC),
		Flags: []imap.Flag{imap.FlagSeen, imap.FlagFlagged},
	})
	deliverRaw(t, fakeAcct, "Archive", localCopyRawWithAttachment(t, "Canyon photos", localCopyRecent), localCopyRecent)
	deliverSeed(t, fakeAcct, "Trash", fakemail.SeedMessage{From: "Samira <samira@studio.example>", Subject: "Canyon trash note", Date: nov30})
	deliverSeed(t, fakeAcct, "Junk", fakemail.SeedMessage{From: "Promo <promo@spam.example>", Subject: "Canyon spam offer", Date: nov30})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Digest <digest@news.example>", Subject: "Weekly digest", Body: "Permit update: your permit was approved, permit number 7, permit desk.",
		Date: nov30.Add(time.Hour),
	})

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	for _, tc := range []struct {
		q    string
		want []string
	}{
		{"canyon", []string{"Canyon permit", "Canyon budget", "Canyon photos"}},
		{"canyon in:trash", []string{"Canyon trash note"}},
		{"canyon in:spam", []string{"Canyon spam offer"}},
		{"canyon in:junk", []string{"Canyon spam offer"}},
		{"canyon in:trash in:spam", []string{"Canyon trash note", "Canyon spam offer"}},
		{"canyon in:anywhere", []string{"Canyon permit", "Canyon budget", "Canyon photos", "Canyon trash note", "Canyon spam offer"}},
		{"canyon folder:trash", []string{"Canyon trash note"}},
		{"canyon folder:Archive", []string{"Canyon photos"}},
		{"canyon -in:inbox", []string{"Canyon photos"}},
		{"canyon -folder:inbox", []string{"Canyon photos"}},
		{"in:archive", []string{"Canyon photos"}},
		{"from:lee", []string{"Canyon budget"}},
		{`from:"lee@ledger.example"`, []string{"Canyon budget"}},
		{"from:samira canyon", []string{"Canyon permit", "Canyon photos"}},
		{"canyon -from:samira", []string{"Canyon budget"}},
		{"to:ode", []string{"Canyon permit"}},
		{"to:ranger canyon", []string{"Canyon permit"}},
		{"to:samira", []string{}},
		{"has:attachment", []string{"Canyon photos"}},
		{"has:attachments", []string{"Canyon photos"}},
		{"canyon -has:attachment", []string{"Canyon permit", "Canyon budget"}},
		{"canyon -has:attachments", []string{"Canyon permit", "Canyon budget"}},
		{"canyon is:unread", []string{"Canyon permit", "Canyon photos"}},
		{"canyon is:read", []string{"Canyon budget"}},
		{"is:flagged", []string{"Canyon budget"}},
		{"canyon -is:flagged", []string{"Canyon permit", "Canyon photos"}},
		{"canyon after:2026-11-01", []string{"Canyon permit", "Canyon photos"}},
		{"canyon before:2026/11/01", []string{"Canyon budget"}},
		{"canyon after:2026-11-30", []string{"Canyon permit"}},
		{"canyon account:alice@example.test", []string{"Canyon permit", "Canyon budget", "Canyon photos"}},
		{`canyon account:"Local copy"`, []string{"Canyon permit", "Canyon budget", "Canyon photos"}},
		{"canyon account:" + acct.ID, []string{"Canyon permit", "Canyon budget", "Canyon photos"}},
		{"canyon account:nobody@example.test", []string{}},
		{"canyon -account:alice@example.test", []string{}},
		{"canyon in:alice@example.test", []string{"Canyon permit", "Canyon budget", "Canyon photos"}},
		{`canyon in:"local copy"`, []string{"Canyon permit", "Canyon budget", "Canyon photos"}},
		{"canyon in:" + acct.ID, []string{"Canyon permit", "Canyon budget", "Canyon photos"}},
		{"canyon in:nobody@example.test", []string{}},
		{"canyon -in:alice@example.test", []string{}},
		{`canyon -in:"Local copy"`, []string{}},
		// An operator it does not know is searched as words.
		{"is:canyon", []string{}},
		{"after:someday canyon", []string{}},
	} {
		assertSearchSubjects(t, f, f.aliceCookie, tc.q, tc.want...)
	}

	// before: and after: read dates in the searcher's timezone: 10:00 UTC
	// on 30 November is already 1 December in Kiritimati.
	res := searchMailParamsHTTP(t, f, f.aliceCookie, url.Values{"q": {"canyon after:2026-12-01"}, "timezone": {"Pacific/Kiritimati"}})
	if got := hitSubjects(res); !slices.Equal(got, []string{"Canyon permit"}) {
		t.Fatalf("after:2026-12-01 in Kiritimati = %q, want the permit", got)
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailSearchPath+"?q=canyon&timezone=Mars%2FOlympus", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")

	// The subject outranks the body, even for slightly older mail.
	res = searchMailHTTP(t, f, f.aliceCookie, "permit")
	if got := hitSubjects(res); !slices.Equal(got, []string{"Canyon permit", "Weekly digest"}) {
		t.Fatalf("permit ranks %q, want the subject match first", got)
	}
	if ex := res.Items[1].Excerpt; ex == nil || len(highlighted(*ex)) == 0 || !strings.EqualFold(highlighted(*ex)[0], "permit") {
		t.Fatalf("digest excerpt = %+v, want its body with permit highlighted", ex)
	}
	// Operators alone list the newest match first.
	res = searchMailHTTP(t, f, f.aliceCookie, "in:inbox")
	if got := hitSubjects(res); !slices.Equal(got, []string{"Weekly digest", "Canyon permit", "Canyon budget"}) {
		t.Fatalf("in:inbox = %q, want newest first", got)
	}

	// Pages walk every match once, and a cursor only works for its own search.
	var paged []string
	params := url.Values{"q": {"canyon in:anywhere"}, "limit": {"2"}}
	var cursor string
	for page := 0; ; page++ {
		if page > 5 {
			t.Fatal("search pages do not end")
		}
		res := searchMailParamsHTTP(t, f, f.aliceCookie, params)
		if res.TotalCount != 5 {
			t.Fatalf("total_count = %d, want 5", res.TotalCount)
		}
		paged = append(paged, hitSubjects(res)...)
		if !res.HasMore {
			break
		}
		cursor = *res.NextCursor
		params.Set("cursor", cursor)
	}
	slices.Sort(paged)
	if want := []string{"Canyon budget", "Canyon permit", "Canyon photos", "Canyon spam offer", "Canyon trash note"}; !slices.Equal(paged, want) {
		t.Fatalf("paged = %q, want each match once", paged)
	}
	for _, bad := range []url.Values{
		{"q": {"canyon"}, "cursor": {cursor}},
		{"q": {"canyon in:anywhere"}, "cursor": {"not-a-cursor"}},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, mailSearchPath+"?"+bad.Encode(), nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusBadRequest, "invalid_cursor")
	}
}

// with: finds mail with a person: the address is the sender, a To
// recipient or only copied in Cc. A message that merely mentions the address,
// a longer address that contains it, and a Bcc do not count. Repeated with:
// operators find mail with any of the addresses, newest first, so a Contact
// card asks once for all its addresses.
func TestMailSearchWithOperatorHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	day := func(d int) time.Time { return time.Date(2026, 11, d, 9, 0, 0, 0, time.UTC) }
	for _, seed := range []struct {
		mailbox string
		msg     fakemail.SeedMessage
	}{
		{"INBOX", fakemail.SeedMessage{From: "Quinn Harper <quinn@harper.example>", Subject: "Trail map", Date: day(20)}},
		{"INBOX", fakemail.SeedMessage{From: "Alice <alice@example.test>", To: []string{"Quinn Harper <Quinn@Harper.example>"}, Subject: "Re: Trail map", Date: day(21)}},
		{"INBOX", fakemail.SeedMessage{From: "Dana Reed <dana@corp.example>", Subject: "Budget review", Date: day(22),
			Headers: map[string]string{"Cc": "Quinn Harper <quinn@harper.example>"}}},
		{"INBOX", fakemail.SeedMessage{From: "Dana Reed <dana@corp.example>", Subject: "Forwarding quinn@harper.example", Body: "Write to quinn@harper.example.", Date: day(23)}},
		{"INBOX", fakemail.SeedMessage{From: "Quinn Junior <quinn@harper.example.org>", Subject: "Junior news", Date: day(24)}},
		{"INBOX", fakemail.SeedMessage{From: "Dana Reed <dana@corp.example>", Subject: "Quiet copy", Date: day(25),
			Headers: map[string]string{"Bcc": "quinn@harper.example"}}},
		{"INBOX", fakemail.SeedMessage{From: "Pat Lee <pat@parks.example>", Subject: "Permit", Date: day(26)}},
		{"Trash", fakemail.SeedMessage{From: "Quinn Harper <quinn@harper.example>", Subject: "Old trail note", Date: day(27)}},
	} {
		deliverSeed(t, fakeAcct, seed.mailbox, seed.msg)
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	for _, tc := range []struct {
		q    string
		want []string
	}{
		// Newest first, with the Cc-only message among them.
		{"with:quinn@harper.example", []string{"Budget review", "Re: Trail map", "Trail map"}},
		{`with:"QUINN@harper.EXAMPLE"`, []string{"Budget review", "Re: Trail map", "Trail map"}},
		{"with:quinn@harper.example with:pat@parks.example", []string{"Permit", "Budget review", "Re: Trail map", "Trail map"}},
		{"with:quinn@harper.example budget", []string{"Budget review"}},
		{"with:quinn@harper.example -with:dana@corp.example", []string{"Re: Trail map", "Trail map"}},
		{"with:quinn@harper.example in:trash", []string{"Old trail note"}},
		{"with:nobody@quiet.example", []string{}},
	} {
		res := searchMailHTTP(t, f, f.aliceCookie, tc.q)
		if got := hitSubjects(res); !slices.Equal(got, tc.want) {
			t.Fatalf("search %q = %q, want %q", tc.q, got, tc.want)
		}
		if res.TotalCount != len(tc.want) {
			t.Fatalf("search %q total_count = %d, want %d", tc.q, res.TotalCount, len(tc.want))
		}
	}
}

// mailSearchRows counts a Workspace's search documents, so a test can tell
// that nothing outlives the message it describes.
func mailSearchRows(t *testing.T, f isolationFixture, workspaceID string) (docs, messages int) {
	t.Helper()
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT (SELECT count(*) FROM mail_fts WHERE mail_fts MATCH 'ws_token : ' || ?),
		        (SELECT count(*) FROM mail_messages WHERE workspace_id = ?)`,
		fts.WorkspaceToken(workspaceID), workspaceID,
	).Scan(&docs, &messages); err != nil {
		t.Fatalf("count mail search rows: %v", err)
	}
	return docs, messages
}

// resyncMailMessage writes a stored message again through the upsert sync
// uses, with a new subject, as when the server reports new headers for a UID
// Outpost already holds.
func resyncMailMessage(t *testing.T, f isolationFixture, wsID, subject, newSubject string) {
	t.Helper()
	var id string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT id FROM mail_messages WHERE workspace_id = ? AND subject = ?`, wsID, subject).Scan(&id); err != nil {
		t.Fatalf("find %q: %v", subject, err)
	}
	m, err := sqlcgen.New(f.ti.DB.Reader()).GetMailMessage(t.Context(), sqlcgen.GetMailMessageParams{WorkspaceID: wsID, ID: id})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sqlcgen.New(f.ti.DB.Writer()).UpsertMailMessage(t.Context(), sqlcgen.UpsertMailMessageParams{
		ID: id + "-resync", WorkspaceID: m.WorkspaceID, MailAccountID: m.MailAccountID, FolderID: m.FolderID,
		Uidvalidity: m.Uidvalidity, Uid: m.Uid, ThreadID: m.ThreadID, MessageIDHeader: m.MessageIDHeader,
		InReplyTo: m.InReplyTo, ReferencesJson: m.ReferencesJson, Subject: newSubject,
		FromName: m.FromName, FromAddress: m.FromAddress, FromJson: m.FromJson, ToJson: m.ToJson,
		CcJson: m.CcJson, BccJson: m.BccJson, ReplyToJson: m.ReplyToJson, SentAt: m.SentAt,
		ReceivedAt: m.ReceivedAt, SizeBytes: m.SizeBytes, FlagsJson: m.FlagsJson, IsRead: m.IsRead,
		IsFlagged: m.IsFlagged, IsAnswered: m.IsAnswered, IsDraft: m.IsDraft, HasAttachments: m.HasAttachments,
		BodyStructureJson: m.BodyStructureJson, AttachmentsJson: m.AttachmentsJson, Snippet: m.Snippet,
		TextBody: m.TextBody, HasHtml: m.HasHtml, RawBlobSha256: m.RawBlobSha256, BodyFetched: m.BodyFetched,
		CreatedAt: m.CreatedAt, UpdatedAt: m.UpdatedAt,
	}); err != nil {
		t.Fatalf("re-sync %q: %v", subject, err)
	}
}

// Search follows the mailbox: a flag change, a move and an expunge on the
// server show up after the next sync with no stale results, and removing the
// Mail Account removes its search rows.
func TestMailSearchFollowsChangesHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	uid := deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Glacier route", Date: localCopyRecent,
	})
	deliverSeed(t, fakeAcct, "INBOX", fakemail.SeedMessage{From: "Samira <samira@studio.example>", Subject: "Desert route", Date: localCopyRecent})

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	sync := func() {
		t.Helper()
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	}
	assertNoStaleRows := func() {
		t.Helper()
		if docs, messages := mailSearchRows(t, f, wsID); docs != messages {
			t.Fatalf("search documents = %d for %d messages", docs, messages)
		}
	}

	assertSearchSubjects(t, f, f.aliceCookie, "glacier is:unread", "Glacier route")
	assertNoStaleRows()

	if err := fakeAcct.SetFlags("INBOX", []imap.UID{uid}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatal(err)
	}
	sync()
	assertSearchSubjects(t, f, f.aliceCookie, "glacier is:unread")
	assertSearchSubjects(t, f, f.aliceCookie, "glacier is:read", "Glacier route")

	// Sync writing new headers over a stored message reindexes it.
	resyncMailMessage(t, f, wsID, "Desert route", "Desert crossing")
	assertSearchSubjects(t, f, f.aliceCookie, "crossing", "Desert crossing")
	resyncMailMessage(t, f, wsID, "Desert crossing", "Desert route")
	assertNoStaleRows()

	archived, err := fakeAcct.Move("INBOX", "Archive", uid)
	if err != nil {
		t.Fatal(err)
	}
	sync()
	res := searchMailHTTP(t, f, f.aliceCookie, "glacier")
	if len(res.Items) != 1 || res.TotalCount != 1 || res.Items[0].FolderRole != "archive" {
		t.Fatalf("glacier after a move = %+v, want one hit in Archive", res)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "glacier in:inbox")
	assertNoStaleRows()

	trashed, err := fakeAcct.Move("Archive", "Trash", archived)
	if err != nil {
		t.Fatal(err)
	}
	sync()
	assertSearchSubjects(t, f, f.aliceCookie, "glacier")
	assertSearchSubjects(t, f, f.aliceCookie, "glacier in:trash", "Glacier route")

	if err := fakeAcct.SetFlags("Trash", []imap.UID{trashed}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
		t.Fatal(err)
	}
	if err := fakeAcct.Expunge("Trash", trashed); err != nil {
		t.Fatal(err)
	}
	sync()
	assertSearchSubjects(t, f, f.aliceCookie, "glacier in:anywhere")
	assertSearchSubjects(t, f, f.aliceCookie, "route", "Desert route")
	assertNoStaleRows()

	// No endpoint removes a Mail Account yet; the row delete is what one will
	// do, and its messages and search rows cascade with it.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM mail_accounts WHERE id = ?`, acct.ID); err != nil {
		t.Fatalf("delete mail account: %v", err)
	}
	if docs, _ := mailSearchRows(t, f, wsID); docs != 0 {
		t.Fatalf("search documents after removing the account = %d, want 0", docs)
	}
	var entries int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM mail_fts_entries`).Scan(&entries); err != nil || entries != 0 {
		t.Fatalf("mail_fts_entries = %d (%v), want 0", entries, err)
	}
	assertSearchSubjects(t, f, f.aliceCookie, "route")
}

// Search results stay in their Workspace. Bob never sees Alice's mail, the
// Admin sees neither, and naming another Workspace's account or folder finds
// nothing.
func TestMailSearchWorkspaceIsolationHTTP(t *testing.T) {
	t.Parallel()
	fake, aliceMail := seedFolderAccount(t, fakemail.Options{})
	bobMail, err := fake.AddAccount("bob@example.test", "bob-folders-pw")
	if err != nil {
		t.Fatal(err)
	}
	deliverSeed(t, aliceMail, "INBOX", fakemail.SeedMessage{From: "Samira <samira@studio.example>", Subject: "Summit plan for Alice", Date: localCopyRecent})
	deliverSeed(t, bobMail, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", To: []string{"bob@example.test"}, Subject: "Summit plan for Bob", Date: localCopyRecent,
	})

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	aliceStream := openMailSSE(t, f, f.aliceCookie)
	aliceAcct := createLocalCopyAccount(t, f)
	triggerMailSyncAndWaitSSE(t, f, aliceStream, f.aliceCookie, aliceAcct.ID, "succeeded")
	bobStream := openMailSSE(t, f, f.bobCookie)
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name": "Bob mail", "email": "bob@example.test", "imap_host": "imap.example.test", "imap_port": 993,
		"imap_security": "tls", "imap_username": "bob@example.test", "imap_password": "bob-folders-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, bobStream, f.bobCookie, bobAcct.ID, "succeeded")

	aliceInbox := listMailFoldersHTTP(t, f, f.aliceCookie, aliceAcct.ID)["INBOX"]
	for _, q := range []string{"summit", "samira", "summit in:anywhere", "is:unread", "has:attachment -has:attachment summit"} {
		for _, hit := range searchMailHTTP(t, f, f.bobCookie, q).Items {
			if hit.AccountID != bobAcct.ID {
				t.Fatalf("bob's search %q returned %+v from another Workspace", q, hit)
			}
		}
	}
	assertSearchSubjects(t, f, f.aliceCookie, "summit", "Summit plan for Alice")
	assertSearchSubjects(t, f, f.bobCookie, "summit", "Summit plan for Bob")
	assertSearchSubjects(t, f, f.bobCookie, "account:"+aliceAcct.ID)
	assertSearchSubjects(t, f, f.bobCookie, "account:alice@example.test")
	assertSearchSubjects(t, f, f.bobCookie, "in:"+aliceAcct.ID)
	assertSearchSubjects(t, f, f.bobCookie, "in:alice@example.test")
	assertSearchSubjects(t, f, f.bobCookie, `in:"Local copy"`)
	assertSearchSubjects(t, f, f.bobCookie, "folder:"+aliceInbox.ID)
	assertSearchSubjects(t, f, f.bobCookie, "summit folder:"+aliceInbox.ID)
	// Text never reaches the Workspace token column or FTS5 syntax.
	aliceWS, _ := lookupWorkspaceForMailAccount(t, f, aliceAcct.ID)
	for _, q := range []string{
		fts.WorkspaceToken(aliceWS),
		"ws_token:" + fts.WorkspaceToken(aliceWS),
		`summit" OR ws_token : "` + fts.WorkspaceToken(aliceWS),
		`from:samira" OR "*`,
		"NEAR(summit alice) {subject}:alice",
	} {
		for _, hit := range searchMailHTTP(t, f, f.bobCookie, q).Items {
			if hit.AccountID != bobAcct.ID {
				t.Fatalf("bob's search %q returned Alice's %q", q, hit.Subject)
			}
		}
	}
	assertSearchSubjects(t, f, f.adminCookie, "summit")
	assertSearchSubjects(t, f, f.adminCookie, "in:anywhere")
	if res := searchMailHTTP(t, f, f.bobCookie, "summit"); res.TotalCount != 1 {
		t.Fatalf("bob's total_count = %d, want only his own message counted", res.TotalCount)
	}

	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailSearchPath+"?q=summit", nil, nil, nil)
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
}

// Mail synced before the search index existed is searchable after the
// upgrade, body text included.
func TestMailSearchBackfillsExistingMailHTTP(t *testing.T) {
	t.Parallel()
	fake, fakeAcct := seedFolderAccount(t, fakemail.Options{})
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Recent trail notes", localCopyRecent), localCopyRecent)
	deliverSeed(t, fakeAcct, "Trash", fakemail.SeedMessage{From: "Samira <samira@studio.example>", Subject: "Discarded trail", Date: localCopyRecent})
	network := testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test"))

	dataDir := t.TempDir()
	older := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithMigrationsFS(testutil.MigrationsBefore(t, "mail_search")), network)
	_, cookie := setupAdminHTTP(t, older, "mail-upgrade@example.test", "mail-upgrade", isolationPassword)
	before := isolationFixture{ti: older, aliceCookie: cookie}
	// Today's sync reads mail_messages.modseq, which the mail_message_modseq
	// migration after mail_search adds. The older schema has the column for
	// this sync only, and loses it before the upgrade adds it for real.
	//
	// Today's account code reads mail_accounts.plain_text_default and
	// smtp_max_message_bytes, which the mail_draft_attachments migration after
	// mail_search adds. The older schema has the columns for this sync only,
	// and loses them before the upgrade adds them for real.
	//
	// Today's sync reads mail_accounts.oauth_application_id and
	// credential_generation, which the mail_oauth migration after mail_search
	// adds. The older schema has the columns for this sync only, and loses
	// them before the upgrade adds them for real.
	alterOlder := func(stmt string) {
		t.Helper()
		if _, err := older.DB.Writer().ExecContext(t.Context(), stmt); err != nil {
			t.Fatal(err)
		}
	}
	alterOlder(`ALTER TABLE mail_messages ADD COLUMN modseq INTEGER NOT NULL DEFAULT 0`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN plain_text_default BOOLEAN NOT NULL DEFAULT FALSE`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN smtp_max_message_bytes INTEGER NOT NULL DEFAULT 0`)
	// The same goes for the POP3 retention columns from mail_pop3.
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN pop3_retention TEXT NOT NULL DEFAULT 'keep'`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN pop3_retention_days INTEGER NOT NULL DEFAULT 14`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN pop3_delete_on_empty_trash BOOLEAN NOT NULL DEFAULT FALSE`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN oauth_application_id TEXT`)
	alterOlder(`ALTER TABLE mail_accounts ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 0`)
	undoSnooze := snoozeSchemaForOlderSync(alterOlder)
	stream := openMailSSE(t, before, cookie)
	acct := createLocalCopyAccount(t, before)
	triggerMailSyncAndWaitSSE(t, before, stream, cookie, acct.ID, "succeeded")
	undoSnooze()
	alterOlder(`ALTER TABLE mail_messages DROP COLUMN modseq`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN plain_text_default`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN smtp_max_message_bytes`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN pop3_retention`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN pop3_retention_days`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN pop3_delete_on_empty_trash`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN oauth_application_id`)
	alterOlder(`ALTER TABLE mail_accounts DROP COLUMN credential_generation`)
	if err := older.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	f := isolationFixture{ti: testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), network), aliceCookie: cookie}
	assertSearchSubjects(t, f, cookie, "trail", "Recent trail notes")
	assertSearchSubjects(t, f, cookie, `"body of recent"`, "Recent trail notes")
	assertSearchSubjects(t, f, cookie, "from:samira in:trash", "Discarded trail")
	assertSearchSubjects(t, f, cookie, `"trail map"`, "Recent trail notes")
}

// in:<accountname> resolves connected Mail Accounts by name, address or ID,
// supports negation and multi-account OR, keeps Trash out by default, and
// preserves folder role precedence when an account shares a folder role name.
func TestMailSearchInAccountNameAndPrecedenceHTTP(t *testing.T) {
	t.Parallel()
	fake, personalMail := seedFolderAccount(t, fakemail.Options{})
	workMail, err := fake.AddAccount("work@example.test", "work-pw")
	if err != nil {
		t.Fatal(err)
	}
	inboxNamedMail, err := fake.AddAccount("inboxacct@example.test", "inbox-pw")
	if err != nil {
		t.Fatal(err)
	}
	for _, acct := range []*fakemail.Account{workMail, inboxNamedMail} {
		if err := acct.CreateMailbox("Archive", imap.MailboxAttrArchive); err != nil {
			t.Fatal(err)
		}
		if err := acct.CreateMailbox("Trash", imap.MailboxAttrTrash); err != nil {
			t.Fatal(err)
		}
	}

	deliverSeed(t, personalMail, "INBOX", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Personal trail plan", Date: localCopyRecent,
	})
	deliverRaw(t, workMail, "INBOX", localCopyRawWithAttachment(t, "Work trail packet", localCopyRecent), localCopyRecent)
	deliverSeed(t, workMail, "Trash", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Work trashed trail", Date: localCopyRecent,
	})
	deliverSeed(t, inboxNamedMail, "Archive", fakemail.SeedMessage{
		From: "Samira <samira@studio.example>", Subject: "Archived trail in inbox-named account", Date: localCopyRecent,
	})

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	personalAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Personal", "email": "alice@example.test", "imap_host": "imap.example.test", "imap_port": 993,
		"imap_security": "tls", "imap_username": "alice@example.test", "imap_password": "folders-pw",
	})
	workAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Work Mail", "email": "work@example.test", "imap_host": "imap.example.test", "imap_port": 993,
		"imap_security": "tls", "imap_username": "work@example.test", "imap_password": "work-pw",
	})
	inboxNamedAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Inbox", "email": "inboxacct@example.test", "imap_host": "imap.example.test", "imap_port": 993,
		"imap_security": "tls", "imap_username": "inboxacct@example.test", "imap_password": "inbox-pw",
	})
	for _, id := range []string{personalAcct.ID, workAcct.ID, inboxNamedAcct.ID} {
		triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, id, "succeeded")
	}

	for _, tc := range []struct {
		q    string
		want []string
	}{
		{"trail in:personal", []string{"Personal trail plan"}},
		{`trail in:"work mail"`, []string{"Work trail packet"}},
		{`trail in:"work mail" in:trash`, []string{"Work trashed trail"}},
		{"trail in:work@example.test has:attachments", []string{"Work trail packet"}},
		{"trail -has:attachments in:personal", []string{"Personal trail plan"}},
		{`trail in:personal in:"work mail"`, []string{"Personal trail plan", "Work trail packet"}},
		{"trail -in:personal", []string{"Work trail packet", "Archived trail in inbox-named account"}},
		{`trail -in:"work mail" -in:personal`, []string{"Archived trail in inbox-named account"}},
		// Folder role `in:inbox` takes precedence over the Mail Account named "Inbox".
		{"trail in:inbox", []string{"Personal trail plan", "Work trail packet"}},
		// The account named "Inbox" is still addressable by email address or ID.
		{"trail in:inboxacct@example.test", []string{"Archived trail in inbox-named account"}},
		{"trail in:" + inboxNamedAcct.ID, []string{"Archived trail in inbox-named account"}},
	} {
		assertSearchSubjects(t, f, f.aliceCookie, tc.q, tc.want...)
	}
}
