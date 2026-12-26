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

const (
	weekdayPattern = `(?:monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun)`
	monthPattern   = `(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`
	meridiemPat    = `(?:a\.?m\.?|p\.?m\.?)`
	approxTimeMod  = `(?:(?:around|about|approx\.?|approximately|roughly|exactly|nearly|almost|just\s+after|just\s+before|right\s+around)\s+)?`
	timeExprPat    = `(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*` + meridiemPat + `)?(?:\s*(?:[-–—]|to)\s*(?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*` + meridiemPat + `)?)?|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*` + meridiemPat + `(?:\s*(?:[-–—]|to)\s*(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*` + meridiemPat + `)?|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:[-–—]|to)\s*(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*` + meridiemPat + `|(?:[1-9]|1[0-2])\s*o'?clock|noon\b|midnight\b)`
	spelledHourPat = `(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)`
	spelledMinPat  = `(?:o'?clock|ten|fifteen|twenty(?:[- ](?:five))?|thirty|forty(?:[- ]five)?|fifty(?:[- ]five)?|oh[- ](?:five|ten)|` + meridiemPat + `|sharp|ish)`
)

var (
	reSubjectReplyPrefix = regexp.MustCompile(`(?i)^(?:(?:re|fwd|fw|aw|sv)\s*:\s*)+`)
	reEmailLike          = regexp.MustCompile(`(?i)[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}`)
	reURLScheme          = regexp.MustCompile(`(?i)\b(?:https?|ftp|mailto|tel|webcal)://`)
	reWWWPrefix          = regexp.MustCompile(`(?i)^www\.[a-z0-9\-]+\.[a-z]{2,}`)
	reBareDomain         = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?)*\.(?:com|org|net|edu|gov|io|co|app|dev|ai|us|uk|ca|de|fr|jp|au|me|tv|ly|gg|sh|xyz|info|biz|test|local)(?:[/?#].*)?$`)

	reClockTimeStart     = regexp.MustCompile(`(?i)^` + approxTimeMod + `(?:(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\s*` + meridiemPat + `)?(?:\s*(?:[-–—]|to)\s*(?:[01]?\d|2[0-3])(?::[0-5]\d)?(?:\s*` + meridiemPat + `)?)?|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*(?:` + meridiemPat + `|o'?clock)|(?:[1-9]|1[0-2])\s*(?:[-–—]|to)\s*(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*` + meridiemPat + `|noon|midnight)(?:\b|$|[\s,.;:!?)\]])`)
	reApproxBareHour     = regexp.MustCompile(`(?i)^(?:around|about|approx\.?|approximately|roughly|exactly|nearly|almost)\s+(?:[01]?\d|2[0-3]|` + spelledHourPat + `)(?:\b|$)`)
	reSpelledTime        = regexp.MustCompile(`(?i)^` + approxTimeMod + `(?:` + spelledHourPat + `(?:\s*$|(?:\s+` + spelledMinPat + `|\s+in\s+the\s+(?:morning|afternoon|evening)|\s+at\s+night)\b)|(?:half\s+past|quarter\s+(?:past|to)|(?:five|ten|twenty(?:[- ]five)?)\s+(?:past|to))\s+` + spelledHourPat + `\b)`)
	reBareHourOnly       = regexp.MustCompile(`^(?:[01]?\d|2[0-3])(?:\s*(?:[-–—]|to)\s*(?:[01]?\d|2[0-3]))?$`)
	rePureNumberOrMetric = regexp.MustCompile(`(?i)^(?:[$€£¥]\s*\d[\d,.]*|\d[\d,.]*\s*(?:%|px|ms|s|sec|secs|min|mins|hr|hrs|mb|gb|tb|kb|fps|hz|khz|mhz|ghz|mph|kph|km|kg|lb|lbs|oz|ft|in|cm|mm|x|k|m|b)?)$`)
	reNumericDateStart   = regexp.MustCompile(`(?i)^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?|\d{1,2}(?:st|nd|rd|th)(?:\s*$|\s+of\b|\s+` + monthPattern + `\b))`)
	reMonthDateStart     = regexp.MustCompile(`(?i)^` + monthPattern + `\.?\s+(?:\d{1,2}(?:st|nd|rd|th)?|\d{4})(?:\b|$)`)
	reWeekdayTimeStart   = regexp.MustCompile(`(?i)^` + weekdayPattern + `(?:\s*$|\s+(?:at\b|@|morning\b|afternoon\b|evening\b|night\b|` + monthPattern + `\b|\d))`)
	reRelDayDateStart    = regexp.MustCompile(`(?i)^(?:today|tomorrow|tonight|yesterday)(?:\s*$|\s+(?:at\b|@|morning\b|afternoon\b|evening\b|night\b|\d))`)
	reDurationStart      = regexp.MustCompile(`(?i)^(?:an?|\d+)\s+(?:second|seconds|sec|secs|minute|minutes|min|mins|hour|hours|hr|hrs|day|days|week|weeks|month|months|year|years)\b`)
	reQuarterOnly        = regexp.MustCompile(`(?i)^q[1-4](?:\s+\d{4})?$`)
	rePhoneOnly          = regexp.MustCompile(`^[+]?[\d\s().\-]{7,}$`)

	// Trailing clause boundaries stripped from extracted place candidates.
	reTrailingURL         = regexp.MustCompile(`(?i)\s+(?:(?:https?|ftp)://|www\.)\S.*$`)
	reTrailingParenEmail  = regexp.MustCompile(`(?i)\s*\([^()]*[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}[^()]*\)\s*$`)
	reTrailingAtTime      = regexp.MustCompile(`(?i)(?:\s+at\s+|\s+@\s*)` + approxTimeMod + `(?:` + timeExprPat + `|(?:[1-9]|1[0-2])(?:\s*(?:[-–—]|to)\s*(?:[1-9]|1[0-2]))?(?:\s|$)).*$`)
	reTrailingPrepTime    = regexp.MustCompile(`(?i)(?:,\s*|\s+)(?:from|around|about|by|until|til|till|starting|beginning|between)\s+` + approxTimeMod + `(?:` + timeExprPat + `|(?:[1-9]|1[0-2])(?:\s*(?:[-–—]|to|and)\s*(?:[1-9]|1[0-2])(?::[0-5]\d)?(?:\s*` + meridiemPat + `)?)).*$`)
	reTrailingOnDate      = regexp.MustCompile(`(?i)\s+on\s+(?:the\s+\d{1,2}(?:st|nd|rd|th)\b|` + weekdayPattern + `\b|` + monthPattern + `\b|\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?` + monthPattern + `\b|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?).*$`)
	reTrailingRelDay      = regexp.MustCompile(`(?i)(?:,\s*|\s+)(?:(?:this|next)\s+(?:` + weekdayPattern + `|morning|afternoon|evening|night|week|weekend|month)|today|tomorrow|tonight)\b.*$`)
	reTrailingWeekday     = regexp.MustCompile(`(?i)(?:,\s*|\s+)` + weekdayPattern + `(?:\s*$|\s+(?:at\b|@|` + timeExprPat + `|morning\b|afternoon\b|evening\b|night\b).*$)`)
	reTrailingDateLiteral = regexp.MustCompile(`(?i)(?:,\s*|\s+)(?:` + monthPattern + `\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:\s*,?\s*\d{4})?|\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?` + monthPattern + `\.?(?:\s*,?\s*\d{4})?|\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?)(?:\s*$|\s+.*$)`)
	reTrailingBareTime    = regexp.MustCompile(`(?i)(?:,\s*|\s+)` + timeExprPat + `(?:\s+(?:(?:UTC|GMT)[+-]\d{1,2}(?::\d{2})?|[A-Z]{2,4}))?(?:\s+` + weekdayPattern + `)?\s*$`)
	reTrailingCompanion   = regexp.MustCompile(`(?i)\s+(?:with|w/)\s+\S.*$`)
	reTrailingPurpose     = regexp.MustCompile(`(?i)\s+(?:to\s+(?:discuss|review|talk|plan|prep|prepare|go\s+over|finalize|kick\s*off)|about|regarding|re:)\s+\S.*$`)
	reTrailingParen       = regexp.MustCompile(`\s*\(([^()]*)\)\s*$`)
	reTrailingHardSep     = regexp.MustCompile(`\s+(?:[|;]|[-–—])\s+.*$`)
	reTrailingOtherPrep   = regexp.MustCompile(`(?i)(?:\s+at\s+|\s+@\s*)\S.*$`)
	reParenNonPlaceSignal = regexp.MustCompile(`(?i)^(?:(?:[01]?\d|2[0-3]):[0-5]\d|(?:[1-9]|1[0-2])(?::[0-5]\d)?\s*` + meridiemPat + `|noon|midnight|` + weekdayPattern + `|today|tomorrow|tonight|tentative|optional|confirmed|cancell?ed|tbd|tba|rescheduled|updated|virtual|remote|in[- ]person|zoom|teams|meet)\b`)
	reCityStateComma      = regexp.MustCompile(`^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ.'\- ]+,\s*[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ.'\- ]*$`)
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
		if reClockTimeStart.MatchString(raw) || reApproxBareHour.MatchString(raw) || reSpelledTime.MatchString(raw) {
			continue
		}
		place := stripTrailingLocationClauses(raw, trig.prep)
		if !isValidExtractedLocation(place, trig, cleaned) {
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
	prevWord string
	noSpace  bool // true for attached "@Name" without a space after '@'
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
				prevWord, prevStart := previousWordWithPos(s, i)
				switch word {
				case "at":
					if !isAtBlockedByPrev(s, prevWord, prevStart) {
						triggers = append(triggers, prepTrigger{
							prep:     prepAt,
							startIdx: i,
							afterIdx: end + 1,
							prevWord: prevWord,
						})
					}
				case "near":
					if !nearBlockedPrevWords[prevWord] {
						triggers = append(triggers, prepTrigger{
							prep:     prepNear,
							startIdx: i,
							afterIdx: end + 1,
							prevWord: prevWord,
						})
					}
				case "in":
					if !inHardBlockedPrevWords[prevWord] {
						triggers = append(triggers, prepTrigger{
							prep:     prepIn,
							startIdx: i,
							afterIdx: end + 1,
							prevWord: prevWord,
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

func isAtBlockedByPrev(s, prevWord string, prevStart int) bool {
	if atBlockedPrevWords[prevWord] {
		return true
	}
	// Allow an intervening adverb before "at" (e.g. "Look closely at ...", "Look again at ...", "Look back at ...").
	if atInterveningAdverbs[prevWord] && prevStart > 0 {
		earlierWord, _ := previousWordWithPos(s, prevStart)
		if atBlockedPrevWords[earlierWord] {
			return true
		}
	}
	return false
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
	prevWord, _ := previousWordWithPos(s, idx)
	if s[after] == ' ' {
		return prepTrigger{
			prep:     prepAtSymbol,
			startIdx: idx,
			afterIdx: after + 1,
			prevWord: prevWord,
		}, true
	}

	// No space after '@' (e.g. "Coffee @Victrola" vs "@Sarah check this" / "Sync @Sarah" / "Review @Bob's PR").
	// Reject title-leading '@' without space (almost always a @mention).
	if idx == 0 || prevWord == "" {
		return prepTrigger{}, false
	}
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
		prevWord: prevWord,
		noSpace:  true,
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
	return !unicode.IsLetter(prev) && !unicode.IsDigit(prev) && prev != '\'' && prev != '’' && prev != '-'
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

func previousWordWithPos(s string, idx int) (string, int) {
	end := idx
	for end > 0 {
		r, size := utf8.DecodeLastRuneInString(s[:end])
		if unicode.IsSpace(r) || r == ',' || r == ':' || r == ';' || r == '(' || r == '[' || r == '"' || r == '\'' || r == '“' || r == '”' || r == '‘' || r == '’' {
			end -= size
			continue
		}
		break
	}
	start := end
	for start > 0 {
		r, size := utf8.DecodeLastRuneInString(s[:start])
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '/' || r == '-' || r == '\'' || r == '’' {
			start -= size
			continue
		}
		break
	}
	return strings.ToLower(s[start:end]), start
}

func stripTrailingLocationClauses(raw string, prep titleLocationPrep) string {
	s := strings.TrimSpace(raw)
	for range 8 {
		prev := s

		// Truncate at trailing URLs or parenthesized emails instead of discarding the venue.
		for _, re := range []*regexp.Regexp{reTrailingURL, reTrailingParenEmail} {
			if loc := re.FindStringIndex(s); loc != nil && loc[0] > 0 {
				s = strings.TrimSpace(s[:loc[0]])
			}
		}

		// For broader prepositions (in/near), stop before a subsequent "at"/"@" clause
		// (e.g., "Lunch in Chinatown at Tamarind Tree").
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
			reTrailingPrepTime,
			reTrailingOnDate,
			reTrailingRelDay,
			reTrailingWeekday,
			reTrailingDateLiteral,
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
	// Strip balanced surrounding ASCII or curly quotes.
	quotePairs := [][2]string{
		{`"`, `"`},
		{`'`, `'`},
		{"“", "”"},
		{"‘", "’"},
	}
	for {
		stripped := false
		for _, qp := range quotePairs {
			if strings.HasPrefix(s, qp[0]) && strings.HasSuffix(s, qp[1]) && len(s) > len(qp[0])+len(qp[1]) {
				s = strings.TrimSpace(s[len(qp[0]) : len(s)-len(qp[1])])
				stripped = true
			}
		}
		if !stripped {
			break
		}
	}

	// Trim leading unmatched quotes.
	for len(s) > 0 {
		first, size := utf8.DecodeRuneInString(s)
		if first == '"' || first == '“' || first == '”' || first == '‘' || first == '\'' {
			s = strings.TrimSpace(s[size:])
			continue
		}
		break
	}

	// Trim trailing non-place punctuation, preserving valid abbreviations like "St."
	// and balanced parentheses.
	for len(s) > 0 {
		last, size := utf8.DecodeLastRuneInString(s)
		switch last {
		case ',', ';', ':', '!', '?', '-', '–', '—', '"', '“', '”', '/', '|':
			s = strings.TrimSpace(s[:len(s)-size])
		case '\'', '’':
			// Keep trailing possessive apostrophe after 's' (e.g., "Friends'"), trim otherwise.
			before := s[:len(s)-size]
			if len(before) > 0 {
				prevR, _ := utf8.DecodeLastRuneInString(before)
				if prevR == 's' || prevR == 'S' {
					return s
				}
			}
			s = strings.TrimSpace(before)
		case '.':
			// Keep period when it terminates a known abbreviation like "St." or "Dr."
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

func isValidExtractedLocation(candidate string, trig prepTrigger, fullTitle string) bool {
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
		cleanTok := strings.Trim(tok, "()[]<>\"'“”‘’.,;:!?")
		if cleanTok == "" {
			continue
		}
		if reURLScheme.MatchString(cleanTok) || reWWWPrefix.MatchString(cleanTok) || reBareDomain.MatchString(cleanTok) || strings.ContainsRune(cleanTok, '@') {
			return false
		}
	}

	// Reject clock times, approximate times, spelled-out times, bare hours, numeric metrics,
	// dates, quarters, durations, and phone numbers.
	if reClockTimeStart.MatchString(candidate) ||
		reApproxBareHour.MatchString(candidate) ||
		reSpelledTime.MatchString(candidate) ||
		reBareHourOnly.MatchString(candidate) ||
		rePureNumberOrMetric.MatchString(candidate) ||
		reNumericDateStart.MatchString(candidate) ||
		reMonthDateStart.MatchString(candidate) ||
		reWeekdayTimeStart.MatchString(candidate) ||
		reRelDayDateStart.MatchString(candidate) ||
		reDurationStart.MatchString(candidate) ||
		reQuarterOnly.MatchString(candidate) ||
		rePhoneOnly.MatchString(candidate) {
		return false
	}

	lower := strings.ToLower(candidate)

	// Reject standalone date/time words, stopwords, video-call apps, and bare incomplete facility words.
	if len(tokens) == 1 {
		if dateOrTimeHeadWords[lower] || genericStopwords[lower] || bareIncompleteFacilityWords[lower] {
			return false
		}
	}
	if genericStopwordPhrases[lower] || videoCallApps[lower] {
		return false
	}

	// Extra mention guard for attached "@Name..." (without space after '@').
	if trig.prep == prepAtSymbol && trig.noSpace && looksLikeAttachedMention(tokens) {
		return false
	}

	// Check preposition-specific idiom blocklists and precision bounds.
	switch trig.prep {
	case prepAt, prepAtSymbol:
		if atBlockedExactIdioms[lower] || matchesBlockedPhrase(lower, atBlockedPrefixIdioms) {
			return false
		}
		// Reject phrases starting with a bare number unless they look like a real street address
		// or numbered venue (e.g., "123 Pine St", "5th Ave Cafe", "123 Oak Dr.").
		if unicode.IsDigit(firstRuneOf(candidate)) && !looksLikeStreetAddress(tokens) {
			return false
		}
		return true

	case prepIn:
		if inBlockedExactIdioms[lower] || matchesBlockedPhrase(lower, inBlockedPrefixIdioms) {
			return false
		}
		if unicode.IsDigit(firstRuneOf(candidate)) && !looksLikeStreetAddress(tokens) {
			return false
		}
		return looksLikeBoundedInPlace(candidate, tokens, trig, fullTitle)

	case prepNear:
		if nearBlockedExactIdioms[lower] || matchesBlockedPhrase(lower, nearBlockedPrefixIdioms) {
			return false
		}
		if unicode.IsDigit(firstRuneOf(candidate)) && !looksLikeStreetAddress(tokens) {
			return false
		}
		return looksLikeBoundedNearPlace(tokens)
	}

	return false
}

func looksLikeAttachedMention(tokens []string) bool {
	firstLower := strings.ToLower(strings.Trim(tokens[0], ".,;:!?\"'“”‘’()[]"))
	// Possessive "@Bob's PR" unless followed by a venue word (e.g., "@Joe's Bar").
	if (strings.HasSuffix(firstLower, "'s") || strings.HasSuffix(firstLower, "’s")) && len(tokens) >= 2 {
		if !hasVenueOrFacilityWord(tokens[1:]) {
			return true
		}
	}
	// Sentence-like mention ("@Sarah can you review the doc").
	if len(tokens) > 4 {
		return true
	}
	for _, tok := range tokens[1:] {
		w := strings.ToLower(strings.Trim(tok, ".,;:!?\"'“”‘’()[]"))
		if mentionSentenceWords[w] {
			return true
		}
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
	// Second token must not be a date/time, unit, timezone, meeting app, honorific, or connector word.
	second := strings.ToLower(strings.Trim(tokens[1], ".,;:!?"))
	if dateOrTimeHeadWords[second] ||
		nonStreetUnitWords[second] ||
		nonStreetConnectorWords[second] ||
		timezoneWords[second] ||
		videoCallApps[second] ||
		personHonorificWords[second] {
		return false
	}
	// Require an explicit street, address, or venue keyword so "Call at 9 Pacific",
	// "Meet at 3 Bob", and "Call at 2 Dr. Smith" never masquerade as street addresses.
	for i, tok := range tokens[1:] {
		clean := strings.ToLower(strings.Trim(tok, ".,;:!?\"'“”‘’()[]"))
		if clean == "" {
			continue
		}
		// "Dr." at tokens[1] is "Doctor", not "Drive" (e.g. "2 Dr. Smith" vs "123 Oak Dr.").
		if clean == "dr" && i == 0 {
			continue
		}
		if venueOrFacilityWords[clean] || extraAddressKeywords[clean] {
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

func hasVenueOrFacilityWord(tokens []string) bool {
	for _, tok := range tokens {
		w := strings.ToLower(strings.Trim(tok, ".,;:!?\"'“”‘’()[]"))
		if venueOrFacilityWords[w] {
			return true
		}
	}
	return false
}

// looksLikeBoundedInPlace enforces strict high-precision bounding for "in":
//   - Explicit street addresses or venue/room/facility phrases (e.g. "in room 4B",
//     "in Conference Room A", "in Private Dining Room", "Workshop in Room 4B") match.
//   - Proper-noun geographic phrases ("Dinner in Ballard", "Offsite in Portland, OR")
//     match ONLY when the preceding context is not a topic/software/finance/engineering
//     head word, no token is a known non-place tech/currency/UI/topic word, and either
//     the phrase has City, State comma form or the title prefix implies a physical event.
func looksLikeBoundedInPlace(candidate string, tokens []string, trig prepTrigger, fullTitle string) bool {
	if looksLikeStreetAddress(tokens) {
		return true
	}
	if hasVenueOrFacilityWord(tokens) {
		return true
	}
	if inTopicPrevWords[trig.prevWord] {
		return false
	}
	if !isProperNounPlaceShape(tokens) {
		return false
	}
	for _, tok := range tokens {
		w := strings.ToLower(strings.Trim(tok, ".,;:!?\"'“”‘’()[]"))
		if nonPlaceProperNouns[w] {
			return false
		}
	}
	if reCityStateComma.MatchString(candidate) {
		return true
	}
	return titlePrefixImpliesPhysicalEvent(fullTitle[:trig.startIdx])
}

func looksLikeBoundedNearPlace(tokens []string) bool {
	if looksLikeStreetAddress(tokens) {
		return true
	}
	if hasVenueOrFacilityWord(tokens) {
		return true
	}
	if !isProperNounPlaceShape(tokens) {
		return false
	}
	for _, tok := range tokens {
		w := strings.ToLower(strings.Trim(tok, ".,;:!?\"'“”‘’()[]"))
		if nonPlaceProperNouns[w] {
			return false
		}
	}
	return true
}

func isProperNounPlaceShape(tokens []string) bool {
	sigCount := 0
	for i, tok := range tokens {
		clean := strings.Trim(tok, ".,;:!?\"'“”‘’()[]")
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

func titlePrefixImpliesPhysicalEvent(prefix string) bool {
	for _, rawTok := range strings.Fields(prefix) {
		w := strings.ToLower(strings.Trim(rawTok, ".,;:!?\"'“”‘’()[]-–—"))
		if inPlaceContextWords[w] {
			return true
		}
	}
	return false
}

var atSymbolMentionPrevWords = map[string]bool{
	"with":       true,
	"w/":         true,
	"ping":       true,
	"cc":         true,
	"bcc":        true,
	"ask":        true,
	"dm":         true,
	"message":    true,
	"msg":        true,
	"email":      true,
	"mail":       true,
	"call":       true,
	"for":        true,
	"from":       true,
	"to":         true,
	"by":         true,
	"tag":        true,
	"notify":     true,
	"assign":     true,
	"assigned":   true,
	"mention":    true,
	"hey":        true,
	"hi":         true,
	"hello":      true,
	"dear":       true,
	"thanks":     true,
	"thank":      true,
	"thx":        true,
	"fyi":        true,
	"review":     true,
	"sync":       true,
	"check":      true,
	"confirm":    true,
	"update":     true,
	"follow":     true,
	"followup":   true,
	"follow-up":  true,
	"help":       true,
	"need":       true,
	"needs":      true,
	"waiting":    true,
	"wait":       true,
	"see":        true,
	"chat":       true,
	"talk":       true,
	"speak":      true,
	"1:1":        true,
	"1-1":        true,
	"one-on-one": true,
}

var mentionSentenceWords = map[string]bool{
	"can": true, "could": true, "would": true, "please": true, "will": true,
	"should": true, "check": true, "review": true, "send": true, "share": true,
	"fix": true, "look": true, "take": true, "make": true, "do": true, "did": true,
	"has": true, "have": true, "is": true, "are": true, "was": true, "were": true,
	"you": true, "your": true, "we": true, "this": true, "that": true,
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
	"pricing":      true,
	"priced":       true,
	"valued":       true,
	"capped":       true,
	"rated":        true,
	"sold":         true,
	"selling":      true,
}

var atInterveningAdverbs = map[string]bool{
	"again": true, "closely": true, "back": true, "briefly": true, "hard": true,
	"directly": true, "straight": true, "carefully": true, "deeply": true,
	"further": true, "more": true, "better": true, "really": true, "just": true,
	"only": true, "even": true, "right": true, "well": true, "down": true,
	"up": true, "over": true, "ahead": true, "forward": true,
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

// inHardBlockedPrevWords are phrasal verbs, engineering defects, and abstract nouns
// where "in <X>" is never a physical location.
var inHardBlockedPrevWords = map[string]bool{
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
	"login":         true,
	"signin":        true,
	"logout":        true,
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
	"crash":         true,
	"crashes":       true,
	"fix":           true,
	"fixed":         true,
	"fixing":        true,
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
	"payment":       true,
	"payments":      true,
	"invoice":       true,
	"billing":       true,
	"payout":        true,
	"refund":        true,
	"deposit":       true,
	"price":         true,
	"pricing":       true,
	"quote":         true,
	"all":           true,
}

// inTopicPrevWords block bare proper-noun candidates after "in" (e.g., "Workshop in Machine Learning",
// "Demo in Figma") while still allowing explicit rooms/facilities ("Workshop in Room 4B").
var inTopicPrevWords = map[string]bool{
	"workshop": true, "course": true, "training": true, "class": true,
	"seminar": true, "lesson": true, "tutorial": true, "bootcamp": true,
	"degree": true, "certification": true, "demo": true, "prototype": true,
	"design": true, "mockup": true, "wireframe": true, "draft": true,
	"document": true, "doc": true, "sheet": true, "spreadsheet": true,
	"slide": true, "slides": true, "deck": true, "presentation": true,
}

// inPlaceContextWords are event/social/travel words in the title prefix that
// make a following proper-noun phrase after "in" unambiguously geographic
// (e.g., "Dinner in Ballard", "Offsite in Seattle", "Trip in Tokyo").
var inPlaceContextWords = map[string]bool{
	"lunch": true, "dinner": true, "breakfast": true, "brunch": true,
	"coffee": true, "drinks": true, "happy": true, "meet": true,
	"meeting": true, "meetup": true, "standup": true, "sync": true,
	"offsite": true, "retreat": true, "conference": true, "summit": true,
	"party": true, "celebration": true, "wedding": true, "rehearsal": true,
	"reception": true, "concert": true, "show": true, "game": true,
	"match": true, "hike": true, "run": true, "walk": true, "ride": true,
	"picnic": true, "bbq": true, "barbecue": true, "tasting": true,
	"tour": true, "trip": true, "flight": true, "stay": true, "hotel": true,
	"vacation": true, "holiday": true, "visit": true, "appointment": true,
	"interview": true, "chat": true, "catchup": true, "catch-up": true,
	"hangout": true, "gathering": true, "reunion": true, "festival": true,
	"expo": true, "fair": true, "gala": true, "banquet": true,
	"fundraiser": true, "photoshoot": true, "service": true, "ceremony": true,
	"memorial": true, "kickoff": true, "weekend": true, "night": true,
	"date": true, "family": true, "team": true, "board": true,
	"all-hands": true, "townhall": true, "event": true, "session": true,
}

var atBlockedExactIdioms = map[string]bool{
	"best": true, "worst": true, "first": true, "last": true,
	"present": true, "hand": true, "large": true, "ease": true,
	"peace": true, "war": true, "odds": true, "fault": true,
	"rest": true, "play": true, "bay": true, "will": true,
	"heart": true, "core": true, "issue": true, "speed": true,
	"cost": true, "par": true, "discount": true, "premium": true,
	"full": true, "half": true, "maximum": true, "minimum": true,
	"peak": true, "zero": true, "infinity": true, "glance": true,
	"times": true, "loggerheads": true, "liberty": true, "leisure": true,
	"pains": true, "sea": true, "anchor": true, "attention": true,
	"night": true, "dawn": true, "dusk": true, "sunrise": true,
	"sunset": true, "daybreak": true, "twilight": true, "midday": true,
	"lunchtime": true, "dinnertime": true, "bedtime": true,
}

var atBlockedPrefixIdioms = []string{
	"risk", "length", "all", "least", "most", "once", "scale", "capacity",
	"stake", "random", "a glance", "a loss", "a distance", "a premium",
	"a discount", "a minimum", "a maximum", "a time", "a standstill",
	"a crossroads", "a stretch", "a rate", "a decision", "a conclusion",
	"a consensus", "an agreement", "a compromise", "the moment", "the time",
	"the same time", "the end", "the start", "the beginning", "the top",
	"the bottom", "the latest", "the earliest", "the very least",
	"the expense", "the mercy", "the forefront", "the helm", "the ready",
	"the request", "any rate", "any cost", "any time", "any point",
	"this point", "this time", "this stage", "this rate", "that point",
	"that time", "that stage", "that rate", "some point", "no cost",
	"no charge", "no point", "every turn", "short notice", "face value",
	"arm's length", "arms length", "your earliest", "my earliest",
	"our earliest",
}

var inBlockedExactIdioms = map[string]bool{
	"review": true, "detail": true, "depth": true, "general": true,
	"particular": true, "fact": true, "case": true, "touch": true,
	"sync": true, "mind": true, "line": true, "order": true,
	"charge": true, "house": true, "full": true, "part": true,
	"place": true, "question": true, "focus": true, "scope": true,
	"transit": true, "motion": true, "flight": true, "production": true,
	"staging": true, "dev": true, "beta": true, "draft": true,
	"stock": true, "store": true, "brief": true, "short": true,
	"summary": true, "theory": true, "practice": true, "trouble": true,
	"doubt": true, "error": true, "effect": true, "force": true,
	"check": true, "half": true, "total": true, "private": true,
	"public": true, "common": true, "favor": true, "favour": true,
	"support": true, "response": true, "preparation": true, "honor": true,
	"honour": true, "memory": true, "celebration": true, "search": true,
	"need": true, "lieu": true, "turn": true, "return": true,
	"parallel": true, "sequence": true, "tandem": true, "collaboration": true,
	"partnership": true, "conjunction": true, "addition": true, "contrast": true,
	"comparison": true, "reality": true, "truth": true, "writing": true,
	"print": true, "code": true, "advance": true, "time": true,
	"spring": true, "summer": true, "fall": true, "autumn": true, "winter": true,
}

var inBlockedPrefixIdioms = []string{
	"person", "progress", "a bit", "a moment", "a rush", "a hurry", "a row",
	"the morning", "the afternoon", "the evening", "the night",
	"the future", "the past", "the meantime", "the loop", "the dark",
	"the works", "the pipeline", "the background", "the middle", "the end",
	"the beginning", "the spring", "the summer", "the fall", "the autumn",
	"the winter", "lieu of", "favor of", "favour of", "support of",
	"response to", "honor of", "honour of", "memory of", "search of",
	"need of", "terms of", "spite of", "front of", "charge of", "case of",
	"addition to", "contrast to", "comparison to", "order to",
}

var nearBlockedExactIdioms = map[string]bool{
	"zero": true, "completion": true, "end": true, "deadline": true,
	"capacity": true, "limit": true, "max": true, "min": true,
	"impossible": true, "perfect": true, "final": true,
}

var nearBlockedPrefixIdioms = []string{
	"term", "future", "miss", "the end", "the deadline", "the limit",
	"the top", "the bottom", "the start", "the beginning",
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
	"may":  true,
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
	"around": true, "about": true, "approx": true, "approximately": true,
	"roughly": true, "exactly": true, "nearly": true, "almost": true,
	"from": true, "by": true, "until": true, "til": true, "till": true,
	"between": true, "starting": true, "beginning": true,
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

var videoCallApps = map[string]bool{
	"zoom": true, "teams": true, "microsoft teams": true, "ms teams": true,
	"google meet": true, "meet": true, "webex": true, "jitsi": true,
	"whereby": true, "discord": true, "slack": true, "slack huddle": true,
	"huddle": true, "skype": true, "facetime": true, "whatsapp": true,
	"phone": true, "call": true, "video": true, "video call": true,
	"online": true, "virtual": true, "remote": true,
}

var bareIncompleteFacilityWords = map[string]bool{
	"gate": true, "building": true, "bldg": true, "room": true,
	"suite": true, "ste": true, "floor": true, "unit": true,
	"apt": true, "terminal": true, "pier": true, "dock": true,
	"bay": true, "track": true, "platform": true, "booth": true,
	"table": true, "lot": true, "stage": true, "studio": true,
}

var timezoneWords = map[string]bool{
	"pacific": true, "eastern": true, "central": true, "mountain": true,
	"atlantic": true, "alaska": true, "hawaii": true,
	"utc": true, "gmt": true, "est": true, "edt": true, "cst": true, "cdt": true,
	"mst": true, "mdt": true, "pst": true, "pdt": true, "pt": true, "et": true,
	"ct": true, "mt": true, "cet": true, "cest": true, "eet": true, "eest": true,
	"wet": true, "west": true, "bst": true, "ist": true, "jst": true, "kst": true,
	"sgt": true, "hkt": true, "aest": true, "aedt": true, "acst": true, "awst": true,
	"nzst": true, "nzdt": true,
}

var personHonorificWords = map[string]bool{
	"dr": true, "mr": true, "mrs": true, "ms": true, "prof": true,
}

var nonStreetUnitWords = map[string]bool{
	"am": true, "pm": true, "a.m": true, "p.m": true,
	"min": true, "mins": true, "minute": true, "minutes": true,
	"hr": true, "hrs": true, "hour": true, "hours": true,
	"sec": true, "secs": true, "second": true, "seconds": true,
	"day": true, "days": true, "week": true, "weeks": true,
	"month": true, "months": true, "year": true, "years": true,
	"percent": true, "dollars": true, "usd": true, "eur": true,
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
	"loop": true, "alley": true, "walk": true, "row": true, "pk": true,
	"parkway": true, "highway": true, "apt": true, "unit": true, "fl": true,
	"rm": true, "broadway": true, "pike": true,
}

var venueOrFacilityWords = map[string]bool{
	"room": true, "conference": true, "suite": true, "ste": true,
	"floor": true, "building": true, "bldg": true, "hall": true,
	"office": true, "lobby": true, "auditorium": true, "ballroom": true,
	"studio": true, "campus": true, "park": true, "plaza": true,
	"square": true, "downtown": true, "uptown": true, "midtown": true,
	"cafe": true, "café": true, "coffee": true, "restaurant": true,
	"bar": true, "pub": true, "bistro": true, "bakery": true,
	"brewery": true, "brewing": true, "deli": true, "diner": true,
	"grill": true, "kitchen": true, "lounge": true, "tavern": true,
	"pizzeria": true, "taqueria": true, "trattoria": true, "roasters": true,
	"roastery": true, "sushi": true, "ramen": true, "doughnuts": true,
	"donuts": true, "hotel": true, "inn": true, "lodge": true,
	"airport": true, "station": true, "terminal": true, "library": true,
	"museum": true, "gallery": true, "church": true, "temple": true,
	"mosque": true, "synagogue": true, "clinic": true, "hospital": true,
	"gym": true, "club": true, "theater": true, "theatre": true,
	"cinema": true, "mall": true, "market": true, "garden": true,
	"gardens": true, "house": true, "center": true, "centre": true,
	"tower": true, "commons": true, "patio": true, "terrace": true,
	"rooftop": true, "courtyard": true, "pier": true, "dock": true,
	"beach": true, "trail": true, "lake": true, "bridge": true,
	"garage": true, "lab": true, "hq": true, "raceway": true,
	"harbor": true, "harbour": true, "st": true, "street": true,
	"ave": true, "avenue": true, "rd": true, "road": true, "blvd": true,
	"boulevard": true, "dr": true, "drive": true, "ln": true, "lane": true,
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
	"chrome": true, "firefox": true, "safari": true, "edge": true,
	"figma": true, "excel": true, "word": true, "powerpoint": true,
	"notion": true, "slack": true, "jira": true, "linear": true,
	"zoom": true, "teams": true, "meet": true,
	"eur": true, "usd": true, "gbp": true, "jpy": true, "cad": true,
	"aud": true, "chf": true, "btc": true, "eth": true,
	"page": true, "screen": true, "tab": true, "modal": true, "dialog": true,
	"settings": true, "profile": true, "dashboard": true, "sidebar": true,
	"service": true, "module": true, "package": true, "app": true,
	"learning": true, "science": true, "aid": true, "engineering": true,
	"analytics": true, "marketing": true, "finance": true, "accounting": true,
	"english": true, "spanish": true, "french": true, "german": true,
	"chinese": true, "japanese": true, "korean": true,
}
