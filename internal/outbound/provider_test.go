package outbound

import (
	"context"
	"errors"
	"net/netip"
	"testing"
)

func TestURLNormalizesAndRejects(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{
		"https://Calendar.Example.COM./feed.ics?k=v": "https://calendar.example.com/feed.ics?k=v",
		"http://calendar.example.com:80/a":           "http://calendar.example.com/a",
		"https://calendar.example.com:8443/a":        "https://calendar.example.com:8443/a",
		"https://[2606:4700::1111]:443/a":            "https://[2606:4700::1111]/a",
	} {
		got, err := URL(raw)
		if err != nil || got.String() != want {
			t.Errorf("URL(%q) = %v, %v; want %q", raw, got, err, want)
		}
	}
	for raw, want := range map[string]error{
		"ftp://calendar.example.com/feed":         ErrURL,
		"https://user:pass@calendar.example.com/": ErrURL,
		"https://calendar.example.com/feed#frag":  ErrURL,
		"https://calendar.example.com:0/feed":     ErrURL,
		"webcal://calendar.example.com/feed":      ErrURL,
		"http://localhost/feed":                   ErrDestination,
		"http://printer.localhost/feed":           ErrDestination,
		"http://metadata.google.internal/":        ErrDestination,
		"http://127.0.0.1/feed":                   ErrDestination,
		"http://[::1]/feed":                       ErrDestination,
		"http://10.0.0.5/feed":                    ErrDestination,
		"http://[fe80::1%25eth0]/feed":            ErrDestination,
		"http://100.64.0.1/feed":                  ErrDestination,
		"http://100.100.100.200/feed":             ErrDestination,
		"http://[64:ff9b::7f00:1]/feed":           ErrDestination,
	} {
		if _, err := URL(raw); !errors.Is(err, want) {
			t.Errorf("URL(%q) error = %v, want %v", raw, err, want)
		}
	}
}

func TestPrivateOriginsNeedExactNamedOrigins(t *testing.T) {
	t.Parallel()
	if got, err := PrivateOrigin("https://NAS.lan.example:5232/"); err != nil || got != "https://nas.lan.example:5232" {
		t.Fatalf("PrivateOrigin = %q, %v", got, err)
	}
	for _, raw := range []string{"https://192.168.1.2/", "https://nas.lan.example/calendars", "https://nas.lan.example/?x=1"} {
		if _, err := PrivateOrigin(raw); err == nil {
			t.Errorf("PrivateOrigin(%q) accepted a non-origin", raw)
		}
	}
}

func TestAddressesVetEveryDNSAnswer(t *testing.T) {
	t.Parallel()
	answers := map[string][]string{
		"public.example.":   {"93.184.216.34", "2606:4700::1111"},
		"nas.example.":      {"192.168.1.20"},
		"mixed.example.":    {"93.184.216.34", "10.0.0.1"},
		"rebind.example.":   {"169.254.169.254"},
		"metadata.example.": {"100.100.100.200"},
		"carrier.example.":  {"100.64.0.10"},
	}
	policy := Policy{
		PrivateOrigins: []string{"https://nas.example", "https://rebind.example", "https://carrier.example", "https://metadata.example"},
		Network: Network{LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
			var out []netip.Addr
			for _, ip := range answers[host] {
				out = append(out, netip.MustParseAddr(ip))
			}
			return out, nil
		}},
	}
	for raw, allowed := range map[string]bool{
		"https://public.example/feed":      true,
		"https://nas.example/feed":         true,
		"http://nas.example/feed":          false, // The approval names the HTTPS origin only.
		"https://nas.example:8443/feed":    false,
		"https://mixed.example/feed":       false,
		"https://rebind.example/feed":      false, // Approval never unlocks link-local metadata.
		"https://carrier.example/feed":     true,  // Tailscale and other CGNAT hosts.
		"https://metadata.example/feed":    false, // A cloud metadata address inside CGNAT.
		"https://unresolvable.example/abc": false,
	} {
		u, err := URL(raw)
		if err != nil {
			t.Fatal(err)
		}
		_, err = policy.addresses(t.Context(), u)
		if (err == nil) != allowed {
			t.Errorf("addresses(%q) error = %v, want allowed=%t", raw, err, allowed)
		}
	}
}

func TestFeedURLAcceptsWebcalLinks(t *testing.T) {
	t.Parallel()
	for raw, want := range map[string]string{
		"webcal://calendar.example.com/feed.ics":  "https://calendar.example.com/feed.ics",
		"WEBCALS://calendar.example.com/feed.ics": "https://calendar.example.com/feed.ics",
		"http://calendar.example.com/feed.ics":    "http://calendar.example.com/feed.ics",
	} {
		got, err := FeedURL(raw)
		if err != nil || got.String() != want {
			t.Errorf("FeedURL(%q) = %v, %v; want %q", raw, got, err, want)
		}
	}
	if _, err := FeedURL("webcal://127.0.0.1/feed"); !errors.Is(err, ErrDestination) {
		t.Errorf("FeedURL accepted loopback: %v", err)
	}
}
