package contacts

import (
	"strings"
	"testing"
)

func TestConvertCardBetweenVersions(t *testing.T) {
	t.Parallel()
	four := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:urn:uuid:ada\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\n" +
		"TEL;VALUE=uri;TYPE=cell:tel:+15550100\r\nBDAY:18151210\r\nANNIVERSARY:18350708\r\n" +
		"item1.EMAIL:ada@example.test\r\nitem1.X-ABLABEL:Lab\r\nX-PROVIDER-NOTE:keep me\r\nEND:VCARD\r\n"
	three, err := ConvertCard(four, "3.0")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{
		"VERSION:3.0", "UID:urn:uuid:ada", "FN:Ada Lovelace", "N:Lovelace;Ada;;;", "TEL;TYPE=cell:+15550100",
		"BDAY:1815-12-10", "X-ANNIVERSARY:1835-07-08", "item1.EMAIL:ada@example.test", "item1.X-ABLABEL:Lab",
		"X-PROVIDER-NOTE:keep me",
	} {
		if !strings.Contains(three, line+"\r\n") {
			t.Fatalf("missing %q in:\n%s", line, three)
		}
	}
	if strings.Contains(three, "VERSION:4.0") || strings.Contains(three, "tel:") {
		t.Fatalf("the 3.0 card kept 4.0 forms:\n%s", three)
	}
	if CardVersion(three) != "3.0" {
		t.Fatalf("CardVersion = %q", CardVersion(three))
	}

	back, err := ConvertCard(three, "4.0")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"VERSION:4.0", "BDAY:18151210", "ANNIVERSARY:18350708", "X-PROVIDER-NOTE:keep me"} {
		if !strings.Contains(back, line+"\r\n") {
			t.Fatalf("missing %q in:\n%s", line, back)
		}
	}
	if same, err := ConvertCard(four, "4.0"); err != nil || same != four {
		t.Fatalf("a card already in the version changed: %v\n%s", err, same)
	}
	if _, err := ConvertCard("BEGIN:VCARD\r\nVERSION:5.0\r\nEND:VCARD\r\n", "3.0"); err == nil {
		t.Fatal("an unknown version converted")
	}
}

func TestNewCardVersionAndGroupStyles(t *testing.T) {
	t.Parallel()
	if got := NewCardVersion("u1", "3.0"); got != "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\nFN:\r\nN:;;;;\r\nEND:VCARD\r\n" {
		t.Fatalf("3.0 card: %q", got)
	}
	if got := NewCardVersion("u1", "4.0"); got != NewCard("u1") {
		t.Fatalf("4.0 card: %q", got)
	}
	kind := NewGroupCardStyle("g1", "Hikers, North", GroupStyleKind)
	if kind != "BEGIN:VCARD\r\nVERSION:4.0\r\nKIND:group\r\nUID:g1\r\nFN:Hikers\\, North\r\nEND:VCARD\r\n" {
		t.Fatalf("KIND:group card: %q", kind)
	}
	if group, err := ParseGroupCard(kind); err != nil || group.Name != "Hikers, North" || group.UID != "g1" {
		t.Fatalf("the KIND:group card does not parse back: %+v %v", group, err)
	}
	if got := NewGroupCardStyle("g1", "Hikers", GroupStyleApple); got != NewGroupCard("g1", "Hikers") {
		t.Fatalf("Apple group card: %q", got)
	}
}

func TestSameRemoteIgnoresServerStamps(t *testing.T) {
	t.Parallel()
	sent := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:u1\r\nFN:Ada with a long enough name to fold at the seventy-five octet limit\r\nEND:VCARD\r\n"
	stored := "\uFEFFBEGIN:VCARD\nVERSION:3.0\nPRODID:-//Provider//EN\nUID:u1\nFN:Ada with a long enough name to fold at the seventy-f\n ive octet limit\nREV:20270101T000000Z\n\nEND:VCARD\n"
	if !SameRemote(stored, sent) {
		t.Fatal("a stored copy with stamps, folding and LF endings should match")
	}
	if SameRemote(strings.Replace(stored, "FN:Ada", "FN:Bob", 1), sent) {
		t.Fatal("a changed name matched")
	}
}

func TestWireCardUsesCRLF(t *testing.T) {
	t.Parallel()
	crlf := "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nEND:VCARD\r\n"
	if got := WireCard(strings.ReplaceAll(crlf, "\r\n", "\n")); got != crlf {
		t.Fatalf("LF card: %q", got)
	}
	if got := WireCard(strings.Replace(crlf, "FN:Ada\r\n", "FN:Ada\n", 1)); got != crlf {
		t.Fatalf("mixed card: %q", got)
	}
	if got := WireCard(crlf); got != crlf {
		t.Fatalf("CRLF card changed: %q", got)
	}
}

func TestConvertCardDropsTelPrefixInAnyCase(t *testing.T) {
	t.Parallel()
	four := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:u1\r\nFN:Ada\r\nN:;Ada;;;\r\nTEL;VALUE=uri:TEL:+15550100\r\nEND:VCARD\r\n"
	three, err := ConvertCard(four, "3.0")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(three, "\r\nTEL:+15550100\r\n") {
		t.Fatalf("an upper-case tel: URI was kept:\n%s", three)
	}
}

func TestEditGroupCardFollowsTheGroupMarker(t *testing.T) {
	t.Parallel()
	apple4 := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:g1\r\nFN:Friends\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nEND:VCARD\r\n"
	if got := EditGroupCard(apple4, nil, []string{"urn:uuid:a"}, nil); !strings.Contains(got, "\r\nX-ADDRESSBOOKSERVER-MEMBER:urn:uuid:a\r\n") {
		t.Fatalf("an Apple group in vCard 4.0 got another member style:\n%s", got)
	}
	kind3 := "BEGIN:VCARD\r\nVERSION:3.0\r\nKIND:group\r\nUID:g1\r\nFN:Friends\r\nEND:VCARD\r\n"
	if got := EditGroupCard(kind3, nil, []string{"urn:uuid:a"}, nil); !strings.Contains(got, "\r\nMEMBER:urn:uuid:a\r\n") || strings.Contains(got, "X-ADDRESSBOOKSERVER") {
		t.Fatalf("a KIND:group card got Apple members:\n%s", got)
	}
}
