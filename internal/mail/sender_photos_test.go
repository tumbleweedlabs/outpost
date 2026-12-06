package mail

import (
	"errors"
	"slices"
	"strings"
	"testing"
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
