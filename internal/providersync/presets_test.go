package providersync

import (
	"net/url"
	"testing"
)

func TestCredentialScope(t *testing.T) {
	icloud := ScopeFor(ProviderICloud, mustURL(t, Presets[ProviderICloud].ServerURL))
	fastmail := ScopeFor(ProviderFastmail, mustURL(t, Presets[ProviderFastmail].ServerURL))
	generic := ScopeFor(ProviderGeneric, mustURL(t, "https://dav.example.com:8443/remote.php/dav/"))
	for _, tc := range []struct {
		scope Scope
		raw   string
		want  bool
	}{
		{icloud, "https://caldav.icloud.com/123/principal/", true},
		{icloud, "https://p42-caldav.icloud.com/123/calendars/home/", true},
		{icloud, "http://p42-caldav.icloud.com/123/calendars/home/", false},
		{icloud, "https://p42-caldav.icloud.com:8443/", false},
		{icloud, "https://p42-caldav.icloud.com.evil.example/", false},
		{icloud, "https://contacts.icloud.com/", true},
		{icloud, "https://p42-contacts.icloud.com/123/carddavhome/", true},
		{icloud, "https://p42-contacts.icloud.com.evil.example/", false},
		{icloud, "https://www.icloud.com/", false},
		{fastmail, "https://carddav.fastmail.com/dav/addressbooks/user/", true},
		{fastmail, "https://www.fastmail.com/", false},
		{generic, "https://dav.example.com:8443/calendars/jane/", true},
		{generic, "https://dav.example.com/calendars/jane/", false},
		{generic, "http://dav.example.com:8443/calendars/jane/", false},
		{generic, "https://other.example.com:8443/", false},
	} {
		if got := tc.scope.Allows(mustURL(t, tc.raw)); got != tc.want {
			t.Errorf("Allows(%s) = %v, want %v", tc.raw, got, tc.want)
		}
	}
}

func mustURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u
}
