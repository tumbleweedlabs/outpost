package bimi

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"

	"golang.org/x/net/publicsuffix"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// DefaultSelector is the BIMI DNS selector used when a message does not
// specify one via BIMI-Selector / Authentication-Results.
const DefaultSelector = "default"

var (
	// ErrInvalidDomain means the sender domain is empty or not a valid DNS name.
	ErrInvalidDomain = errors.New("bimi: invalid sender domain")
	// ErrInvalidSelector means the BIMI selector is not a valid DNS label.
	ErrInvalidSelector = errors.New("bimi: invalid selector")
	// ErrNoRecord means no BIMI DNS TXT record was found for the domain.
	ErrNoRecord = errors.New("bimi: no BIMI DNS record found")
	// ErrMultipleRecords means more than one v=BIMI1 TXT record was published
	// at the same DNS name, which the BIMI specification forbids.
	ErrMultipleRecords = errors.New("bimi: multiple BIMI DNS records published")
	// ErrInvalidRecord means the BIMI DNS TXT record is syntactically invalid
	// or contains disallowed URLs.
	ErrInvalidRecord = errors.New("bimi: invalid BIMI DNS record")
	// ErrDeclined means the domain published an explicit opt-out record
	// (v=BIMI1; l=; a=;).
	ErrDeclined = errors.New("bimi: domain explicitly declined BIMI")
	// ErrNoAuthority means the BIMI record does not name an HTTPS VMC/CMC
	// certificate URL in its a= tag. Outpost refuses self-asserted logos.
	ErrNoAuthority = errors.New("bimi: record has no authority evidence certificate URL")
	// ErrNoLogo means the BIMI record has no HTTPS logo URL in its l= tag.
	ErrNoLogo = errors.New("bimi: record has no logo URL")
)

// Record is a parsed BIMI DNS TXT assertion record (v=BIMI1; ...).
type Record struct {
	Version      string
	LogoURL      string
	AuthorityURL string
	// Declined is true when the domain published an explicit opt-out record
	// with empty l= and no authority certificate URL.
	Declined bool
}

// TXTResolver looks up DNS TXT records. *net.Resolver implements this.
type TXTResolver interface {
	LookupTXT(ctx context.Context, name string) ([]string, error)
}

// NormalizeDomain trims whitespace and trailing dots, lowercases, and checks
// that raw is a valid multi-label DNS domain name (not an IP literal or
// reserved local name).
func NormalizeDomain(raw string) (string, error) {
	d := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
	if d == "" || len(d) > 253 {
		return "", ErrInvalidDomain
	}
	if _, err := netip.ParseAddr(d); err == nil {
		return "", ErrInvalidDomain
	}
	labels := strings.Split(d, ".")
	if len(labels) < 2 {
		return "", ErrInvalidDomain
	}
	for _, label := range labels {
		if !isDNSLabel(label) {
			return "", ErrInvalidDomain
		}
	}
	return d, nil
}

// NormalizeSelector validates and lowercases a BIMI DNS selector label. An
// empty selector normalizes to DefaultSelector ("default").
func NormalizeSelector(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return DefaultSelector, nil
	}
	if !isDNSLabel(s) {
		return "", ErrInvalidSelector
	}
	return s, nil
}

func isDNSLabel(s string) bool {
	if len(s) == 0 || len(s) > 63 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '-' {
			return false
		}
		if c == '-' && (i == 0 || i == len(s)-1) {
			return false
		}
	}
	return true
}

// OrgDomain returns the organizational domain (eTLD+1) for domain and reports
// whether it differs from domain.
func OrgDomain(domain string) (string, bool) {
	norm, err := NormalizeDomain(domain)
	if err != nil {
		return "", false
	}
	etld1, err := publicsuffix.EffectiveTLDPlusOne(norm)
	if err != nil || etld1 == "" || etld1 == norm {
		return norm, false
	}
	return etld1, true
}

// QueryName builds the BIMI DNS TXT query name: <selector>._bimi.<domain>.
func QueryName(domain, selector string) (string, error) {
	d, err := NormalizeDomain(domain)
	if err != nil {
		return "", err
	}
	s, err := NormalizeSelector(selector)
	if err != nil {
		return "", err
	}
	return s + "._bimi." + d, nil
}

// ParseRecord parses a single BIMI DNS TXT record according to
// draft-ietf-bimi-bimi tag-value syntax.
//
// Rules enforced:
//   - v=BIMI1 must be the first tag (case-sensitive value "BIMI1").
//   - Duplicate tag names are rejected.
//   - Non-empty l= must be a clean https:// URL permitted by outbound.URL.
//   - Non-empty a= (other than "self") must be a clean https:// URL permitted
//     by outbound.URL. "a=self" is treated as empty AuthorityURL (self-asserted).
//   - Unknown tags are ignored per spec, provided they have valid tag=value form.
func ParseRecord(txt string) (Record, error) {
	raw := strings.TrimSpace(txt)
	if raw == "" {
		return Record{}, fmt.Errorf("%w: empty record", ErrInvalidRecord)
	}

	parts := strings.Split(raw, ";")
	seen := make(map[string]bool, len(parts))
	var rec Record
	firstTag := true
	hasL := false
	hasA := false

	for i, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			// A single trailing semicolon after the last tag is allowed.
			if i == len(parts)-1 && !firstTag {
				continue
			}
			return Record{}, fmt.Errorf("%w: empty tag segment", ErrInvalidRecord)
		}
		eq := strings.IndexByte(trimmed, '=')
		if eq <= 0 {
			return Record{}, fmt.Errorf("%w: malformed tag %q", ErrInvalidRecord, trimmed)
		}
		tag := strings.TrimSpace(trimmed[:eq])
		val := strings.TrimSpace(trimmed[eq+1:])
		if !isValidTagName(tag) {
			return Record{}, fmt.Errorf("%w: invalid tag name %q", ErrInvalidRecord, tag)
		}
		if seen[tag] {
			return Record{}, fmt.Errorf("%w: duplicate tag %q", ErrInvalidRecord, tag)
		}
		seen[tag] = true

		if firstTag {
			firstTag = false
			if tag != "v" || val != "BIMI1" {
				return Record{}, fmt.Errorf("%w: first tag must be v=BIMI1", ErrInvalidRecord)
			}
			rec.Version = val
			continue
		}

		switch tag {
		case "l":
			hasL = true
			if val != "" {
				clean, err := validateHTTPSURL(val)
				if err != nil {
					return Record{}, fmt.Errorf("%w: invalid l= URL: %v", ErrInvalidRecord, err)
				}
				rec.LogoURL = clean
			}
		case "a":
			hasA = true
			if val != "" && !strings.EqualFold(val, "self") {
				clean, err := validateHTTPSURL(val)
				if err != nil {
					return Record{}, fmt.Errorf("%w: invalid a= URL: %v", ErrInvalidRecord, err)
				}
				rec.AuthorityURL = clean
			}
		default:
			// Per draft-ietf-bimi-bimi, unknown tags are ignored.
		}
	}

	if rec.Version != "BIMI1" {
		return Record{}, fmt.Errorf("%w: missing v=BIMI1", ErrInvalidRecord)
	}
	if hasL && rec.LogoURL == "" && (!hasA || rec.AuthorityURL == "") {
		rec.Declined = true
	}
	return rec, nil
}

func isValidTagName(tag string) bool {
	if len(tag) == 0 || len(tag) > 32 {
		return false
	}
	for i := 0; i < len(tag); i++ {
		c := tag[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

// validateHTTPSURL ensures raw is a clean https:// URL accepted by Outpost's
// outbound policy (no http://, no credentials, no fragment, no private/reserved
// IP literal or local hostname).
func validateHTTPSURL(raw string) (string, error) {
	if len(raw) > MaxURLBytes {
		return "", errors.New("URL exceeds maximum length")
	}
	u, err := outbound.URL(raw)
	if err != nil {
		return "", err
	}
	if u.Scheme != "https" {
		return "", errors.New("BIMI URLs must use https")
	}
	// Reject raw IP literals for BIMI URLs; valid BIMI assets are hosted on DNS names.
	if _, err := netip.ParseAddr(u.Hostname()); err == nil {
		return "", errors.New("BIMI URLs must use a DNS hostname")
	}
	// Ensure re-parsing produces the identical URL without surprises.
	if _, err := url.Parse(u.String()); err != nil {
		return "", err
	}
	return u.String(), nil
}

// LookupRecord queries DNS for the BIMI assertion record of (domain, selector),
// falling back to the organizational domain when domain is a subdomain and no
// record exists at the author domain. It returns the parsed record and the
// domain from which the record was retrieved (author domain or org domain).
func LookupRecord(ctx context.Context, resolver TXTResolver, domain, selector string) (Record, string, error) {
	normDomain, err := NormalizeDomain(domain)
	if err != nil {
		return Record{}, "", err
	}
	normSel, err := NormalizeSelector(selector)
	if err != nil {
		return Record{}, "", err
	}
	if resolver == nil {
		resolver = net.DefaultResolver
	}

	rec, found, err := lookupAtDomain(ctx, resolver, normDomain, normSel)
	if err != nil {
		return Record{}, "", err
	}
	if found {
		return rec, normDomain, nil
	}

	// Organizational domain fallback per draft-ietf-bimi-bimi: if the author
	// domain is a subdomain with no BIMI record for the requested selector,
	// query the organizational domain using the same selector.
	if org, differs := OrgDomain(normDomain); differs {
		rec, found, err = lookupAtDomain(ctx, resolver, org, normSel)
		if err != nil {
			return Record{}, "", err
		}
		if found {
			return rec, org, nil
		}
	}

	return Record{}, "", ErrNoRecord
}

func lookupAtDomain(ctx context.Context, resolver TXTResolver, domain, selector string) (Record, bool, error) {
	qname := selector + "._bimi." + domain
	txts, err := resolver.LookupTXT(ctx, qname)
	if err != nil {
		var dnsErr *net.DNSError
		if errors.As(err, &dnsErr) && dnsErr.IsNotFound {
			return Record{}, false, nil
		}
		if errors.Is(err, ErrNoRecord) {
			return Record{}, false, nil
		}
		return Record{}, false, err
	}

	var matches []string
	for _, txt := range txts {
		if isBIMICandidate(txt) {
			matches = append(matches, txt)
		}
	}
	if len(matches) == 0 {
		return Record{}, false, nil
	}
	if len(matches) > 1 {
		return Record{}, false, ErrMultipleRecords
	}
	rec, err := ParseRecord(matches[0])
	if err != nil {
		return Record{}, false, err
	}
	return rec, true, nil
}

// isBIMICandidate reports whether a TXT record starts with a v=BIMI1 version
// tag (allowing optional whitespace around '=' and ';'). Non-BIMI TXT records
// at the same node are ignored per spec.
func isBIMICandidate(txt string) bool {
	s := strings.TrimSpace(txt)
	if s == "" {
		return false
	}
	first := s
	if idx := strings.IndexByte(s, ';'); idx >= 0 {
		first = s[:idx]
	}
	eq := strings.IndexByte(first, '=')
	if eq <= 0 {
		return false
	}
	tag := strings.TrimSpace(first[:eq])
	val := strings.TrimSpace(first[eq+1:])
	return tag == "v" && val == "BIMI1"
}
