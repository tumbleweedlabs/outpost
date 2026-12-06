package mail

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
)

func TestNormalizeSenderPhotoAddresses(t *testing.T) {
	t.Parallel()

	got, err := normalizeSenderPhotoAddresses([]string{
		"  Alice@Example.COM ",
		"",
		"   ",
		"alice@example.com",
		"Bob+Work@Example.TEST",
		"BOB+work@example.test",
	})
	if err != nil {
		t.Fatalf("normalizeSenderPhotoAddresses: %v", err)
	}
	want := []string{"alice@example.com", "bob+work@example.test"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %q, want %q", got, want)
	}

	// Rejects batches above maxSenderPhotoBatch.
	tooMany := make([]string, maxSenderPhotoBatch+1)
	for i := range tooMany {
		tooMany[i] = "a@example.test"
	}
	if _, err := normalizeSenderPhotoAddresses(tooMany); !errors.Is(err, ErrInvalidSenderPhotoRequest) {
		t.Fatalf("batch cap error = %v, want ErrInvalidSenderPhotoRequest", err)
	}

	// Rejects oversized addresses.
	oversized := strings.Repeat("a", maxSenderPhotoAddressBytes) + "@example.test"
	if _, err := normalizeSenderPhotoAddresses([]string{oversized}); !errors.Is(err, ErrInvalidSenderPhotoRequest) {
		t.Fatalf("oversized address error = %v, want ErrInvalidSenderPhotoRequest", err)
	}
}

func TestNormalizeSenderPhotoMessageIDsAndBIMIHelpers(t *testing.T) {
	t.Parallel()

	// Valid IDs are trimmed and deduplicated while preserving order.
	id1 := id.MustNew(id.PrefixMessage)
	id2 := id.MustNew(id.PrefixMessage)
	got, err := normalizeSenderPhotoMessageIDs([]string{" " + id1 + " ", id2, id1})
	if err != nil {
		t.Fatalf("normalizeSenderPhotoMessageIDs: %v", err)
	}
	if !slices.Equal(got, []string{id1, id2}) {
		t.Fatalf("got %q, want [%s %s]", got, id1, id2)
	}

	// Non-message IDs and blanks fail with ErrMessageNotFound.
	for _, bad := range []string{"", "   ", id.MustNew(id.PrefixMailDraft), "not-an-id"} {
		if _, err := normalizeSenderPhotoMessageIDs([]string{bad}); !errors.Is(err, ErrMessageNotFound) {
			t.Fatalf("bad id %q err = %v, want ErrMessageNotFound", bad, err)
		}
	}

	// Rejects batches above maxSenderPhotoBatch.
	tooMany := make([]string, maxSenderPhotoBatch+1)
	for i := range tooMany {
		tooMany[i] = id1
	}
	if _, err := normalizeSenderPhotoMessageIDs(tooMany); !errors.Is(err, ErrInvalidSenderPhotoRequest) {
		t.Fatalf("batch cap error = %v, want ErrInvalidSenderPhotoRequest", err)
	}

	// bimiLogoURL appends a 16-char fingerprint when available.
	if u := bimiLogoURL(id1, "0123456789abcdef9999"); u != "/api/v1/mail/messages/"+id1+"/bimi-logo?v=0123456789abcdef" {
		t.Fatalf("bimiLogoURL = %q", u)
	}
	if u := bimiLogoURL(id1, ""); u != "/api/v1/mail/messages/"+id1+"/bimi-logo" {
		t.Fatalf("bimiLogoURL empty sha = %q", u)
	}

	// bimiKeyForMessage normalizes domain and defaults empty selector.
	key, ok := bimiKeyForMessage("billing@Brand.Example", "")
	if !ok || key.domain != "brand.example" || key.selector != "default" {
		t.Fatalf("bimiKeyForMessage = (%+v, %v)", key, ok)
	}
	key, ok = bimiKeyForMessage("billing@brand.example", "Promo2026")
	if !ok || key.domain != "brand.example" || key.selector != "promo2026" {
		t.Fatalf("bimiKeyForMessage custom selector = (%+v, %v)", key, ok)
	}
	if _, ok := bimiKeyForMessage("not-an-email", ""); ok {
		t.Fatal("expected invalid sender email to be rejected")
	}
	if _, ok := bimiKeyForMessage("billing@brand.example", "bad.selector"); ok {
		t.Fatal("expected invalid selector to be rejected")
	}
}
