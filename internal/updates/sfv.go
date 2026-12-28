package updates

import (
	"fmt"
	"strings"
)

type sfvKind int

const (
	sfvString sfvKind = iota + 1
	sfvBoolTrue
)

type sfvValue struct {
	kind sfvKind
	str  string
}

// parseSFVDict parses a strict subset of RFC 8941 Structured Field Values
// dictionaries needed by Expo Updates Protocol v1:
//   - double-quoted SFV strings (e.g. keyid="main")
//   - bare boolean-true keys (e.g. sig in expo-expect-signature) or explicit ?1
//
// Byte sequences (:base64:), unquoted tokens, parameters, duplicate keys, and
// control characters are strictly rejected.
func parseSFVDict(raw string) (map[string]sfvValue, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, fmt.Errorf("updates: empty SFV dictionary")
	}

	out := make(map[string]sfvValue)
	i := 0
	for i < len(s) {
		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= len(s) {
			return nil, fmt.Errorf("updates: trailing comma in SFV dictionary")
		}

		// Parse RFC 8941 key: ( lcalpha / "*" ) *( lcalpha / DIGIT / "_" / "-" / "." / "*" )
		keyStart := i
		if !isSFVKeyStart(s[i]) {
			return nil, fmt.Errorf("updates: invalid SFV key start %q", s[i])
		}
		i++
		for i < len(s) && isSFVKeyChar(s[i]) {
			i++
		}
		key := s[keyStart:i]
		if _, dup := out[key]; dup {
			return nil, fmt.Errorf("updates: duplicate SFV key %q", key)
		}

		var val sfvValue
		if i < len(s) && s[i] == '=' {
			i++
			if i >= len(s) {
				return nil, fmt.Errorf("updates: missing value for SFV key %q", key)
			}
			switch s[i] {
			case '"':
				str, next, err := parseSFVString(s, i)
				if err != nil {
					return nil, fmt.Errorf("updates: invalid SFV string for %q: %w", key, err)
				}
				val = sfvValue{kind: sfvString, str: str}
				i = next
			case '?':
				if i+1 < len(s) && s[i+1] == '1' {
					val = sfvValue{kind: sfvBoolTrue}
					i += 2
				} else {
					return nil, fmt.Errorf("updates: unsupported boolean value for SFV key %q", key)
				}
			default:
				return nil, fmt.Errorf("updates: unsupported value syntax for SFV key %q (expected quoted string)", key)
			}
		} else {
			val = sfvValue{kind: sfvBoolTrue}
		}
		out[key] = val

		for i < len(s) && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i == len(s) {
			break
		}
		if s[i] != ',' {
			return nil, fmt.Errorf("updates: expected ',' in SFV dictionary, got %q", s[i])
		}
		i++
		if i == len(s) {
			return nil, fmt.Errorf("updates: trailing comma in SFV dictionary")
		}
	}
	return out, nil
}

func parseSFVString(s string, start int) (string, int, error) {
	if start >= len(s) || s[start] != '"' {
		return "", start, fmt.Errorf("expected opening quote")
	}
	var b strings.Builder
	i := start + 1
	for i < len(s) {
		c := s[i]
		if c == '"' {
			return b.String(), i + 1, nil
		}
		if c == '\\' {
			i++
			if i >= len(s) {
				return "", i, fmt.Errorf("unterminated escape")
			}
			esc := s[i]
			if esc != '"' && esc != '\\' {
				return "", i, fmt.Errorf("invalid escape sequence \\%c", esc)
			}
			b.WriteByte(esc)
			i++
			continue
		}
		if c < 0x20 || c > 0x7e {
			return "", i, fmt.Errorf("invalid character 0x%02x in SFV string", c)
		}
		b.WriteByte(c)
		i++
	}
	return "", i, fmt.Errorf("unterminated SFV string")
}

func isSFVKeyStart(c byte) bool {
	return (c >= 'a' && c <= 'z') || c == '*'
}

func isSFVKeyChar(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-' || c == '.' || c == '*'
}

func quoteSFVString(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' || s[i] == '"' {
			b.WriteByte('\\')
		}
		b.WriteByte(s[i])
	}
	b.WriteByte('"')
	return b.String()
}

// ExpectSignature holds validated fields parsed from an expo-expect-signature header.
type ExpectSignature struct {
	KeyID string
	Alg   string
}

// ParseExpectSignature validates an expo-expect-signature SFV dictionary header.
func ParseExpectSignature(raw string) (ExpectSignature, error) {
	dict, err := parseSFVDict(raw)
	if err != nil {
		return ExpectSignature{}, err
	}
	sigVal, ok := dict["sig"]
	if !ok || sigVal.kind != sfvBoolTrue {
		return ExpectSignature{}, fmt.Errorf("updates: expo-expect-signature must declare boolean sig")
	}

	res := ExpectSignature{
		KeyID: DefaultKeyID,
		Alg:   SignatureAlgorithm,
	}
	for k, v := range dict {
		switch k {
		case "sig":
			// validated above
		case "keyid":
			if v.kind != sfvString || v.str == "" {
				return ExpectSignature{}, fmt.Errorf("updates: expo-expect-signature keyid must be a non-empty SFV string")
			}
			res.KeyID = v.str
		case "alg":
			if v.kind != sfvString || v.str == "" {
				return ExpectSignature{}, fmt.Errorf("updates: expo-expect-signature alg must be a non-empty SFV string")
			}
			res.Alg = v.str
		default:
			return ExpectSignature{}, fmt.Errorf("updates: unsupported key %q in expo-expect-signature", k)
		}
	}
	return res, nil
}
