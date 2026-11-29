package httpapi

import (
	"net/url"
	"testing"
	"time"

	"golang.org/x/oauth2"
)

// TestCredentialFromTokenTimesExpiryOnClock checks a token's lifetime is
// timed on the Instance clock, whichever way the provider encoded it.
func TestCredentialFromTokenTimesExpiryOnClock(t *testing.T) {
	now := time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC)
	wall := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		token *oauth2.Token
		want  time.Time
	}{
		"json":           {&oauth2.Token{AccessToken: "a", Expiry: wall, ExpiresIn: 3600}, now.Add(time.Hour)},
		"form":           {(&oauth2.Token{AccessToken: "a", Expiry: wall}).WithExtra(url.Values{"expires_in": {"600"}}), now.Add(10 * time.Minute)},
		"no lifetime":    {&oauth2.Token{AccessToken: "a"}, time.Time{}},
		"negative":       {&oauth2.Token{AccessToken: "a", Expiry: wall, ExpiresIn: -5}, wall},
		"unparsed extra": {(&oauth2.Token{AccessToken: "a", Expiry: wall}).WithExtra(url.Values{"expires_in": {"soon"}}), wall},
	} {
		if got := credentialFromToken(tc.token, nil, now).Expiry; !got.Equal(tc.want) {
			t.Errorf("%s: expiry %v, want %v", name, got, tc.want)
		}
	}
}
