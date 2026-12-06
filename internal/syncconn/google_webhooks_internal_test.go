package syncconn

import "testing"

func TestPublicWebhookHost(t *testing.T) {
	t.Parallel()
	for host, want := range map[string]bool{
		"outpost.example.com":   true,
		"Calendar.Example.ORG.": true,
		"8.8.8.8":               true,
		"2001:4860::8888":       true,
		"localhost":             false,
		"outpost":               false,
		"outpost.local":         false,
		"nas.home.arpa":         false,
		"outpost.internal":      false,
		"box.lan":               false,
		"outpost.test":          false,
		"app.localhost":         false,
		"127.0.0.1":             false,
		"10.0.0.4":              false,
		"192.168.1.20":          false,
		"169.254.1.1":           false,
		"::1":                   false,
		"fd00::1":               false,
		"::ffff:192.168.1.20":   false,
	} {
		if got := publicWebhookHost(host); got != want {
			t.Errorf("publicWebhookHost(%q) = %v, want %v", host, got, want)
		}
	}
}
