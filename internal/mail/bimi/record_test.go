package bimi

import (
	"errors"
	"net"
	"strings"
	"testing"
)

func TestNormalizeDomainAndSelector(t *testing.T) {
	t.Parallel()

	t.Run("valid domains", func(t *testing.T) {
		t.Parallel()
		cases := map[string]string{
			"Example.COM":        "example.com",
			"  mail.example.co.": "mail.example.co",
			"a-1.b-2.org":        "a-1.b-2.org",
		}
		for in, want := range cases {
			got, err := NormalizeDomain(in)
			if err != nil {
				t.Fatalf("NormalizeDomain(%q) unexpected error: %v", in, err)
			}
			if got != want {
				t.Errorf("NormalizeDomain(%q) = %q, want %q", in, got, want)
			}
		}
	})

	t.Run("invalid domains", func(t *testing.T) {
		t.Parallel()
		bad := []string{
			"",
			"   ",
			"localhost",
			"127.0.0.1",
			"::1",
			"-bad.example.com",
			"bad-.example.com",
			"bad..example.com",
			"bad_underscore.example.com",
			"*.example.com",
			strings.Repeat("a", 64) + ".com",
		}
		for _, in := range bad {
			if _, err := NormalizeDomain(in); !errors.Is(err, ErrInvalidDomain) {
				t.Errorf("NormalizeDomain(%q) err = %v, want ErrInvalidDomain", in, err)
			}
		}
	})

	t.Run("selectors", func(t *testing.T) {
		t.Parallel()
		if got, err := NormalizeSelector(""); err != nil || got != DefaultSelector {
			t.Errorf("NormalizeSelector(\"\") = (%q, %v), want (%q, nil)", got, err, DefaultSelector)
		}
		if got, err := NormalizeSelector(" Brand-2026 "); err != nil || got != "brand-2026" {
			t.Errorf("NormalizeSelector(\" Brand-2026 \") = (%q, %v), want (\"brand-2026\", nil)", got, err)
		}
		for _, bad := range []string{"-bad", "bad-", "a.b", "bad_sel", "a/b", strings.Repeat("x", 64)} {
			if _, err := NormalizeSelector(bad); !errors.Is(err, ErrInvalidSelector) {
				t.Errorf("NormalizeSelector(%q) err = %v, want ErrInvalidSelector", bad, err)
			}
		}
	})

	t.Run("org domain and query name", func(t *testing.T) {
		t.Parallel()
		org, differs := OrgDomain("mail.news.example.co.uk")
		if org != "example.co.uk" || !differs {
			t.Errorf("OrgDomain(mail.news.example.co.uk) = (%q, %v), want (example.co.uk, true)", org, differs)
		}
		org, differs = OrgDomain("example.com")
		if org != "example.com" || differs {
			t.Errorf("OrgDomain(example.com) = (%q, %v), want (example.com, false)", org, differs)
		}
		qn, err := QueryName("Example.COM", "")
		if err != nil || qn != "default._bimi.example.com" {
			t.Errorf("QueryName = (%q, %v), want default._bimi.example.com", qn, err)
		}
	})
}

func TestParseRecord(t *testing.T) {
	t.Parallel()

	t.Run("valid full record with unknown tag", func(t *testing.T) {
		t.Parallel()
		rec, err := ParseRecord("v=BIMI1; l=https://assets.example.com/logo.svg; a=https://assets.example.com/vmc.pem; x=ignored;")
		if err != nil {
			t.Fatalf("ParseRecord unexpected error: %v", err)
		}
		if rec.Version != "BIMI1" {
			t.Errorf("Version = %q, want BIMI1", rec.Version)
		}
		if rec.LogoURL != "https://assets.example.com/logo.svg" {
			t.Errorf("LogoURL = %q", rec.LogoURL)
		}
		if rec.AuthorityURL != "https://assets.example.com/vmc.pem" {
			t.Errorf("AuthorityURL = %q", rec.AuthorityURL)
		}
		if rec.Declined {
			t.Errorf("Declined = true, want false")
		}
	})

	t.Run("self-asserted records leave AuthorityURL empty", func(t *testing.T) {
		t.Parallel()
		for _, txt := range []string{
			"v=BIMI1; l=https://assets.example.com/logo.svg;",
			"v=BIMI1; l=https://assets.example.com/logo.svg; a=;",
			"v=BIMI1; l=https://assets.example.com/logo.svg; a=self",
		} {
			rec, err := ParseRecord(txt)
			if err != nil {
				t.Fatalf("ParseRecord(%q) unexpected error: %v", txt, err)
			}
			if rec.AuthorityURL != "" {
				t.Errorf("ParseRecord(%q) AuthorityURL = %q, want empty", txt, rec.AuthorityURL)
			}
			if rec.Declined {
				t.Errorf("ParseRecord(%q) Declined = true, want false", txt)
			}
		}
	})

	t.Run("explicit decline", func(t *testing.T) {
		t.Parallel()
		for _, txt := range []string{
			"v=BIMI1; l=; a=;",
			"v=BIMI1; l=;",
			"v=BIMI1; l=; a=self;",
		} {
			rec, err := ParseRecord(txt)
			if err != nil {
				t.Fatalf("ParseRecord(%q) unexpected error: %v", txt, err)
			}
			if !rec.Declined {
				t.Errorf("ParseRecord(%q) Declined = false, want true", txt)
			}
		}
	})

	t.Run("invalid records rejected", func(t *testing.T) {
		t.Parallel()
		bad := []string{
			"",
			"   ",
			"l=https://example.com/logo.svg; v=BIMI1;",
			"v=BIMI2; l=https://example.com/logo.svg;",
			"v=bimi1; l=https://example.com/logo.svg;",
			"v=BIMI1; l=https://example.com/a.svg; l=https://example.com/b.svg;",
			"v=BIMI1; l=http://example.com/logo.svg; a=https://example.com/vmc.pem;",
			"v=BIMI1; l=https://example.com/logo.svg; a=http://example.com/vmc.pem;",
			"v=BIMI1; l=https://127.0.0.1/logo.svg;",
			"v=BIMI1; l=https://1.1.1.1/logo.svg;",
			"v=BIMI1; l=https://user:pass@example.com/logo.svg;",
			"v=BIMI1; l=https://example.com/logo.svg#frag;",
			"v=BIMI1; l=https://metadata.google.internal/logo.svg;",
			"v=BIMI1; malformed-no-equals;",
			"v=BIMI1;; l=https://example.com/logo.svg;",
		}
		for _, txt := range bad {
			if _, err := ParseRecord(txt); !errors.Is(err, ErrInvalidRecord) {
				t.Errorf("ParseRecord(%q) err = %v, want ErrInvalidRecord", txt, err)
			}
		}
	})
}

func TestLookupRecord(t *testing.T) {
	t.Parallel()

	t.Run("direct lookup ignores non-BIMI TXT records", func(t *testing.T) {
		t.Parallel()
		dns := newFakeDNS(map[string][]string{
			"default._bimi.example.com": {
				"google-site-verification=abc",
				"v=BIMI1; l=https://cdn.example.com/logo.svg; a=https://cdn.example.com/vmc.pem",
			},
		})
		rec, recDomain, err := LookupRecord(t.Context(), dns, "example.com", "")
		if err != nil {
			t.Fatalf("LookupRecord error: %v", err)
		}
		if recDomain != "example.com" {
			t.Errorf("recDomain = %q, want example.com", recDomain)
		}
		if rec.LogoURL != "https://cdn.example.com/logo.svg" || rec.AuthorityURL != "https://cdn.example.com/vmc.pem" {
			t.Errorf("unexpected record: %+v", rec)
		}
	})

	t.Run("multiple BIMI records at same node rejected", func(t *testing.T) {
		t.Parallel()
		dns := newFakeDNS(map[string][]string{
			"default._bimi.example.com": {
				"v=BIMI1; l=https://cdn.example.com/1.svg; a=https://cdn.example.com/1.pem",
				"v=BIMI1; l=https://cdn.example.com/2.svg; a=https://cdn.example.com/2.pem",
			},
		})
		if _, _, err := LookupRecord(t.Context(), dns, "example.com", ""); !errors.Is(err, ErrMultipleRecords) {
			t.Fatalf("err = %v, want ErrMultipleRecords", err)
		}
	})

	t.Run("subdomain falls back to organizational domain with same selector", func(t *testing.T) {
		t.Parallel()
		dns := newFakeDNS(map[string][]string{
			"default._bimi.example.com": {
				"v=BIMI1; l=https://cdn.example.com/logo.svg; a=https://cdn.example.com/vmc.pem",
			},
		})
		rec, recDomain, err := LookupRecord(t.Context(), dns, "mail.example.com", "default")
		if err != nil {
			t.Fatalf("LookupRecord error: %v", err)
		}
		if recDomain != "example.com" {
			t.Errorf("recDomain = %q, want example.com", recDomain)
		}
		if rec.AuthorityURL != "https://cdn.example.com/vmc.pem" {
			t.Errorf("AuthorityURL = %q", rec.AuthorityURL)
		}
	})

	t.Run("custom selector falls back to org domain with same selector, not default", func(t *testing.T) {
		t.Parallel()
		dns := newFakeDNS(map[string][]string{
			"default._bimi.example.com": {
				"v=BIMI1; l=https://cdn.example.com/default.svg; a=https://cdn.example.com/default.pem",
			},
		})
		if _, _, err := LookupRecord(t.Context(), dns, "mail.example.com", "brand2"); !errors.Is(err, ErrNoRecord) {
			t.Fatalf("err = %v, want ErrNoRecord", err)
		}

		dns.records["brand2._bimi.example.com"] = []string{
			"v=BIMI1; l=https://cdn.example.com/brand2.svg; a=https://cdn.example.com/brand2.pem",
		}
		rec, recDomain, err := LookupRecord(t.Context(), dns, "mail.example.com", "brand2")
		if err != nil {
			t.Fatalf("LookupRecord error: %v", err)
		}
		if recDomain != "example.com" || rec.LogoURL != "https://cdn.example.com/brand2.svg" {
			t.Errorf("got (%q, %+v)", recDomain, rec)
		}
	})

	t.Run("subdomain explicit decline overrides org domain record", func(t *testing.T) {
		t.Parallel()
		dns := newFakeDNS(map[string][]string{
			"default._bimi.sub.example.com": {"v=BIMI1; l=; a=;"},
			"default._bimi.example.com": {
				"v=BIMI1; l=https://cdn.example.com/logo.svg; a=https://cdn.example.com/vmc.pem",
			},
		})
		rec, recDomain, err := LookupRecord(t.Context(), dns, "sub.example.com", "")
		if err != nil {
			t.Fatalf("LookupRecord error: %v", err)
		}
		if !rec.Declined || recDomain != "sub.example.com" {
			t.Errorf("got declined=%v recDomain=%q, want true sub.example.com", rec.Declined, recDomain)
		}
	})

	t.Run("transient DNS error is returned without fallback", func(t *testing.T) {
		t.Parallel()
		dns := newFakeDNS(nil)
		dns.errs["default._bimi.sub.example.com"] = &net.DNSError{Err: "server misbehaving", IsTemporary: true}
		_, _, err := LookupRecord(t.Context(), dns, "sub.example.com", "")
		if err == nil || errors.Is(err, ErrNoRecord) {
			t.Fatalf("err = %v, want transient DNS error", err)
		}
		if dns.calls.Load() != 1 {
			t.Errorf("dns calls = %d, want 1", dns.calls.Load())
		}
	})
}
