package webpush

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const MaxDeviceLabelRunes = 128

type uaRule struct {
	pattern *regexp.Regexp
	name    string
}

var browserRules = []uaRule{
	{regexp.MustCompile(`\bEdg(e|A|iOS)?/`), "Edge"},
	{regexp.MustCompile(`\b(OPR|Opera)/`), "Opera"},
	{regexp.MustCompile(`\bVivaldi/`), "Vivaldi"},
	{regexp.MustCompile(`\bSamsungBrowser/`), "Samsung Internet"},
	{regexp.MustCompile(`\b(Firefox|FxiOS)/`), "Firefox"},
	{regexp.MustCompile(`\b(HeadlessChrome|Chrome|Chromium|CriOS)/`), "Chrome"},
	{regexp.MustCompile(`\bVersion/[\d.]+.*Safari/`), "Safari"},
}

var systemRules = []uaRule{
	{regexp.MustCompile(`\biPhone\b`), "iPhone"},
	{regexp.MustCompile(`\biPad\b`), "iPad"},
	{regexp.MustCompile(`\bAndroid\b`), "Android"},
	{regexp.MustCompile(`\bCrOS\b`), "ChromeOS"},
	{regexp.MustCompile(`\bWindows\b`), "Windows"},
	{regexp.MustCompile(`\bMac OS X\b|\bMacintosh\b`), "Mac"},
	{regexp.MustCompile(`\bLinux\b`), "Linux"},
}

// DeviceLabel returns a clean, human-readable browser label, falling back to
// deriving one from userAgent when explicit is empty.
func DeviceLabel(explicit, userAgent string) string {
	label := sanitizeLabel(explicit)
	if label != "" {
		return label
	}
	ua := strings.TrimSpace(userAgent)
	if ua == "" {
		return "Web browser"
	}
	var browser, system string
	for _, r := range browserRules {
		if r.pattern.MatchString(ua) {
			browser = r.name
			break
		}
	}
	for _, r := range systemRules {
		if r.pattern.MatchString(ua) {
			system = r.name
			break
		}
	}
	if browser != "" && system != "" {
		return browser + " on " + system
	}
	if browser != "" {
		return browser
	}
	if system != "" {
		return system
	}
	return "Web browser"
}

func sanitizeLabel(raw string) string {
	s := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, raw)
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) <= MaxDeviceLabelRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:MaxDeviceLabelRunes])
}
