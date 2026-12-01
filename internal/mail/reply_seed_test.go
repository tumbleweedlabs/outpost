package mail

import (
	"slices"
	"strings"
	"testing"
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
