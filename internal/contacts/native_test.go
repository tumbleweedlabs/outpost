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

func TestChangedFieldsListsOnlyDifferingCardFields(t *testing.T) {
	remote := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ada\r\nFN:Ada Lovelace\r\nN:Lovelace;Ada;;;\r\nEMAIL;TYPE=HOME:ada@example.test\r\nREV:2026-01-01T00:00:00Z\r\nEND:VCARD\r\n"
	local := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ada\r\nFN:Ada King\r\nN:King;Ada;;;\r\nEMAIL;TYPE=HOME:ada@example.test\r\nTEL;TYPE=CELL:+1 555 0100\r\nEND:VCARD\r\n"
	got := ChangedFields(remote, local, nil)
	if len(got) != 2 || got[0].Field != "name" || got[0].Remote != "Ada Lovelace" || got[0].Local != "Ada King" ||
		got[1].Field != "phones" || got[1].Remote != "" || !strings.HasSuffix(got[1].Local, "+1 555 0100") {
		t.Fatalf("changed fields: %+v", got)
	}
	if got := ChangedFields(remote, "", nil); len(got) != 2 || got[0].Local != "" {
		t.Fatalf("a deleted local copy: %+v", got)
	}
	photo := strings.Replace(remote, "END:VCARD", "PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgo=\r\nEND:VCARD", 1)
	if got := ChangedFields(remote, photo, nil); len(got) != 1 || got[0].Field != "other" {
		t.Fatalf("a change outside the listed fields: %+v", got)
	}

	const ada, bob, carol = "8c2f6a4e-0d5b-4b8e-9a51-1f3c2d4e5f60", "9d3a7b5f-1e6c-4c9f-8b62-2a4d3e5f6071", "ae4b8c60-2f7d-4da0-9c73-3b5e4f607182"
	names := map[string]string{ada: "Ada Lovelace", bob: "Bob Roe"}
	group := func(members ...string) string {
		card := "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:team\r\nFN:Team\r\nKIND:group\r\n"
		for _, member := range members {
			card += "MEMBER:urn:uuid:" + member + "\r\n"
		}
		return card + "END:VCARD\r\n"
	}
	got = ChangedFields(group(ada), group(ada, bob, carol), func(uid string) string { return names[uid] })
	if len(got) != 1 || got[0].Field != "members" || got[0].Remote != "Ada Lovelace" || got[0].Local != "Ada Lovelace, Bob Roe, "+carol {
		t.Fatalf("group members: %+v", got)
	}
}

func TestNormalizeUIDAndCardRawUID(t *testing.T) {
	t.Parallel()
	const upperUUID = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	const lowerUUID = "a1b2c3d4-e5f6-4789-abcd-0123456789ab"
	for _, tc := range []struct {
		in   string
		want string
	}{
		{lowerUUID, lowerUUID},
		{upperUUID, lowerUUID},
		{"urn:uuid:" + lowerUUID, lowerUUID},
		{"urn:uuid:" + upperUUID, lowerUUID},
		{"URN:UUID:" + upperUUID, lowerUUID},
		{"cnt_" + lowerUUID, lowerUUID},
		{"cnt_" + upperUUID, lowerUUID},
		{"urn:uuid:cnt_" + lowerUUID, lowerUUID},
		{"URN:UUID:cnt_" + upperUUID, lowerUUID},
		{"imp-person-1", "imp-person-1"},
		{"urn:uuid:imp-person-1", "imp-person-1"},
		{"URN:UUID:imp-person-1", "imp-person-1"},
		{"urn:uuid:urn:uuid:imp-person-1", "imp-person-1"},
		{"urn:uuid:Imp-Mixed-1", "Imp-Mixed-1"},
		{"cgr_" + lowerUUID, "cgr_" + lowerUUID},
		{"urn:uuid:", "urn:uuid:"},
		{"urn:uuid: ", "urn:uuid: "},
		{"urn:uuid:urn:uuid: ", "urn:uuid: "},
		{"mailto:ada@example.test", "mailto:ada@example.test"},
	} {
		if got := NormalizeUID(tc.in); got != tc.want {
			t.Errorf("NormalizeUID(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	folded := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:A1B2C3D4-E5F6-\r\n 4789-ABCD-0123456789AB\r\nFN:Alice\r\nEND:VCARD\r\n"
	if got := CardRawUID(folded); got != upperUUID {
		t.Fatalf("CardRawUID(folded) = %q, want %q", got, upperUUID)
	}
	if got := CardRawUID("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:No UID\r\nEND:VCARD\r\n"); got != "" {
		t.Fatalf("CardRawUID(missing) = %q, want empty", got)
	}
}

func TestEditGroupCardAppleRawUIDsAndRFC6350(t *testing.T) {
	t.Parallel()
	const upperUUID = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	const lowerUUID = "a1b2c3d4-e5f6-4789-abcd-0123456789ab"
	const legacyUUID = "019a0000-0000-7000-8000-000000000001"

	apple := NewGroupCard("cgr_1", "Friends")
	// Add uppercase raw UUID, urn:uuid:-prefixed legacy UUID, mixed-case URN, and non-UUID opaque UID.
	edited := EditGroupCard(apple, nil, []string{
		upperUUID,
		"urn:uuid:" + legacyUUID,
		"imp-person-1",
		"URN:UUID:imp-person-1", // duplicate of imp-person-1 — must be skipped
		lowerUUID,               // duplicate of upperUUID — must be skipped
	}, nil)
	for _, want := range []string{
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + upperUUID + "\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:" + legacyUUID + "\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:imp-person-1\r\n",
	} {
		if !strings.Contains(edited, want) {
			t.Fatalf("Apple group missing %q:\n%s", want, edited)
		}
	}
	if strings.Count(edited, "X-ADDRESSBOOKSERVER-MEMBER:") != 3 || strings.Contains(edited, "urn:uuid:urn:uuid:") {
		t.Fatalf("unexpected Apple group members:\n%s", edited)
	}
	parsed, err := ParseGroupCard(edited)
	if err != nil {
		t.Fatalf("ParseGroupCard: %v", err)
	}
	if len(parsed.MemberUIDs) != 3 || parsed.MemberUIDs[0] != lowerUUID || parsed.MemberUIDs[1] != legacyUUID || parsed.MemberUIDs[2] != "imp-person-1" {
		t.Fatalf("ParseGroupCard members = %v", parsed.MemberUIDs)
	}

	// Removing by normalized UID removes both uppercase UUID and urn:uuid:-prefixed opaque UID.
	removed := EditGroupCard(edited, nil, nil, []string{lowerUUID, "imp-person-1"})
	if strings.Contains(removed, upperUUID) || strings.Contains(removed, "imp-person-1") || !strings.Contains(removed, legacyUUID) {
		t.Fatalf("unexpected Apple group after remove:\n%s", removed)
	}

	// vCard 4.0 KIND:group stays RFC 6350 compliant: canonical urn:uuid:<lower> for UUIDs, URI preserved for URIs.
	kind := NewGroupCardStyle("kind-1", "Team", GroupStyleKind)
	kindEdited := EditGroupCard(kind, nil, []string{
		upperUUID,
		"cnt_" + legacyUUID,
		"mailto:ada@example.test",
		"imp-person-1",
	}, nil)
	for _, want := range []string{
		"MEMBER:urn:uuid:" + lowerUUID + "\r\n",
		"MEMBER:urn:uuid:" + legacyUUID + "\r\n",
		"MEMBER:mailto:ada@example.test\r\n",
		"X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:imp-person-1\r\n",
	} {
		if !strings.Contains(kindEdited, want) {
			t.Fatalf("KIND:group missing %q:\n%s", want, kindEdited)
		}
	}
	parsedKind, err := ParseGroupCard(kindEdited)
	if err != nil {
		t.Fatalf("ParseGroupCard(kind): %v", err)
	}
	if len(parsedKind.MemberUIDs) != 4 || parsedKind.MemberUIDs[3] != "imp-person-1" {
		t.Fatalf("ParseGroupCard(kind) members = %v", parsedKind.MemberUIDs)
	}
}

func TestRewriteImportCardStripsValueURIForBareUID(t *testing.T) {
	t.Parallel()
	const source = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID;VALUE=uri;X-KEEP=1:urn:uuid:11111111-1111-4111-8111-111111111111\r\nFN:Ada\r\nEND:VCARD\r\n"
	bare := RewriteImportCard(source, "22222222-2222-4222-8222-222222222222", nil)
	if !strings.Contains(bare, "\r\nUID;X-KEEP=1:22222222-2222-4222-8222-222222222222\r\n") || strings.Contains(bare, "VALUE=uri") {
		t.Fatalf("expected VALUE=uri stripped on bare UID rewrite:\n%s", bare)
	}
	uri := RewriteImportCard(source, "urn:uuid:22222222-2222-4222-8222-222222222222", nil)
	if !strings.Contains(uri, "\r\nUID;VALUE=uri;X-KEEP=1:urn:uuid:22222222-2222-4222-8222-222222222222\r\n") {
		t.Fatalf("expected VALUE=uri kept on URI UID rewrite:\n%s", uri)
	}
}
