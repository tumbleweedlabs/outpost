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
	hosts     *regexp.Regexp
}

// iCloud answers discovery on caldav.icloud.com and serves each account from
// a numbered partition host such as p42-caldav.icloud.com.
var Presets = map[string]Preset{
	ProviderICloud:   {Name: "iCloud", ServerURL: "https://caldav.icloud.com/", hosts: regexp.MustCompile(`^(caldav|p[0-9]{1,3}-caldav)\.icloud\.com$`)},
	ProviderFastmail: {Name: "Fastmail", ServerURL: "https://caldav.fastmail.com/"},
}

// ScopeFor returns where the credentials for a connection may be sent.
func ScopeFor(provider string, server *url.URL) Scope {
	scope := Scope{Origin: outbound.Origin(server)}
	if preset, ok := Presets[provider]; ok {
		scope.Hosts = preset.hosts
	}
	return scope
}
