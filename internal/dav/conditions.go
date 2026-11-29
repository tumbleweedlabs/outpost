package dav

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// State describes the strong ETag and synchronization token for a resource.
type State struct {
	ETag, SyncToken string
}

var ErrInvalidIf = errors.New("invalid DAV If header")

var ifCondition = regexp.MustCompile(`^(Not[ \t]*)?(?:\[(W/)?"([^"[:space:][:cntrl:]]*)"\]|<([^<>[:space:]]+)>)`)
var resourceTag = regexp.MustCompile(`^<([^<>[:space:]]+)>`)

// EvaluateIf evaluates RFC 4918 lists and reports whether a passing list also
// explicitly validated the request resource's strong ETag. Untagged lists use
// the request resource. The resolver identifies equivalent tagged references.
func EvaluateIf(value string, resolve func(string) (State, bool, error)) (passed, validated bool, err error) {
	value = trimIfSpace(value)
	tagged := strings.HasPrefix(value, "<")
	if value == "" {
		return false, false, ErrInvalidIf
	}
	for value != "" {
		tag := ""
		if tagged {
			match := resourceTag.FindStringSubmatch(value)
			if match == nil {
				return false, false, ErrInvalidIf
			}
			tag, value = match[1], trimIfSpace(value[len(match[0]):])
		}
		state, target, err := resolve(tag)
		if err != nil {
			return false, false, fmt.Errorf("resolve DAV If resource: %w", err)
		}
		if !strings.HasPrefix(value, "(") {
			return false, false, ErrInvalidIf
		}
		for strings.HasPrefix(value, "(") {
			value = trimIfSpace(value[1:])
			listMatch, listValidator := true, false
			conditions := 0
			for !strings.HasPrefix(value, ")") {
				m := ifCondition.FindStringSubmatch(value)
				if m == nil {
					return false, false, ErrInvalidIf
				}
				value = trimIfSpace(value[len(m[0]):])
				negated := m[1] != ""
				matches := false
				if m[4] != "" {
					matches = m[4] == state.SyncToken
				} else if m[2] == "" {
					matches = `"`+m[3]+`"` == state.ETag
					listValidator = listValidator || (target && matches && !negated)
				}
				listMatch = listMatch && (matches != negated)
				conditions++
			}
			if conditions == 0 {
				return false, false, ErrInvalidIf
			}
			passed = passed || listMatch
			validated = validated || (listMatch && listValidator)
			value = trimIfSpace(value[1:])
		}
		if !tagged && value != "" {
			return false, false, ErrInvalidIf
		}
	}
	return passed, validated, nil
}

func trimIfSpace(value string) string {
	return strings.TrimLeft(value, " \t")
}
