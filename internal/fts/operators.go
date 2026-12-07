package fts

import "strings"

// ColumnTerm is a search term scoped to its own columns, such as the text of
// a from: operator, which searches only the sender.
type ColumnTerm struct {
	// Columns is an FTS5 column filter such as "{sender}".
	Columns string
	Term
	// Alternatives holds optional OR-ed terms in the same Columns, e.g. matching
	// both a raw prefix like T-1* and its canonical T-01 ref in text.
	Alternatives []Term
}

// MatchColumns is Match for terms that each carry their own columns. Every
// term is still intersected with the authenticated Workspace token.
func MatchColumns(wsToken string, positive, excluded []ColumnTerm) string {
	base := "ws_token : " + wsToken
	if len(positive) > 0 {
		parts := make([]string, 0, len(positive)+1)
		parts = append(parts, base)
		for _, term := range positive {
			parts = append(parts, formatColumnTerm(term, true))
		}
		base = strings.Join(parts, " AND ")
	}
	if len(excluded) == 0 {
		return base
	}
	excl := make([]string, 0, len(excluded))
	for _, term := range excluded {
		excl = append(excl, formatColumnTerm(term, false))
	}
	return "(" + base + ") NOT (" + strings.Join(excl, " OR ") + ")"
}

func formatColumnTerm(ct ColumnTerm, allowPrefix bool) string {
	if len(ct.Alternatives) == 0 {
		return formatTerm(ct.Columns, ct.Term, allowPrefix && !ct.Phrase)
	}
	parts := make([]string, 0, 1+len(ct.Alternatives))
	parts = append(parts, formatTerm(ct.Columns, ct.Term, allowPrefix && !ct.Phrase))
	for _, alt := range ct.Alternatives {
		parts = append(parts, formatTerm(ct.Columns, alt, allowPrefix && !alt.Phrase))
	}
	return "(" + strings.Join(parts, " OR ") + ")"
}

// MatchAnyPhrase matches documents in the Workspace where any one of the
// phrases appears in columns, such as "{sender recipients}". Each phrase is
// matched whole, with no prefix.
func MatchAnyPhrase(wsToken, columns string, phrases [][]string) string {
	parts := make([]string, len(phrases))
	for i, tokens := range phrases {
		parts[i] = formatTerm(columns, Term{Tokens: tokens, Phrase: true}, false)
	}
	return "ws_token : " + wsToken + " AND (" + strings.Join(parts, " OR ") + ")"
}

// SplitOperator splits an unquoted lexeme such as from:samira or
// folder:"Project notes" into a lowercase key and its unquoted value. It
// reports false when the lexeme has no key or no value, so the caller can
// search it as text.
func SplitOperator(text string) (key, value string, quoted, ok bool) {
	colon := strings.IndexByte(text, ':')
	if colon <= 0 {
		return "", "", false, false
	}
	key = strings.ToLower(text[:colon])
	value = text[colon+1:]
	if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
		value, quoted = value[1:len(value)-1], true
	} else {
		value = strings.Trim(value, `"`)
	}
	if strings.TrimSpace(value) == "" {
		return "", "", false, false
	}
	return key, value, quoted, true
}
