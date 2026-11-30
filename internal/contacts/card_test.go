package contacts

import (
	"os"
	"strings"
	"testing"
)

func TestPatchPreservesCanonicalCard(t *testing.T) {
	for _, version := range []string{"v3", "v4"} {
		t.Run(version, func(t *testing.T) {
			original, err := os.ReadFile("testdata/" + version + ".vcf")
			if err != nil {
				t.Fatal(err)
			}
			card := string(original)
			first := "Marie"
			patched, err := Patch(card, Edit{FirstName: &first})
			if err != nil {
				t.Fatal(err)
			}
			want := strings.ReplaceAll(strings.ReplaceAll(card, "FN:Mary Example", "FN:Dr. Marie Anne Example Jr."), "N:Example;Mary;", "N:Example;Marie;")
			if patched != want {
				t.Fatalf("unexpected canonical card after name edit:\n%q\nwant:\n%q", patched, want)
			}
			_, details := Project(patched)
			if len(details) != 1 || details[0].Label != "Personal projects" {
				t.Fatalf("expected only the labeled email in the editor, got %+v", details)
			}
			details[0].Value = "marie@example.test"
			patched, err = Patch(patched, Edit{Details: details})
			if err != nil {
				t.Fatal(err)
			}
			if want := strings.Replace(want, "mary@example.test", "marie@example.test", 1); patched != want {
				t.Fatalf("email edit changed unrelated bytes: %q", patched)
			}
		})
	}
}

func TestPatchAddressComponents(t *testing.T) {
	card := NewCard("fixture")
	patched, err := Patch(card, Edit{Details: []Detail{{
		Line: -1, Kind: "ADR", Address: &Address{Street: "1 Main St\nSuite 2", Locality: "Springfield"},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(patched, "ADR:;;1 Main St\\nSuite 2;Springfield;;;\r\n") {
		t.Fatalf("street and city were written into the wrong components: %q", patched)
	}
	_, details := Project(patched)
	if len(details) != 1 || details[0].Address == nil || details[0].Address.Street != "1 Main St\nSuite 2" || details[0].Address.Locality != "Springfield" {
		t.Fatalf("address components did not round-trip: %+v", details)
	}
}

func TestPatchRelabelsAndRemovesGroupedDetails(t *testing.T) {
	card := strings.Replace(NewCard("fixture"), "END:VCARD", "item1.TEL;VALUE=uri;PREF=1;X-PLACEMENT=\"a;b\":tel:+15550100\r\nitem1.X-ABLABEL:Personal\r\nEND:VCARD", 1)
	_, details := Project(card)
	details[0].Label = "Studio"
	patched, err := Patch(card, Edit{Details: details})
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Replace(card, "item1.X-ABLABEL:Personal", "item1.X-ABLABEL:Studio", 1)
	if patched != want {
		t.Fatalf("label edit changed unrelated content: %q", patched)
	}
	_, details = Project(patched)
	patched, err = Patch(patched, Edit{Details: []Detail{{Kind: "TEL", Line: details[0].Line}}})
	if err != nil {
		t.Fatal(err)
	}
	if want := NewCard("fixture"); patched != want {
		t.Fatalf("detail removal left group content or changed another property: %q", patched)
	}
}

func TestPatchRetainsUnchangedAddressComponents(t *testing.T) {
	card := strings.Replace(NewCard("fixture"), "\r\nEND:", "\r\nADR;TYPE=HOME:Box 1;Unit 5;1 Main St\\nFloor 2;Old City;County;12345;Country\r\nEND:", 1)
	_, details := Project(card)
	if got := details[0].Label; got != "Home" {
		t.Fatalf("native address label = %q, want Home", got)
	}
	details[0].Address.Locality = "New City"
	patched, err := Patch(card, Edit{Details: details})
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.Replace(card, "Old City", "New City", 1); patched != want {
		t.Fatalf("city edit changed another address component: %q", patched)
	}
}

func TestPatchPreservesLabelsSharedWithUntouchedProperties(t *testing.T) {
	card := strings.Replace(NewCard("fixture"), "END:VCARD",
		"item1.EMAIL;TYPE=INTERNET:a@example.test\r\nitem1.X-HIERARCHY:shared\r\nitem1.X-ABLABEL:Personal\r\nEND:VCARD", 1)
	_, details := Project(card)
	details[0].Label = "Studio"
	patched, err := Patch(card, Edit{Details: details})
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Replace(card, "item1.EMAIL", "item2.EMAIL", 1)
	want = strings.Replace(want, "END:VCARD", "item2.X-ABLABEL:Studio\r\nEND:VCARD", 1)
	if patched != want {
		t.Fatalf("shared label or other property changed: %q", patched)
	}

	patched, err = Patch(card, Edit{Details: []Detail{{Line: -1, Kind: "EMAIL", Label: "Studio", Value: "work@example.test"}}})
	if err != nil {
		t.Fatal(err)
	}
	want = strings.Replace(card, "END:VCARD", "item2.X-ABLABEL:Studio\r\nitem2.EMAIL:work@example.test\r\nEND:VCARD", 1)
	if patched != want {
		t.Fatalf("new detail rewrote the existing group: %q", patched)
	}
}

func TestPatchWritesDatesInTheCardsFormat(t *testing.T) {
	v4 := NewCard("fixture")
	v3 := strings.Replace(v4, "VERSION:4.0", "VERSION:3.0", 1)
	for _, test := range []struct {
		name, card, kind, value, want string
	}{
		{"v4 basic date", v4, "BDAY", "1996-04-15", "BDAY:19960415"},
		{"v4 year omitted", v4, "ANNIVERSARY", "--0213", "ANNIVERSARY:--0213"},
		{"v3 extended date", v3, "BDAY", "19960415", "BDAY:1996-04-15"},
		{"v3 anniversary", v3, "ANNIVERSARY", "1996-04-15", "X-ANNIVERSARY:1996-04-15"},
		{"v3 Apple date", v3, "ANNIVERSARY", "19960415", "X-ABDATE:1996-04-15"},
		{"v4 Apple date", v4, "ANNIVERSARY", "19960415", "X-ABDATE:1996-04-15"},
		{"non-leap February 29", v4, "BDAY", "2025-02-29", ""},
		{"untyped text", v4, "BDAY", "First day of spring", ""},
	} {
		t.Run(test.name, func(t *testing.T) {
			otherDate := strings.HasPrefix(test.want, "X-ABDATE:")
			patched, err := Patch(test.card, Edit{Details: []Detail{{Line: -1, Kind: test.kind, Value: test.value, OtherDate: otherDate}}})
			if test.want == "" {
				if err == nil {
					t.Fatalf("accepted %s: %q", test.name, patched)
				}
				return
			}
			if err != nil || !strings.Contains(patched, "\r\n"+test.want+"\r\n") {
				t.Fatalf("expected %s, got %q, error %v", test.want, patched, err)
			}
			_, details := Project(patched)
			if len(details) != 1 || details[0].Kind != test.kind || details[0].OtherDate != otherDate {
				t.Fatalf("expected the saved date to be editable as %s, got %+v", test.kind, details)
			}
		})
	}
}

func TestPatchPreservesTelephoneValueType(t *testing.T) {
	card := strings.Replace(NewCard("fixture"), "END:VCARD", "TEL;VALUE=uri;PREF=1:tel:+15550100\r\nEND:VCARD", 1)
	_, details := Project(card)
	details[0].Value = "+1 555 0123"
	patched, err := Patch(card, Edit{Details: details})
	if err != nil {
		t.Fatal(err)
	}
	if want := strings.Replace(card, "tel:+15550100", "tel:+15550123", 1); patched != want {
		t.Fatalf("phone edit changed its representation: %q", patched)
	}
}

func TestPatchRemovesNativeLabelWithoutRemovingPreference(t *testing.T) {
	card := strings.Replace(strings.Replace(NewCard("fixture"), "VERSION:4.0", "VERSION:3.0", 1), "END:VCARD", "EMAIL;TYPE=HOME,INTERNET,PREF;X-META=value:a@example.test\r\nEND:VCARD", 1)
	_, details := Project(card)
	if details[0].Label != "Home" {
		t.Fatalf("native label = %q, want Home", details[0].Label)
	}
	details[0].Label = ""
	patched, err := Patch(card, Edit{Details: details})
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Replace(card, "TYPE=HOME,INTERNET,PREF", "TYPE=INTERNET,PREF", 1)
	if patched != want {
		t.Fatalf("clearing the label changed metadata: %q", patched)
	}
}

func TestAddsPhoto(t *testing.T) {
	v3 := "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nPHOTO;ENCODING=b;TYPE=PNG:iVBORw0K\r\n Ggo=\r\nEND:VCARD\r\n"
	v4 := "BEGIN:VCARD\nVERSION:4.0\nFN:Ada\nPHOTO:data:image/png;base64,iVBORw0KGgo=\nEND:VCARD\n"
	bare := "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nEND:VCARD\r\n"
	other := strings.Replace(v3, "iVBORw0K", "iVBORw0L", 1)
	uri := strings.Replace(bare, "END:", "PHOTO;VALUE=uri:https://example.test/ada\r\nEND:", 1)
	for _, c := range []struct {
		name          string
		before, after string
		want          bool
	}{
		{"new card with a photo", "", v3, true},
		{"new card without one", "", bare, false},
		{"photo added", bare, v3, true},
		{"photo replaced", v3, other, true},
		{"same photo resent, refolded", v3, strings.Replace(v3, "\r\n Ggo=", "Ggo=", 1), false},
		{"same photo in the other vCard version", v3, v4, false},
		{"same photo URI", uri, uri, false},
		{"photo removed", v3, bare, false},
	} {
		if got := AddsPhoto(c.before, c.after); got != c.want {
			t.Errorf("%s: AddsPhoto = %v, want %v", c.name, got, c.want)
		}
	}
}
