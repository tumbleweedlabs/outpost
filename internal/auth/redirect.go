package auth

import (
	"fmt"
	"net/url"
	"strings"
)

// ValidateNextRedirect enforces strict server-side same-origin relative path
// validation for ?next= redirect targets.
//
// Empty input defaults to "/". Any protocol-relative URL ("//..."), scheme-prefixed
// URL ("http://...", "https://...", "javascript:..."), backslash ("/\evil.com"),
// control character, or leading/trailing whitespace bypass is rejected.
func ValidateNextRedirect(raw string) (string, error) {
	if raw == "" {
		return "/", nil
	}
	if strings.TrimSpace(raw) != raw {
		return "", fmt.Errorf("%w: redirect target must not contain leading or trailing whitespace", ErrInvalidRedirect)
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", fmt.Errorf("%w: redirect target contains control characters", ErrInvalidRedirect)
		}
	}
	if !strings.HasPrefix(raw, "/") {
		return "", fmt.Errorf("%w: redirect target must be a relative path starting with '/'", ErrInvalidRedirect)
	}
	if strings.HasPrefix(raw, "//") {
		return "", fmt.Errorf("%w: protocol-relative redirect targets are not allowed", ErrInvalidRedirect)
	}
	if strings.ContainsRune(raw, '\\') {
		return "", fmt.Errorf("%w: redirect target must not contain backslashes", ErrInvalidRedirect)
	}

	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("%w: invalid redirect URL", ErrInvalidRedirect)
	}
	if u.Scheme != "" || u.Host != "" || u.User != nil || u.Opaque != "" {
		return "", fmt.Errorf("%w: absolute redirect targets are not allowed", ErrInvalidRedirect)
	}
	if !strings.HasPrefix(u.Path, "/") || strings.HasPrefix(u.Path, "//") {
		return "", fmt.Errorf("%w: redirect target must resolve to a same-origin path", ErrInvalidRedirect)
	}
	return raw, nil
}
