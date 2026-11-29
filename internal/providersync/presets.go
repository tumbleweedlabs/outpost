package providersync

import (
	"net/url"
	"regexp"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// CalDAV providers with guided setup. Generic connections supply their own
// server URL and are scoped to its exact origin.
const (
	ProviderICloud   = "icloud"
	ProviderFastmail = "fastmail"
	ProviderGeneric  = "generic"
)

type Preset struct {
	Name      string
	ServerURL string
	// ContactsURL is where CardDAV discovery starts when the provider serves
	// contacts from another host than calendars.
	ContactsURL string
	hosts       *regexp.Regexp
}

// iCloud answers discovery on caldav.icloud.com and contacts.icloud.com and
// serves each account from numbered partition hosts such as
// p42-caldav.icloud.com and p42-contacts.icloud.com.
var Presets = map[string]Preset{
	ProviderICloud: {Name: "iCloud", ServerURL: "https://caldav.icloud.com/", ContactsURL: "https://contacts.icloud.com/",
		hosts: regexp.MustCompile(`^(caldav|contacts|p[0-9]{1,3}-(caldav|contacts))\.icloud\.com$`)},
	ProviderFastmail: {Name: "Fastmail", ServerURL: "https://caldav.fastmail.com/", ContactsURL: "https://carddav.fastmail.com/",
		hosts: regexp.MustCompile(`^carddav\.fastmail\.com$`)},
}

// ContactsStart returns where CardDAV discovery starts for a connection.
func ContactsStart(provider string, server *url.URL) *url.URL {
	if preset, ok := Presets[provider]; ok && preset.ContactsURL != "" {
		if start, err := url.Parse(preset.ContactsURL); err == nil {
			return start
		}
	}
	return server
}

// ScopeFor returns where the credentials for a connection may be sent.
func ScopeFor(provider string, server *url.URL) Scope {
	if provider == ProviderGoogle {
		return GoogleScope(server)
	}
	scope := Scope{Origin: outbound.Origin(server)}
	if preset, ok := Presets[provider]; ok {
		scope.Hosts = preset.hosts
	}
	return scope
}
