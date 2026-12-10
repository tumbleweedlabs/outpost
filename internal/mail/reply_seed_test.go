package mail

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

func addrs(list ...string) []MailAddress {
	out := make([]MailAddress, 0, len(list))
	for _, a := range list {
		out = append(out, MailAddress{Address: a})
	}
	return out
}

func addressesOf(list []MailAddress) []string {
	out := make([]string, 0, len(list))
	for _, a := range list {
		out = append(out, a.Address)
	}
	return out
}

func TestReplyAddressees(t *testing.T) {
	// The reply comes from me@; alias@ is the User's other account.
	sender := func(a string) bool { return strings.EqualFold(a, "me@example.test") }
	own := func(a string) bool { return sender(a) || strings.EqualFold(a, "alias@example.test") }
	tests := []struct {
		name   string
		kind   string
		orig   replyOriginal
		to, cc []string
	}{
		{
			name: "reply goes to the sender",
			kind: ReplyKindReply,
			orig: replyOriginal{From: addrs("bob@example.test"), To: addrs("me@example.test", "carol@example.test")},
			to:   []string{"bob@example.test"},
		},
		{
			name: "reply follows Reply-To",
			kind: ReplyKindReply,
			orig: replyOriginal{From: addrs("bob@example.test"), ReplyTo: addrs("list@example.test"), To: addrs("me@example.test")},
			to:   []string{"list@example.test"},
		},
		{
			name: "reply all copies everyone else once, never the user",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{
				From: addrs("bob@example.test"),
				To:   addrs("ME@example.test", "carol@example.test", "Bob@example.test"),
				Cc:   addrs("dave@example.test", "carol@EXAMPLE.test", "alias@example.test"),
			},
			to: []string{"bob@example.test"},
			cc: []string{"carol@example.test", "dave@example.test"},
		},
		{
			name: "reply all with Reply-To follows Reply-To without copying From",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{From: addrs("noreply@example.test"), ReplyTo: addrs("list@example.test"), To: addrs("me@example.test", "carol@example.test")},
			to:   []string{"list@example.test"},
			cc:   []string{"carol@example.test"},
		},
		{
			name: "replying to your own message goes to its recipients",
			kind: ReplyKindReply,
			orig: replyOriginal{From: addrs("me@example.test"), To: addrs("carol@example.test"), Cc: addrs("dave@example.test")},
			to:   []string{"carol@example.test"},
		},
		{
			name: "reply all to your own message keeps its copy list",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{From: addrs("me@example.test"), To: addrs("carol@example.test"), Cc: addrs("dave@example.test", "me@example.test")},
			to:   []string{"carol@example.test"},
			cc:   []string{"dave@example.test"},
		},
		{
			name: "reply all to your own message with only own To promotes external Cc",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{From: addrs("me@example.test"), To: addrs("me@example.test"), Cc: addrs("dave@example.test")},
			to:   []string{"dave@example.test"},
		},
		{
			name: "a note to yourself replies to yourself",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{From: addrs("me@example.test"), To: addrs("me@example.test")},
			to:   []string{"me@example.test"},
		},
		{
			name: "a message from the User's other account follows its Reply-To",
			kind: ReplyKindReply,
			orig: replyOriginal{From: addrs("alias@example.test"), ReplyTo: addrs("team@example.test"), To: addrs("me@example.test", "carol@example.test")},
			to:   []string{"team@example.test"},
		},
		{
			name: "reply all to the User's other account never copies the User",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{From: addrs("alias@example.test"), ReplyTo: addrs("team@example.test"), To: addrs("me@example.test", "carol@example.test")},
			to:   []string{"team@example.test"},
			cc:   []string{"carol@example.test"},
		},
		{
			name: "reply all to the User's other account without Reply-To skips own addresses",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{From: addrs("alias@example.test"), To: addrs("me@example.test", "carol@example.test"), Cc: addrs("dave@example.test")},
			to:   []string{"carol@example.test"},
			cc:   []string{"dave@example.test"},
		},
		{
			name: "a Reply-To naming the User is ignored",
			kind: ReplyKindReplyAll,
			orig: replyOriginal{From: addrs("bob@example.test"), ReplyTo: addrs("ME@example.test"), To: addrs("me@example.test", "carol@example.test")},
			to:   []string{"bob@example.test"},
			cc:   []string{"carol@example.test"},
		},
		{
			name: "forward starts with nobody",
			kind: ReplyKindForward,
			orig: replyOriginal{From: addrs("bob@example.test"), To: addrs("me@example.test"), Cc: addrs("carol@example.test")},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			to, cc := replyAddressees(tt.kind, tt.orig, sender, own)
			if got := addressesOf(to); !slices.Equal(got, tt.to) && !(len(got) == 0 && len(tt.to) == 0) {
				t.Errorf("to = %v, want %v", got, tt.to)
			}
			if got := addressesOf(cc); !slices.Equal(got, tt.cc) && !(len(got) == 0 && len(tt.cc) == 0) {
				t.Errorf("cc = %v, want %v", got, tt.cc)
			}
		})
	}
}

func TestReplySubject(t *testing.T) {
	tests := []struct{ kind, in, want string }{
		{ReplyKindReply, "Lunch", "Re: Lunch"},
		{ReplyKindReply, "RE: Lunch", "RE: Lunch"},
		{ReplyKindReplyAll, "re:Lunch", "re:Lunch"},
		{ReplyKindReply, "", "Re:"},
		{ReplyKindForward, "Lunch", "Fwd: Lunch"},
		{ReplyKindForward, "Fw: Lunch", "Fw: Lunch"},
		{ReplyKindForward, "Re: Lunch", "Fwd: Re: Lunch"},
		{ReplyKindReply, "Fwd: Lunch", "Re: Fwd: Lunch"},
		{ReplyKindReply, "Lunch\r\nBcc: eve@example.test", "Re: Lunch  Bcc: eve@example.test"},
	}
	for _, tt := range tests {
		if got := replySubject(tt.kind, tt.in); got != tt.want {
			t.Errorf("replySubject(%s, %q) = %q, want %q", tt.kind, tt.in, got, tt.want)
		}
	}
}

func TestReplyThreading(t *testing.T) {
	inReplyTo, refs := replyThreading("c@example.test", "b@example.test", []string{"a@example.test", "b@example.test"})
	if inReplyTo != "c@example.test" {
		t.Errorf("In-Reply-To = %q", inReplyTo)
	}
	if want := []string{"a@example.test", "b@example.test", "c@example.test"}; !slices.Equal(refs, want) {
		t.Errorf("References = %v, want %v", refs, want)
	}

	// No References: the parent's In-Reply-To stands in for them.
	_, refs = replyThreading("c@example.test", "b@example.test", nil)
	if want := []string{"b@example.test", "c@example.test"}; !slices.Equal(refs, want) {
		t.Errorf("References = %v, want %v", refs, want)
	}

	// Broken IDs from the original are dropped rather than failing the send,
	// while RFC 5322 bracketed domain literals are preserved.
	inReplyTo, refs = replyThreading("bad id", "", []string{"<x>", "a@example.test", "evil@example.test\r\nBcc: x", "lit@[192.0.2.1]", "empty@[]"})
	if inReplyTo != "" || !slices.Equal(refs, []string{"a@example.test", "lit@[192.0.2.1]"}) {
		t.Errorf("got %q %v", inReplyTo, refs)
	}
	inReplyTo, refs = replyThreading("<message@[192.0.2.1]>", "", nil)
	if inReplyTo != "message@[192.0.2.1]" || !slices.Equal(refs, []string{"message@[192.0.2.1]"}) {
		t.Errorf("bracketed domain literal got %q %v", inReplyTo, refs)
	}

	// A long chain keeps its root and the newest links.
	long := make([]string, 60)
	for i := range long {
		long[i] = "m" + strings.Repeat("x", i) + "@example.test"
	}
	_, refs = replyThreading("new@example.test", "", long)
	if len(refs) != maxReplyReferences || refs[0] != long[0] || refs[len(refs)-1] != "new@example.test" || refs[len(refs)-2] != long[59] {
		t.Errorf("long chain = %d refs, first %q last %q", len(refs), refs[0], refs[len(refs)-1])
	}
}

func TestReplyQuote(t *testing.T) {
	orig := replyOriginal{
		From:    []MailAddress{{Name: "Bob <Builder>", Address: "bob@example.test"}},
		To:      addrs("me@example.test"),
		Subject: "Plans",
		Date:    "Mon, 2 Mar 2026 09:30:00 +0000",
	}
	html := `<html><head><style>p{color:red}</style><script>alert(1)</script></head>
<body><p onclick="x()">Hi <img src="https://tracker.example/p.gif"><a href="javascript:alert(1)">there</a>
<a href="https://example.test/doc">doc</a></p><iframe src="https://evil.example"></iframe></body></html>`

	reply := replyQuote(ReplyKindReply, orig, html, "")
	for _, bad := range []string{"<script", "alert", "<img", "tracker", "onclick", "<iframe", "evil", "<style", "color:red", "<Builder>"} {
		if strings.Contains(reply, bad) {
			t.Errorf("reply quote keeps %q: %s", bad, reply)
		}
	}
	for _, want := range []string{"Bob &lt;Builder&gt;", "bob@example.test", "wrote:", "<blockquote>", `<a href="https://example.test/doc">doc</a>`, "there"} {
		if !strings.Contains(reply, want) {
			t.Errorf("reply quote lacks %q: %s", want, reply)
		}
	}

	forward := replyQuote(ReplyKindForward, orig, "", "Line one\n<b>not bold</b>\n\nLine three")
	for _, want := range []string{"Forwarded message", "Subject: Plans", "To: me@example.test", "&lt;b&gt;not bold&lt;/b&gt;", "Line one<br/>"} {
		if !strings.Contains(forward, want) {
			t.Errorf("forward quote lacks %q: %s", want, forward)
		}
	}
	if strings.Contains(forward, "<blockquote>") {
		t.Errorf("forward is quoted as a reply: %s", forward)
	}
}

func TestReplySeedPreferenceDefaultsParity(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", t.TempDir(), true)
	if err != nil {
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(f.store, ring, clock.NewFake(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC)))
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	settingsSvc, err := settings.NewService(settings.Options{
		Store:  f.store,
		Crypto: cryptoSvc,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error {
			return nil
		},
	})
	if err != nil {
		t.Fatalf("settings.NewService: %v", err)
	}
	gotSettings, err := settingsSvc.Preferences(t.Context(), f.ws)
	if err != nil {
		t.Fatalf("settings.Preferences: %v", err)
	}
	gotMail := defaultReplyDateTimePrefs()

	if gotMail.CalendarTimezone != gotSettings.CalendarTimezone {
		t.Errorf("default CalendarTimezone = %q, settings = %q", gotMail.CalendarTimezone, gotSettings.CalendarTimezone)
	}
	if gotMail.CalendarTimeFormat != gotSettings.CalendarTimeFormat {
		t.Errorf("default CalendarTimeFormat = %q, settings = %q", gotMail.CalendarTimeFormat, gotSettings.CalendarTimeFormat)
	}
	if gotMail.DateFormat != gotSettings.DateFormat {
		t.Errorf("default DateFormat = %q, settings = %q", gotMail.DateFormat, gotSettings.DateFormat)
	}

	txPrefs, err := replyDateTimePrefsTx(t.Context(), f.store.Queries(), f.ws)
	if err != nil {
		t.Fatalf("replyDateTimePrefsTx (no row): %v", err)
	}
	if txPrefs != gotMail {
		t.Errorf("replyDateTimePrefsTx (no row) = %+v, want %+v", txPrefs, gotMail)
	}
}

func TestReplySeedDateFormat(t *testing.T) {
	t.Parallel()

	// 2026-11-30T19:05:00Z is:
	// - UTC:              Mon, 30 Nov 2026 19:05 (7:05 PM UTC)
	// - America/New_York: Mon, 30 Nov 2026 14:05 (2:05 PM EST)
	// - Asia/Tokyo:       Tue, 1 Dec 2026  04:05 (4:05 AM JST)
	instant := time.Date(2026, 11, 30, 19, 5, 0, 0, time.UTC)

	tests := []struct {
		name      string
		requested string
		savedTZ   string
		timeFmt   string
		dateFmt   string
		want      string
	}{
		{
			name:    "default auto + 12h + UTC fallback",
			timeFmt: "12h",
			dateFmt: "auto",
			want:    "Mon, 30 Nov 2026 at 7:05 PM UTC",
		},
		{
			name:    "auto + 24h + UTC",
			timeFmt: "24h",
			dateFmt: "auto",
			want:    "Mon, 30 Nov 2026 at 19:05 UTC",
		},
		{
			name:      "mdy + 12h + requested America/New_York",
			requested: "America/New_York",
			savedTZ:   "Europe/London",
			timeFmt:   "12h",
			dateFmt:   "mdy",
			want:      "Mon, Nov 30, 2026 at 2:05 PM EST",
		},
		{
			name:      "dmy + 24h + saved timezone fallback when requested empty",
			requested: "",
			savedTZ:   "Asia/Tokyo",
			timeFmt:   "24h",
			dateFmt:   "dmy",
			want:      "Tue, 1 Dec 2026 at 04:05 JST",
		},
		{
			name:      "ymd + 24h + invalid requested falls back to saved timezone",
			requested: "Mars/Olympus",
			savedTZ:   "America/New_York",
			timeFmt:   "24h",
			dateFmt:   "ymd",
			want:      "Mon, 2026-11-30 at 14:05 EST",
		},
		{
			name:      "Local rejected for requested and saved, falls back to UTC",
			requested: "Local",
			savedTZ:   "local",
			timeFmt:   "12h",
			dateFmt:   "ymd",
			want:      "Mon, 2026-11-30 at 7:05 PM UTC",
		},
		{
			name:      "ymd + 12h + Asia/Tokyo rolls date forward across midnight",
			requested: "Asia/Tokyo",
			timeFmt:   "12h",
			dateFmt:   "ymd",
			want:      "Tue, 2026-12-01 at 4:05 AM JST",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			loc := resolveReplyLocation(tt.requested, tt.savedTZ)
			got := formatReplyDate(instant, loc, replyDateTimePrefs{
				CalendarTimezone:   tt.savedTZ,
				CalendarTimeFormat: tt.timeFmt,
				DateFormat:         tt.dateFmt,
			})
			if got != tt.want {
				t.Errorf("formatReplyDate() = %q, want %q", got, tt.want)
			}
		})
	}

	// Nil location safely defaults to UTC.
	if got := formatReplyDate(instant, nil, defaultReplyDateTimePrefs()); got != "Mon, 30 Nov 2026 at 7:05 PM UTC" {
		t.Errorf("formatReplyDate(nil loc) = %q", got)
	}
}

func TestReplySeedLocalizedHeader(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	dataDir := t.TempDir()
	f.svc.config = func() *config.Config { return &config.Config{DataDir: dataDir} }

	acct := f.account(f.ws)
	inbox := f.folder(f.ws, acct, "INBOX", "inbox")
	msgID := id.MustNew(id.PrefixMessage)
	raw := []byte("From: Bob <bob@example.test>\r\n" +
		"To: Alice <a@example.test>\r\n" +
		"Subject: Plans\r\n" +
		"Date: Mon, 30 Nov 2026 19:05:00 +0000\r\n" +
		"MIME-Version: 1.0\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\n" +
		"See you soon.\r\n")

	bs, err := f.svc.BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	meta, err := bs.Put(f.ws, raw)
	if err != nil {
		t.Fatalf("bs.Put: %v", err)
	}
	if err := f.store.WriteQueries().UpsertMailBlob(t.Context(), sqlcgen.UpsertMailBlobParams{
		WorkspaceID:     f.ws,
		Sha256:          meta.SHA256,
		RawBytes:        meta.RawBytes,
		CompressedBytes: meta.CompressedBytes,
		Pinned:          1,
		LastAccessedAt:  "2026-11-30T19:05:00Z",
		CreatedAt:       "2026-11-30T19:05:00Z",
	}); err != nil {
		t.Fatalf("UpsertMailBlob: %v", err)
	}
	f.exec(`INSERT INTO mail_messages (id, workspace_id, mail_account_id, folder_id, uidvalidity, uid,
		message_id_header, subject, from_name, from_address, from_json, to_json, sent_at, received_at,
		text_body, raw_blob_sha256, body_fetched, is_read, created_at, updated_at)
		VALUES (?, ?, ?, ?, 1, 1, '<plans@example.test>', 'Plans', 'Bob', 'bob@example.test',
		'[{"name":"Bob","address":"bob@example.test"}]', '[{"name":"Alice","address":"a@example.test"}]',
		'2026-11-30T19:05:00Z', '2026-11-30T19:05:00Z', 'See you soon.', ?, 1, 0, '2026-11-30T19:05:00Z', '2026-11-30T19:05:00Z')`,
		msgID, f.ws, acct, inbox, meta.SHA256)

	savePrefs := func(doc string, rev int64) {
		t.Helper()
		if err := f.store.WriteQueries().SavePreferences(t.Context(), sqlcgen.SavePreferencesParams{
			WorkspaceID: f.ws,
			Document:    doc,
			Revision:    rev,
			UpdatedAt:   "2026-11-30T19:05:00Z",
		}); err != nil {
			t.Fatalf("SavePreferences: %v", err)
		}
	}

	// 1. No saved preferences, no timezone param -> UTC + 12h + auto.
	seed, err := f.svc.ReplySeed(t.Context(), f.ws, msgID, ReplyKindReply, "")
	if err != nil {
		t.Fatalf("ReplySeed default: %v", err)
	}
	if want := "On Mon, 30 Nov 2026 at 7:05 PM UTC, Bob &lt;bob@example.test&gt; wrote:"; !strings.Contains(seed.QuoteHTML, want) {
		t.Errorf("default quote = %q, want %q", seed.QuoteHTML, want)
	}

	// 2. No saved preferences, explicit timezone query param -> America/New_York + 12h + auto.
	seed, err = f.svc.ReplySeed(t.Context(), f.ws, msgID, ReplyKindReply, "America/New_York")
	if err != nil {
		t.Fatalf("ReplySeed requested tz: %v", err)
	}
	if want := "On Mon, 30 Nov 2026 at 2:05 PM EST, Bob &lt;bob@example.test&gt; wrote:"; !strings.Contains(seed.QuoteHTML, want) {
		t.Errorf("requested tz quote = %q, want %q", seed.QuoteHTML, want)
	}

	// 3. Saved user_preferences: Europe/Berlin + 24h + ymd, empty timezone param -> uses saved preferences.
	savePrefs(`{"calendar_timezone":"Europe/Berlin","calendar_time_format":"24h","date_format":"ymd"}`, 1)
	seed, err = f.svc.ReplySeed(t.Context(), f.ws, msgID, ReplyKindReply, "")
	if err != nil {
		t.Fatalf("ReplySeed saved prefs: %v", err)
	}
	if want := "On Mon, 2026-11-30 at 20:05 CET, Bob &lt;bob@example.test&gt; wrote:"; !strings.Contains(seed.QuoteHTML, want) {
		t.Errorf("saved prefs quote = %q, want %q", seed.QuoteHTML, want)
	}

	// 4. Requested timezone overrides saved calendar_timezone while keeping saved date_format and time_format.
	seed, err = f.svc.ReplySeed(t.Context(), f.ws, msgID, ReplyKindReply, "America/Los_Angeles")
	if err != nil {
		t.Fatalf("ReplySeed override tz: %v", err)
	}
	if want := "On Mon, 2026-11-30 at 11:05 PST, Bob &lt;bob@example.test&gt; wrote:"; !strings.Contains(seed.QuoteHTML, want) {
		t.Errorf("override tz quote = %q, want %q", seed.QuoteHTML, want)
	}

	// 5. Invalid requested timezone falls back to saved calendar_timezone.
	seed, err = f.svc.ReplySeed(t.Context(), f.ws, msgID, ReplyKindReply, "Not/A_Real_Zone")
	if err != nil {
		t.Fatalf("ReplySeed invalid tz: %v", err)
	}
	if want := "On Mon, 2026-11-30 at 20:05 CET, Bob &lt;bob@example.test&gt; wrote:"; !strings.Contains(seed.QuoteHTML, want) {
		t.Errorf("invalid tz quote = %q, want %q", seed.QuoteHTML, want)
	}

	// 6. Forward quote uses localized Date line with mdy + 12h.
	savePrefs(`{"calendar_timezone":"America/New_York","calendar_time_format":"12h","date_format":"mdy"}`, 2)
	fwd, err := f.svc.ReplySeed(t.Context(), f.ws, msgID, ReplyKindForward, "")
	if err != nil {
		t.Fatalf("ReplySeed forward: %v", err)
	}
	if want := "Date: Mon, Nov 30, 2026 at 2:05 PM EST"; !strings.Contains(fwd.QuoteHTML, want) {
		t.Errorf("forward quote = %q, want %q", fwd.QuoteHTML, want)
	}

	// 7. Malformed or unrecognized preference values safely fall back to defaults.
	savePrefs(`{"calendar_timezone":"","calendar_time_format":"99h","date_format":"bogus"}`, 3)
	seed, err = f.svc.ReplySeed(t.Context(), f.ws, msgID, ReplyKindReply, "")
	if err != nil {
		t.Fatalf("ReplySeed unknown enum prefs: %v", err)
	}
	if want := "On Mon, 30 Nov 2026 at 7:05 PM UTC, Bob &lt;bob@example.test&gt; wrote:"; !strings.Contains(seed.QuoteHTML, want) {
		t.Errorf("unknown enum prefs quote = %q, want %q", seed.QuoteHTML, want)
	}
}

func TestReplySeedUsesReplySignature(t *testing.T) {
	t.Parallel()
	newSig := sqlcgen.ListMailIdentitiesWithSignaturesRow{
		ID:                 "sid_1",
		NewSignatureID:     "sig_new",
		NewSignatureHtml:   "<p>Formal New</p>",
		NewSignatureText:   "Formal New",
		ReplySignatureID:   "sig_reply",
		ReplySignatureHtml: "<p>Quick Reply</p>",
		ReplySignatureText: "Quick Reply",
	}
	sigID, html, text := replySignature(newSig)
	if sigID != "sig_reply" || html != `<p></p><div data-signature=""><p>Quick Reply</p></div>` || text != "\n\n-- \nQuick Reply" {
		t.Fatalf("replySignature(with reply) = (%q, %q, %q)", sigID, html, text)
	}

	// Only new_signature_id set: replies and forwards get no signature.
	onlyNew := newSig
	onlyNew.ReplySignatureID = ""
	onlyNew.ReplySignatureHtml = ""
	onlyNew.ReplySignatureText = ""
	sigID, html, text = replySignature(onlyNew)
	if sigID != "" || html != "" || text != "" {
		t.Fatalf("replySignature(new only) = (%q, %q, %q), want all empty", sigID, html, text)
	}

	// Reply signature with an empty body produces no empty signature block.
	emptyBody := newSig
	emptyBody.ReplySignatureHtml = ""
	emptyBody.ReplySignatureText = ""
	sigID, html, text = replySignature(emptyBody)
	if sigID != "" || html != "" || text != "" {
		t.Fatalf("replySignature(empty body) = (%q, %q, %q), want all empty", sigID, html, text)
	}
}
