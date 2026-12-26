package calendar

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxTitleLocationInputRunes  = 512
	maxTitleLocationResultRunes = 120
	maxTitleLocationTokens      = 10
)

type titleLocationPrep int

const (
	prepAtSymbol titleLocationPrep = iota + 1
	prepAt
	prepNear
	prepIn
)

type titleLocationCandidate struct {
	prep     titleLocationPrep
	priority int // lower is higher priority
	pos      int
	value    string
}

var (
	reSubjectReplyPrefix = regexp.MustCompile(`(?i)^(?:(?:re|fwd|fw|aw|sv)\s*:\s*)+`)
	reEmailLike          = regexp.MustCompile(`(?i)[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}`)
	reURLScheme          = regexp.MustCompile(`(?i)\b(?:https?|ftp|mailto|tel|webcal)://`)
	reWWWPrefix          = regexp.MustCompile(`(?i)^www\.[a-z0-9\-]+\.[a-z]{2,}`)
	reBareDomain         = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)*\.(?:com|org|net|edu|gov|io|co|app|dev|ai|us|uk|ca|de|fr|jp|au|me|tv|ly|gg|sh|xyz|info|biz|test|local)(?:[/?#].*)?$`)
	reClockTimeStart     = regexp.MustCompile(`(?i)^(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*(?:a\.?m\.?|p\.?m\.?))?(?:\s*[-–—]\s*(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?)?|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?|o'?clock)|(?:[1-9]|1[0-2])\s*[-–—]\s*(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight)(?:\b|$|[\s,.;:!?)\]])`)
	reBareHourOnly       = regexp.MustCompile(`^(?:[01]?\d|2[0-3])(?:\s*[-–—]\s*(?:[01]?\d|2[0-3]))?$`)
	rePureNumberOrMetric = regexp.MustCompile(`(?i)^(?:[$€£¥]\s*\d[\d,.]*|\d[\d,.]*\s*(?:%|px|ms|s|sec|secs|min|mins|hr|hrs|mb|gb|tb|kb|fps|hz|khz|mhz|ghz|mph|kph|km|kg|lb|lbs|oz|ft|in|cm|mm|x|k|m|b)?)$`)
	reNumericDateStart   = regexp.MustCompile(`(?i)^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?|\d{1,2}(?:st|nd|rd|th)(?:\s*$|\s+of\b|\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b))`)
	reDurationStart      = regexp.MustCompile(`(?i)^(?:an?|\d+)\s+(?:second|seconds|sec|secs|minute|minutes|min|mins|hour|hours|hr|hrs|day|days|week|weeks|month|months|year|years)\b`)
	reQuarterOnly        = regexp.MustCompile(`(?i)^q[1-4](?:\s+\d{4})?$`)
	rePhoneOnly          = regexp.MustCompile(`^[+]?[\d\s().\-]{7,}$`)

	// Trailing clause boundaries stripped from extracted place candidates.
	reTrailingAtTime      = regexp.MustCompile(`(?i)\s+(?:at|@)\s+(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*(?:a\.?m\.?|p\.?m\.?))?|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?|o'?clock)|(?:[1-9]|1[0-2])(?:\s*[-–—]\s*(?:[1-9]|1[0-2]))?(?:\s*(?:a\.?m\.?|p\.?m\.?))?(?:\s|$)|noon\b|midnight\b).*$`)
	reTrailingFromTime    = regexp.MustCompile(`(?i)\s+(?:from|between)\s+(?:\d{1,2}(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?)\s*(?:[-–—]|to|and)\s*\d{1,2}(?::[0-5]\d)?(?:\s*(?:a\.?m\.?|p\.?m\.?))?.*$`)
	reTrailingOnDate      = regexp.MustCompile(`(?i)\s+on\s+(?:monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?)\b.*$`)
	reTrailingRelDay      = regexp.MustCompile(`(?i)(?:,\s*|\s+)(?:(?:this|next)\s+(?:monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun|week|weekend|month)|today|tomorrow|tonight)\b.*$`)
	reTrailingBareTime    = regexp.MustCompile(`(?i)(?:,\s*|\s+)(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*(?:a\.?m\.?|p\.?m\.?))?(?:\s*[-–—]\s*(?:[01]?\d|2[0-3])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)?)?|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|(?:[1-9]|1[0-2])\s*[-–—]\s*(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?))(?:\s+(?:(?:UTC|GMT)[+-]\d{1,2}(?::\d{2})?|[A-Z]{2,4}))?\s*$`)
	reTrailingCommaDay    = regexp.MustCompile(`(?i),\s*(?:monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2})\b.*$`)
	reTrailingCompanion   = regexp.MustCompile(`(?i)\s+(?:with|w/)\s+\S.*$`)
	reTrailingPurpose     = regexp.MustCompile(`(?i)\s+(?:to\s+(?:discuss|review|talk|plan|prep|prepare|go\s+over|finalize|kick\s*off)|about|regarding|re:)\s+\S.*$`)
	reTrailingParen       = regexp.MustCompile(`\s*\(([^()]*)\)\s*$`)
	reTrailingHardSep     = regexp.MustCompile(`\s+(?:[|;]|[-–—])\s+.*$`)
	reTrailingOtherPrep   = regexp.MustCompile(`(?i)\s+(?:at|@)\s+\S.*$`)
	reParenNonPlaceSignal = regexp.MustCompile(`(?i)^(?:(?:[01]?\d|2[0-3]):[0-5]\d|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun|today|tomorrow|tonight|tentative|optional|confirmed|cancell?ed|tbd|tba|rescheduled|updated|virtual|remote|in[- ]person|zoom|teams|meet)\b`)
)

// ExtractLocationFromTitle deterministically extracts an unambiguous place
// phrase from a Calendar event title or email subject using Instance-only
// rules (zero external calls, zero LLM).
func ExtractLocationFromTitle(title string) (string, bool) {
	cleaned := normalizeTitleForLocation(title)
	if cleaned == "" {
		return "", false
	}

	var best *titleLocationCandidate
	for _, trig := range findLocationPrepositions(cleaned) {
		raw := strings.TrimSpace(cleaned[trig.afterIdx:])
		if raw == "" {
			continue
		}
		place := stripTrailingLocationClauses(raw, trig.prep)
		if !isValidExtractedLocation(place, trig.prep) {
			continue
		}
		cand := titleLocationCandidate{
			prep:     trig.prep,
			priority: prepPriority(trig.prep),
			pos:      trig.startIdx,
			value:    place,
		}
		if best == nil || cand.priority < best.priority || (cand.priority == best.priority && cand.pos < best.pos) {
			c := cand
			best = &c
		}
	}
	if best == nil {
		return "", false
	}
	return best.value, true
}

func prepPriority(p titleLocationPrep) int {
	switch p {
	case prepAtSymbol, prepAt:
		return 1
	case prepNear:
		return 2
	default:
		return 3
	}
}

func normalizeTitleForLocation(raw string) string {
	var b strings.Builder
	b.Grow(min(len(raw), maxTitleLocationInputRunes*2))
	inSpace := false
	runes := 0
	for _, r := range raw {
		if unicode.IsControl(r) && !unicode.IsSpace(r) {
			continue
		}
		if unicode.IsSpace(r) {
			if !inSpace && b.Len() > 0 {
				b.WriteByte(' ')
				inSpace = true
				runes++
			}
		} else {
			b.WriteRune(r)
			inSpace = false
			runes++
		}
		if runes >= maxTitleLocationInputRunes {
			break
		}
	}
	s := strings.TrimSpace(b.String())
	if s == "" {
		return ""
	}
	s = strings.TrimSpace(reSubjectReplyPrefix.ReplaceAllString(s, ""))
	return s
}

type prepTrigger struct {
	prep     titleLocationPrep
	startIdx int
	afterIdx int
}

func findLocationPrepositions(s string) []prepTrigger {
	var triggers []prepTrigger
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == '@' {
			if trig, ok := matchAtSymbolTrigger(s, i); ok {
				triggers = append(triggers, trig)
			}
			i += size
			continue
		}
		if unicode.IsLetter(r) && isWordStartAt(s, i) {
			end := scanWordEnd(s, i)
			word := strings.ToLower(s[i:end])
			// Require whitespace after word prepositions.
			if end < len(s) && s[end] == ' ' {
				prevWord := previousWord(s, i)
				switch word {
				case "at":
					if !atBlockedPrevWords[prevWord] {
						triggers = append(triggers, prepTrigger{
							prep:     prepAt,
							startIdx: i,
							afterIdx: end + 1,
						})
					}
				case "near":
					if !nearBlockedPrevWords[prevWord] {
						triggers = append(triggers, prepTrigger{
							prep:     prepNear,
							startIdx: i,
							afterIdx: end + 1,
						})
					}
				case "in":
					if !inBlockedPrevWords[prevWord] {
						triggers = append(triggers, prepTrigger{
							prep:     prepIn,
							startIdx: i,
							afterIdx: end + 1,
						})
					}
				}
			}
			i = end
			continue
		}
		i += size
	}
	return triggers
}

func matchAtSymbolTrigger(s string, idx int) (prepTrigger, bool) {
	// Reject email addresses and mid-token '@'.
	if idx > 0 {
		prev, _ := utf8.DecodeLastRuneInString(s[:idx])
		if isEmailLocalChar(prev) {
			return prepTrigger{}, false
		}
	}
	after := idx + 1
	if after >= len(s) {
		return prepTrigger{}, false
	}
	hasSpaceAfter := s[after] == ' '
	if hasSpaceAfter {
		return prepTrigger{
			prep:     prepAtSymbol,
			startIdx: idx,
			afterIdx: after + 1,
		}, true
	}

	// No space after '@' (e.g. "Coffee @Victrola" vs "Sync with @Sarah" / "@alice").
	prevWord := previousWord(s, idx)
	if atSymbolMentionPrevWords[prevWord] {
		return prepTrigger{}, false
	}
	// Reject lowercase handles ("@alice", "@here"), underscore handles ("@Team_Ops"),
	// and domain-like tokens ("@example.com").
	firstRune, _ := utf8.DecodeRuneInString(s[after:])
	if !unicode.IsUpper(firstRune) {
		return prepTrigger{}, false
	}
	tokEnd := after
	for tokEnd < len(s) && s[tokEnd] != ' ' {
		tokEnd++
	}
	firstTok := s[after:tokEnd]
	if strings.ContainsRune(firstTok, '_') || strings.ContainsRune(firstTok, '@') || reBareDomain.MatchString(firstTok) {
		return prepTrigger{}, false
	}
	return prepTrigger{
		prep:     prepAtSymbol,
		startIdx: idx,
		afterIdx: after,
	}, true
}

func isEmailLocalChar(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '.' || r == '_' || r == '%' || r == '+' || r == '-' || r == '\''
}

func isWordStartAt(s string, idx int) bool {
	if idx == 0 {
		return true
	}
	prev, _ := utf8.DecodeLastRuneInString(s[:idx])
	return !unicode.IsLetter(prev) && !unicode.IsDigit(prev) && prev != '\'' && prev != '-'
}

func scanWordEnd(s string, start int) int {
	i := start
	for i < len(s) {
		r, size := utf8.DecodeRuneInString(s[i:])
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			break
		}
		i += size
	}
	return i
}

func previousWord(s string, idx int) string {
	end := idx
	for end > 0 {
		r, size := utf8.DecodeLastRuneInString(s[:end])
		if unicode.IsSpace(r) || r == ',' || r == ':' || r == ';' || r == '(' || r == '[' || r == '"' || r == '\'' {
			end -= size
			continue
		}
		break
	}
	start := end
	for start > 0 {
		r, size := utf8.DecodeLastRuneInString(s[:start])
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '/' || r == '-' || r == '\'' {
			start -= size
			continue
		}
		break
	}
	return strings.ToLower(s[start:end])
}

func stripTrailingLocationClauses(raw string, prep titleLocationPrep) string {
	s := strings.TrimSpace(raw)
	for range 6 {
		prev := s

		// For broader prepositions (in/near), stop before a subsequent "at"/"@" clause
		// (e.g., "Lunch in Chinatown at Tamarind Tree" -> Chinatown vs Tamarind Tree).
		if prep == prepIn || prep == prepNear {
			if loc := reTrailingOtherPrep.FindStringIndex(s); loc != nil && loc[0] > 0 {
				s = strings.TrimSpace(s[:loc[0]])
			}
		}

		// Strip hard separator clauses (" - ...", " | ...", " ; ...", " — ...").
		if loc := reTrailingHardSep.FindStringIndex(s); loc != nil && loc[0] > 0 {
			s = strings.TrimSpace(s[:loc[0]])
		}

		// Strip trailing time / date / companion / purpose clauses.
		for _, re := range []*regexp.Regexp{
			reTrailingAtTime,
			reTrailingFromTime,
			reTrailingOnDate,
			reTrailingRelDay,
			reTrailingCommaDay,
			reTrailingBareTime,
			reTrailingCompanion,
			reTrailingPurpose,
		} {
			if loc := re.FindStringIndex(s); loc != nil && loc[0] > 0 {
				s = strings.TrimSpace(s[:loc[0]])
			}
		}

		// Strip trailing parentheticals when they carry time/date/status metadata.
		if m := reTrailingParen.FindStringSubmatchIndex(s); m != nil && m[0] > 0 {
			inner := strings.TrimSpace(s[m[2]:m[3]])
			if inner == "" || reParenNonPlaceSignal.MatchString(inner) || reNumericDateStart.MatchString(inner) {
				s = strings.TrimSpace(s[:m[0]])
			}
		}

		s = trimLocationPunctuation(s)
		if s == prev {
			break
		}
	}
	return s
}

func trimLocationPunctuation(s string) string {
	s = strings.TrimSpace(s)
	// Strip surrounding quotes if balanced.
	for _, q := range []byte{'"', '\''} {
		if len(s) >= 2 && s[0] == q && s[len(s)-1] == q {
			s = strings.TrimSpace(s[1 : len(s)-1])
		}
	}
	// Trim trailing non-place punctuation, preserving valid abbreviations like "St." or balanced ")".
	for len(s) > 0 {
		last, size := utf8.DecodeLastRuneInString(s)
		switch last {
		case ',', ';', ':', '!', '?', '-', '–', '—', '"', '/', '|':
			s = strings.TrimSpace(s[:len(s)-size])
		case '.':
			// Keep period when it terminates a known abbreviation like "St." or "Ave."
			if endsWithAddressAbbrev(s) {
				return s
			}
			s = strings.TrimSpace(s[:len(s)-size])
		case ')', ']':
			open := '('
			if last == ']' {
				open = '['
			}
			if strings.Count(s, string(open)) < strings.Count(s, string(last)) {
				s = strings.TrimSpace(s[:len(s)-size])
				continue
			}
			return s
		default:
			return s
		}
	}
	return s
}

func endsWithAddressAbbrev(s string) bool {
	trimmed := strings.TrimSuffix(s, ".")
	end := len(trimmed)
	start := end
	for start > 0 {
		r, size := utf8.DecodeLastRuneInString(trimmed[:start])
		if !unicode.IsLetter(r) {
			break
		}
		start -= size
	}
	word := strings.ToLower(trimmed[start:end])
	switch word {
	case "st", "ave", "rd", "blvd", "dr", "ln", "ct", "pl", "mt", "ft", "ste", "bldg", "apt", "jr", "sr", "co", "inc":
		return true
	default:
		return false
	}
}

func isValidExtractedLocation(candidate string, prep titleLocationPrep) bool {
	if candidate == "" {
		return false
	}
	runeCount := utf8.RuneCountInString(candidate)
	if runeCount < 2 || runeCount > maxTitleLocationResultRunes {
		return false
	}
	tokens := strings.Fields(candidate)
	if len(tokens) == 0 || len(tokens) > maxTitleLocationTokens {
		return false
	}

	hasLetter := false
	for _, r := range candidate {
		if unicode.IsLetter(r) {
			hasLetter = true
			break
		}
	}
	if !hasLetter {
		return false
	}

	// Reject email addresses and URLs anywhere in the candidate.
	if reEmailLike.MatchString(candidate) || reURLScheme.MatchString(candidate) || reWWWPrefix.MatchString(candidate) {
		return false
	}
	for _, tok := range tokens {
		cleanTok := strings.Trim(tok, "()[]<>\"'.,;:!?")
		if cleanTok == "" {
			continue
		}
		if reURLScheme.MatchString(cleanTok) || reWWWPrefix.MatchString(cleanTok) || reBareDomain.MatchString(cleanTok) || strings.ContainsRune(cleanTok, '@') {
			return false
		}
	}

	// Reject clock times, bare hours, numeric metrics, dates, quarters, durations, phone numbers.
	if reClockTimeStart.MatchString(candidate) ||
		reBareHourOnly.MatchString(candidate) ||
		rePureNumberOrMetric.MatchString(candidate) ||
		reNumericDateStart.MatchString(candidate) ||
		reDurationStart.MatchString(candidate) ||
		reQuarterOnly.MatchString(candidate) ||
		rePhoneOnly.MatchString(candidate) {
		return false
	}

	lower := strings.ToLower(candidate)
	firstWord := strings.ToLower(strings.Trim(tokens[0], ".,;:!?\"'()[]"))

	// Reject standalone weekdays, months, relative time words, and generic stopwords.
	if dateOrTimeHeadWords[firstWord] {
		return false
	}
	if len(tokens) == 1 && genericStopwords[lower] {
		return false
	}
	if genericStopwordPhrases[lower] {
		return false
	}

	// Check preposition-specific idiom blocklists and precision bounds.
	switch prep {
	case prepAt, prepAtSymbol:
		if matchesBlockedPhrase(lower, atBlockedIdioms) {
			return false
		}
		// Reject phrases starting with a bare number unless they look like a street
		// address (e.g., "123 Pine St", "400 Broad Street", "500 5th Ave").
		if unicode.IsDigit(firstRuneOf(candidate)) && !looksLikeStreetAddress(tokens) {
			return false
		}
		return true

	case prepIn:
		if matchesBlockedPhrase(lower, inBlockedIdioms) {
			return false
		}
		if unicode.IsDigit(firstRuneOf(candidate)) && !looksLikeStreetAddress(tokens) {
			return false
		}
		return looksLikeBoundedPlace(tokens)

	case prepNear:
		if matchesBlockedPhrase(lower, nearBlockedIdioms) {
			return false
		}
		if unicode.IsDigit(firstRuneOf(candidate)) && !looksLikeStreetAddress(tokens) {
			return false
		}
		return looksLikeBoundedPlace(tokens)
	}

	return false
}

func firstRuneOf(s string) rune {
	r, _ := utf8.DecodeRuneInString(s)
	return r
}

func matchesBlockedPhrase(lower string, phrases []string) bool {
	for _, p := range phrases {
		if lower == p || strings.HasPrefix(lower, p+" ") {
			return true
		}
	}
	return false
}

func looksLikeStreetAddress(tokens []string) bool {
	if len(tokens) < 2 {
		return false
	}
	// First token should be a street number ("123", "123A") or street ordinal ("5th").
	first := strings.ToLower(strings.TrimRight(tokens[0], ","))
	if !isStreetNumberOrOrdinal(first) {
		return false
	}
	// Second token must not be a date/time, unit, or non-address connector word.
	second := strings.ToLower(strings.Trim(tokens[1], ".,;:!?"))
	if dateOrTimeHeadWords[second] || nonStreetUnitWords[second] || nonStreetConnectorWords[second] {
		return false
	}
	// Require a street/venue keyword or a capitalized street name token.
	for _, tok := range tokens[1:] {
		clean := strings.Trim(tok, ".,;:!?\"'()[]")
		if clean == "" {
			continue
		}
		lower := strings.ToLower(clean)
		if venueOrFacilityWords[lower] || extraAddressKeywords[lower] {
			return true
		}
		if unicode.IsUpper(firstRuneOf(clean)) {
			return true
		}
	}
	return false
}

func isStreetNumberOrOrdinal(tok string) bool {
	if tok == "" {
		return false
	}
	for _, suffix := range []string{"st", "nd", "rd", "th"} {
		if strings.HasSuffix(tok, suffix) && len(tok) > len(suffix) {
			numPart := tok[:len(tok)-len(suffix)]
			if allASCII(numPart, unicode.IsDigit) {
				return true
			}
		}
	}
	hasDigit := false
	for i, r := range tok {
		if unicode.IsDigit(r) {
			hasDigit = true
			continue
		}
		if i == len(tok)-1 && unicode.IsLetter(r) && hasDigit {
			continue
		}
		return false
	}
	return hasDigit
}

func allASCII(s string, pred func(rune) bool) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !pred(r) {
			return false
		}
	}
	return true
}

// looksLikeBoundedPlace enforces high-precision bounding for "in" and "near":
// the phrase must either include an explicit venue/facility/street keyword,
// look like a street address, or be a clean proper-noun place phrase (excluding
// common programming languages and abstract acronyms).
func looksLikeBoundedPlace(tokens []string) bool {
	if looksLikeStreetAddress(tokens) {
		return true
	}
	for _, tok := range tokens {
		w := strings.ToLower(strings.Trim(tok, ".,;:!?\"'()[]"))
		if venueOrFacilityWords[w] {
			return true
		}
	}

	// Proper-noun place phrase check: every significant word must start with an
	// uppercase Unicode letter, and single-token non-place tech/language terms are rejected.
	if len(tokens) == 1 {
		w := strings.ToLower(strings.Trim(tokens[0], ".,;:!?\"'()[]"))
		if nonPlaceProperNouns[w] {
			return false
		}
	}
	sigCount := 0
	for i, tok := range tokens {
		clean := strings.Trim(tok, ".,;:!?\"'()[]")
		if clean == "" {
			continue
		}
		lower := strings.ToLower(clean)
		if i > 0 && properNounConnectors[lower] {
			continue
		}
		if i == 0 && lower == "the" && len(tokens) > 1 {
			continue
		}
		r, _ := utf8.DecodeRuneInString(clean)
		if !unicode.IsUpper(r) {
			return false
		}
		sigCount++
	}
	return sigCount > 0
}

var atSymbolMentionPrevWords = map[string]bool{
	"with":     true,
	"w/":       true,
	"ping":     true,
	"cc":       true,
	"bcc":      true,
	"ask":      true,
	"dm":       true,
	"message":  true,
	"msg":      true,
	"email":    true,
	"mail":     true,
	"call":     true,
	"for":      true,
	"from":     true,
	"to":       true,
	"by":       true,
	"tag":      true,
	"notify":   true,
	"assign":   true,
	"assigned": true,
	"mention":  true,
}

var atBlockedPrevWords = map[string]bool{
	"look":         true,
	"looks":        true,
	"looked":       true,
	"looking":      true,
	"glance":       true,
	"glances":      true,
	"glanced":      true,
	"glancing":     true,
	"peek":         true,
	"peeks":        true,
	"peeked":       true,
	"peeking":      true,
	"stare":        true,
	"stares":       true,
	"stared":       true,
	"staring":      true,
	"gaze":         true,
	"gazing":       true,
	"aim":          true,
	"aims":         true,
	"aimed":        true,
	"aiming":       true,
	"point":        true,
	"points":       true,
	"pointed":      true,
	"pointing":     true,
	"target":       true,
	"targeted":     true,
	"directed":     true,
	"geared":       true,
	"laugh":        true,
	"laughing":     true,
	"smile":        true,
	"smiling":      true,
	"yell":         true,
	"yelling":      true,
	"shout":        true,
	"shouting":     true,
	"guess":        true,
	"guessing":     true,
	"hint":         true,
	"hinting":      true,
	"poke":         true,
	"poking":       true,
	"chip":         true,
	"chipping":     true,
	"wonder":       true,
	"wondering":    true,
	"marvel":       true,
	"balk":         true,
	"jump":         true,
	"grab":         true,
	"strike":       true,
	"struck":       true,
	"good":         true,
	"bad":          true,
	"great":        true,
	"better":       true,
	"best":         true,
	"worse":        true,
	"worst":        true,
	"mad":          true,
	"angry":        true,
	"upset":        true,
	"annoyed":      true,
	"surprised":    true,
	"shocked":      true,
	"amazed":       true,
	"disappointed": true,
	"frustrated":   true,
	"skilled":      true,
	"adept":        true,
	"excel":        true,
	"succeed":      true,
	"fail":         true,
	"getting":      true,
	"driving":      true,
	"pricing":      true,
	"priced":       true,
	"valued":       true,
	"capped":       true,
	"rated":        true,
	"sold":         true,
	"selling":      true,
	"starting":     true,
	"starts":       true,
	"ending":       true,
	"ends":         true,
}

var nearBlockedPrevWords = map[string]bool{
	"nowhere":  true,
	"anywhere": true,
	"not":      true,
	"come":     true,
	"comes":    true,
	"coming":   true,
	"came":     true,
	"get":      true,
	"gets":     true,
	"getting":  true,
	"got":      true,
	"draw":     true,
	"draws":    true,
	"drawing":  true,
	"drew":     true,
}

var inBlockedPrevWords = map[string]bool{
	"check":         true,
	"checked":       true,
	"checking":      true,
	"checks":        true,
	"sign":          true,
	"signed":        true,
	"signing":       true,
	"signs":         true,
	"log":           true,
	"logged":        true,
	"logging":       true,
	"logs":          true,
	"fill":          true,
	"filled":        true,
	"filling":       true,
	"drop":          true,
	"dropped":       true,
	"dropping":      true,
	"opt":           true,
	"opted":         true,
	"opting":        true,
	"dive":          true,
	"dived":         true,
	"diving":        true,
	"dig":           true,
	"dug":           true,
	"digging":       true,
	"plug":          true,
	"plugged":       true,
	"plugging":      true,
	"lock":          true,
	"locked":        true,
	"locking":       true,
	"call":          true,
	"called":        true,
	"calling":       true,
	"dial":          true,
	"dialed":        true,
	"dialing":       true,
	"listen":        true,
	"listening":     true,
	"chime":         true,
	"chiming":       true,
	"weigh":         true,
	"weighing":      true,
	"pitch":         true,
	"pitching":      true,
	"chip":          true,
	"chipping":      true,
	"zero":          true,
	"zoom":          true,
	"zooming":       true,
	"home":          true,
	"hone":          true,
	"honing":        true,
	"settle":        true,
	"settling":      true,
	"move":          true,
	"moving":        true,
	"phase":         true,
	"phasing":       true,
	"bring":         true,
	"bringing":      true,
	"loop":          true,
	"looping":       true,
	"hand":          true,
	"handing":       true,
	"turn":          true,
	"turning":       true,
	"send":          true,
	"sending":       true,
	"give":          true,
	"giving":        true,
	"kick":          true,
	"kicking":       true,
	"fit":           true,
	"fitting":       true,
	"blend":         true,
	"blending":      true,
	"stand":         true,
	"standing":      true,
	"cut":           true,
	"cutting":       true,
	"break":         true,
	"breaking":      true,
	"put":           true,
	"putting":       true,
	"take":          true,
	"taking":        true,
	"get":           true,
	"getting":       true,
	"come":          true,
	"coming":        true,
	"believe":       true,
	"believing":     true,
	"invest":        true,
	"investing":     true,
	"participate":   true,
	"participating": true,
	"engage":        true,
	"engaging":      true,
	"interested":    true,
	"involved":      true,
	"specialized":   true,
	"included":      true,
	"stored":        true,
	"built":         true,
	"baked":         true,
	"written":       true,
	"write":         true,
	"writing":       true,
	"code":          true,
	"coding":        true,
	"coded":         true,
	"implemented":   true,
	"deployed":      true,
	"change":        true,
	"changes":       true,
	"update":        true,
	"updates":       true,
	"issue":         true,
	"issues":        true,
	"bug":           true,
	"bugs":          true,
	"error":         true,
	"errors":        true,
	"trend":         true,
	"trends":        true,
	"growth":        true,
	"dip":           true,
	"rise":          true,
	"shift":         true,
	"gap":           true,
	"delay":         true,
	"increase":      true,
	"decrease":      true,
	"difference":    true,
	"differences":   true,
	"spike":         true,
	"regression":    true,
	"regressions":   true,
	"failure":       true,
	"failures":      true,
	"outage":        true,
	"outages":       true,
	"latency":       true,
	"progress":      true,
}

var atBlockedIdioms = []string{
	"risk", "length", "all", "least", "most", "best", "worst", "last", "first",
	"once", "times", "present", "hand", "large", "ease", "peace", "war", "odds",
	"stake", "fault", "rest", "play", "bay", "random", "will", "heart", "core",
	"issue", "scale", "speed", "cost", "par", "discount", "premium", "full",
	"half", "capacity", "maximum", "minimum", "peak", "zero", "infinity",
	"glance", "a glance", "a loss", "a distance", "a premium", "a discount",
	"a minimum", "a maximum", "a time", "a standstill", "a crossroads",
	"a stretch", "a rate", "the moment", "the time", "the same time", "the end",
	"the start", "the beginning", "the top", "the bottom", "the latest",
	"the earliest", "the very least", "the expense", "the mercy", "the heart",
	"the core", "the forefront", "the helm", "the ready", "any rate", "any cost",
	"any time", "any point", "this point", "this time", "this stage",
	"that point", "that time", "that stage", "no cost", "no charge", "no point",
	"every turn", "short notice", "face value", "arm's length", "arms length",
	"loggerheads", "liberty", "leisure", "pains", "sea", "anchor", "attention",
	"night", "dawn", "dusk", "sunrise", "sunset", "daybreak", "twilight",
	"midday", "lunchtime", "dinnertime", "bedtime",
}

var inBlockedIdioms = []string{
	"person", "progress", "review", "detail", "depth", "general", "particular",
	"fact", "case", "touch", "sync", "mind", "line", "order", "charge", "house",
	"full", "part", "place", "question", "focus", "scope", "transit", "motion",
	"flight", "production", "staging", "dev", "beta", "draft", "stock", "store",
	"brief", "short", "summary", "theory", "practice", "trouble", "doubt",
	"error", "effect", "force", "check", "half", "total", "private", "public",
	"common", "favor", "favour", "support", "response", "preparation", "honor",
	"honour", "memory", "celebration", "search", "need", "lieu", "turn",
	"return", "parallel", "sequence", "tandem", "collaboration", "partnership",
	"conjunction", "addition", "contrast", "comparison", "reality", "truth",
	"writing", "print", "code", "advance", "time", "a bit", "a moment",
	"a rush", "a hurry", "a row", "the morning", "the afternoon", "the evening",
	"the night", "the future", "the past", "the meantime", "the loop",
	"the dark", "the works", "the pipeline", "the background", "the middle",
	"the end", "the beginning", "the spring", "the summer", "the fall",
	"the autumn", "the winter", "spring", "summer", "fall", "autumn", "winter",
}

var nearBlockedIdioms = []string{
	"term", "future", "miss", "zero", "completion", "end", "deadline",
	"capacity", "limit", "max", "min", "impossible", "perfect", "final",
	"the end", "the deadline", "the limit", "the top", "the bottom",
	"the start", "the beginning",
}

var dateOrTimeHeadWords = map[string]bool{
	"monday": true, "mon": true,
	"tuesday": true, "tues": true, "tue": true,
	"wednesday": true, "wed": true,
	"thursday": true, "thurs": true, "thur": true, "thu": true,
	"friday": true, "fri": true,
	"saturday": true, "sat": true,
	"sunday": true, "sun": true,
	"january": true, "jan": true,
	"february": true, "feb": true,
	"march": true, "mar": true,
	"april": true, "apr": true,
	"may": true,
	"june": true, "jun": true,
	"july": true, "jul": true,
	"august": true, "aug": true,
	"september": true, "sept": true, "sep": true,
	"october": true, "oct": true,
	"november": true, "nov": true,
	"december": true, "dec": true,
	"today": true, "tomorrow": true, "tonight": true, "yesterday": true,
	"noon": true, "midnight": true, "morning": true, "afternoon": true,
	"evening": true, "night": true,
	"eod": true, "eow": true, "cob": true, "asap": true, "tbd": true, "tba": true,
}

var genericStopwords = map[string]bool{
	"it": true, "this": true, "that": true, "these": true, "those": true,
	"them": true, "us": true, "me": true, "you": true, "him": true, "her": true,
	"all": true, "any": true, "some": true, "none": true, "nothing": true,
	"something": true, "anything": true, "everything": true,
	"here": true, "there": true, "where": true, "when": true, "what": true,
	"which": true, "who": true, "how": true, "why": true,
	"the": true, "a": true, "an": true, "my": true, "our": true, "your": true,
	"their": true, "his": true, "its": true, "and": true, "or": true, "but": true,
}

var genericStopwordPhrases = map[string]bool{
	"this week":    true,
	"next week":    true,
	"last week":    true,
	"this weekend": true,
	"next weekend": true,
	"this month":   true,
	"next month":   true,
	"this year":    true,
	"next year":    true,
}

var nonStreetUnitWords = map[string]bool{
	"am": true, "pm": true, "a.m": true, "p.m": true,
	"min": true, "mins": true, "minute": true, "minutes": true,
	"hr": true, "hrs": true, "hour": true, "hours": true,
	"sec": true, "secs": true, "second": true, "seconds": true,
	"day": true, "days": true, "week": true, "weeks": true,
	"month": true, "months": true, "year": true, "years": true,
	"percent": true, "dollars": true, "usd": true, "eur": true,
	"utc": true, "gmt": true, "est": true, "edt": true, "cst": true, "cdt": true,
	"mst": true, "mdt": true, "pst": true, "pdt": true, "pt": true, "et": true,
	"ct": true, "mt": true, "cet": true, "cest": true, "bst": true, "ist": true,
	"o'clock": true,
}

var nonStreetConnectorWords = map[string]bool{
	"in": true, "on": true, "at": true, "to": true, "or": true, "and": true,
	"of": true, "for": true, "by": true, "from": true, "with": true, "per": true,
	"out": true, "off": true, "up": true, "down": true, "the": true, "a": true,
	"an": true, "sharp": true, "ish": true, "about": true, "around": true,
}

var extraAddressKeywords = map[string]bool{
	"pl": true, "place": true, "ter": true, "cir": true, "circle": true,
	"loop": true, "alley": true, "walk": true, "pk": true, "parkway": true,
	"highway": true, "apt": true, "unit": true, "fl": true, "rm": true,
}

var venueOrFacilityWords = map[string]bool{
	"room": true, "conference": true, "suite": true, "ste": true,
	"floor": true, "building": true, "bldg": true, "hall": true,
	"office": true, "lobby": true, "auditorium": true, "ballroom": true,
	"studio": true, "campus": true, "park": true, "plaza": true,
	"square": true, "downtown": true, "uptown": true, "midtown": true,
	"cafe": true, "café": true, "coffee": true, "restaurant": true,
	"bar": true, "pub": true, "bistro": true, "bakery": true,
	"brewery": true, "deli": true, "diner": true, "grill": true,
	"kitchen": true, "lounge": true, "tavern": true, "pizzeria": true,
	"taqueria": true, "trattoria": true, "roasters": true, "roastery": true,
	"hotel": true, "inn": true, "lodge": true, "airport": true,
	"station": true, "terminal": true, "library": true, "museum": true,
	"church": true, "temple": true, "mosque": true, "synagogue": true,
	"clinic": true, "hospital": true, "gym": true, "club": true,
	"theater": true, "theatre": true, "cinema": true, "mall": true,
	"market": true, "garden": true, "gardens": true, "house": true,
	"center": true, "centre": true, "tower": true, "commons": true,
	"patio": true, "terrace": true, "rooftop": true, "courtyard": true,
	"pier": true, "dock": true, "beach": true, "trail": true, "lake": true,
	"bridge": true, "garage": true, "lab": true, "hq": true,
	"st": true, "street": true, "ave": true, "avenue": true,
	"rd": true, "road": true, "blvd": true, "boulevard": true,
	"dr": true, "drive": true, "ln": true, "lane": true,
	"way": true, "ct": true, "court": true, "pkwy": true, "hwy": true,
}

var properNounConnectors = map[string]bool{
	"of": true, "the": true, "and": true, "&": true, "de": true, "del": true,
	"la": true, "le": true, "les": true, "du": true, "des": true, "van": true,
	"von": true, "on": true, "by": true, "for": true,
}

var nonPlaceProperNouns = map[string]bool{
	"go": true, "golang": true, "rust": true, "python": true, "java": true,
	"javascript": true, "typescript": true, "swift": true, "kotlin": true,
	"ruby": true, "php": true, "sql": true, "sqlite": true, "postgres": true,
	"css": true, "html": true, "json": true, "xml": true, "yaml": true,
	"http": true, "https": true, "grpc": true, "api": true, "sdk": true,
	"ui": true, "ux": true, "ci": true, "cd": true, "pr": true, "rfc": true,
	"react": true, "expo": true, "docker": true, "linux": true, "macos": true,
	"ios": true, "android": true, "git": true, "github": true,
	"english": true, "spanish": true, "french": true, "german": true,
	"chinese": true, "japanese": true, "korean": true,
}
