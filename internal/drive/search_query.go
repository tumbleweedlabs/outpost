package drive

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

const driveFTSUserColumns = "{name rel_path extension media_category body_text}"

type searchTerm struct {
	tokens []string
	phrase bool
}

type parsedSearchQuery struct {
	positiveTerms       []searchTerm
	excludedTerms       []searchTerm
	includeTypes        []string
	excludeTypes        []string
	includeExts         []string
	excludeExts         []string
	includeExactFolders []string
	includeFolders      []string
	excludeFolders      []string
	inTrash             bool
	includeHidden       bool
	onlyHidden          bool
	onlyStarred         bool
	hasUserFilter       bool
}

type rawLexeme struct {
	text    string
	quoted  bool
	negated bool
}

func parseSearchQuery(opts SearchOptions) parsedSearchQuery {
	var parsed parsedSearchQuery

	if opts.InTrash {
		parsed.inTrash = true
		parsed.hasUserFilter = true
	}
	if opts.IncludeHidden {
		parsed.includeHidden = true
		parsed.hasUserFilter = true
	}
	if opts.Type != "" {
		for part := range strings.SplitSeq(opts.Type, ",") {
			if norm := normalizeTypeFilter(part); norm != "" {
				parsed.includeTypes = appendUnique(parsed.includeTypes, norm)
				parsed.hasUserFilter = true
			}
		}
	}
	if opts.Ext != "" {
		for part := range strings.SplitSeq(opts.Ext, ",") {
			if norm := normalizeExtFilter(part); norm != "" {
				parsed.includeExts = appendUnique(parsed.includeExts, norm)
				parsed.hasUserFilter = true
			}
		}
	}
	if folder := normalizeFolderFilter(opts.Folder); folder != "" {
		parsed.includeFolders = appendUnique(parsed.includeFolders, folder)
		parsed.hasUserFilter = true
	}
	if opts.FolderID != "" {
		parsed.hasUserFilter = true
	}

	for _, lex := range lexSearchQuery(opts.Query) {
		if lex.quoted {
			addSearchTextTerm(&parsed, lex.text, true, lex.negated)
			continue
		}
		if key, val, ok := splitFilterOperator(lex.text); ok {
			if applyFilterOperator(&parsed, key, val, lex.negated) {
				continue
			}
		}
		addSearchTextTerm(&parsed, lex.text, false, lex.negated)
	}

	return parsed
}

func lexSearchQuery(raw string) []rawLexeme {
	var lexemes []rawLexeme
	i := 0
	n := len(raw)
	for i < n {
		for i < n {
			r, size := utf8.DecodeRuneInString(raw[i:])
			if !unicode.IsSpace(r) {
				break
			}
			i += size
		}
		if i >= n {
			break
		}
		negated := false
		if raw[i] == '-' && i+1 < n {
			next, _ := utf8.DecodeRuneInString(raw[i+1:])
			if !unicode.IsSpace(next) {
				negated = true
				i++
			}
		}
		if raw[i] == '"' {
			i++
			start := i
			for i < n && raw[i] != '"' {
				i++
			}
			text := raw[start:i]
			if i < n && raw[i] == '"' {
				i++
			}
			if strings.TrimSpace(text) != "" {
				lexemes = append(lexemes, rawLexeme{text: text, quoted: true, negated: negated})
			}
			continue
		}
		start := i
		for i < n {
			r, size := utf8.DecodeRuneInString(raw[i:])
			if unicode.IsSpace(r) {
				break
			}
			if raw[i] == '"' {
				// Support operator with quoted value such as folder:"My Folder/Sub".
				i++
				for i < n && raw[i] != '"' {
					i++
				}
				if i < n && raw[i] == '"' {
					i++
				}
				continue
			}
			i += size
		}
		token := raw[start:i]
		if token != "" {
			lexemes = append(lexemes, rawLexeme{text: token, quoted: false, negated: negated})
		}
	}
	return lexemes
}

func splitFilterOperator(token string) (key, val string, ok bool) {
	colon := strings.IndexByte(token, ':')
	if colon <= 0 {
		return "", "", false
	}
	key = strings.ToLower(token[:colon])
	val = token[colon+1:]
	if len(val) >= 2 && val[0] == '"' && val[len(val)-1] == '"' {
		val = val[1 : len(val)-1]
	} else {
		val = strings.TrimPrefix(val, "\"")
		val = strings.TrimSuffix(val, "\"")
	}
	switch key {
	case "type", "ext", "folder", "tag", "in", "is", "include":
		if strings.TrimSpace(val) == "" {
			return "", "", false
		}
		return key, val, true
	default:
		return "", "", false
	}
}

func applyFilterOperator(parsed *parsedSearchQuery, key, val string, negated bool) bool {
	switch key {
	case "type":
		norm := normalizeTypeFilter(val)
		if norm == "" {
			return false
		}
		if negated {
			parsed.excludeTypes = appendUnique(parsed.excludeTypes, norm)
		} else {
			parsed.includeTypes = appendUnique(parsed.includeTypes, norm)
		}
		parsed.hasUserFilter = true
		return true
	case "ext":
		norm := normalizeExtFilter(val)
		if norm == "" {
			return false
		}
		if negated {
			parsed.excludeExts = appendUnique(parsed.excludeExts, norm)
		} else {
			parsed.includeExts = appendUnique(parsed.includeExts, norm)
		}
		parsed.hasUserFilter = true
		return true
	case "folder":
		norm := normalizeFolderFilter(val)
		if norm == "" {
			return false
		}
		if negated {
			parsed.excludeFolders = appendUnique(parsed.excludeFolders, norm)
		} else {
			parsed.includeFolders = appendUnique(parsed.includeFolders, norm)
		}
		parsed.hasUserFilter = true
		return true
	case "in":
		switch strings.ToLower(strings.TrimSpace(val)) {
		case "trash":
			if !negated {
				parsed.inTrash = true
				parsed.hasUserFilter = true
			}
			return true
		case "hidden":
			if !negated {
				parsed.includeHidden = true
				parsed.hasUserFilter = true
			}
			return true
		}
		return false
	case "is":
		switch strings.ToLower(strings.TrimSpace(val)) {
		case "hidden":
			if !negated {
				parsed.includeHidden = true
				parsed.onlyHidden = true
				parsed.hasUserFilter = true
			}
			return true
		case "starred":
			if !negated {
				parsed.onlyStarred = true
				parsed.hasUserFilter = true
			}
			return true
		case "trash":
			if !negated {
				parsed.inTrash = true
				parsed.hasUserFilter = true
			}
			return true
		}
		return false
	case "include":
		switch strings.ToLower(strings.TrimSpace(val)) {
		case "hidden":
			if !negated {
				parsed.includeHidden = true
				parsed.hasUserFilter = true
			}
			return true
		case "trash":
			if !negated {
				parsed.inTrash = true
				parsed.hasUserFilter = true
			}
			return true
		}
		return false
	default:
		return false
	}
}

func addSearchTextTerm(parsed *parsedSearchQuery, raw string, phrase, negated bool) {
	tokens := extractUnicode61Tokens(raw)
	if len(tokens) == 0 {
		return
	}
	term := searchTerm{tokens: tokens, phrase: phrase}
	if negated {
		parsed.excludedTerms = append(parsed.excludedTerms, term)
	} else {
		parsed.positiveTerms = append(parsed.positiveTerms, term)
	}
	parsed.hasUserFilter = true
}

// extractUnicode61Tokens splits raw text along the same token boundaries as
// SQLite FTS5's unicode61 tokenizer (letters, digits, and combining marks stay
// inside tokens; punctuation and whitespace split tokens). Because quotes,
// colons, operators, and wildcards are never emitted, the resulting tokens are
// safe to quote inside an FTS5 MATCH expression.
func extractUnicode61Tokens(raw string) []string {
	var tokens []string
	var cur strings.Builder
	for _, r := range raw {
		if unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.IsMark(r) {
			cur.WriteRune(r)
			continue
		}
		if cur.Len() > 0 {
			tokens = append(tokens, cur.String())
			cur.Reset()
		}
	}
	if cur.Len() > 0 {
		tokens = append(tokens, cur.String())
	}
	return tokens
}

func normalizeFolderFilter(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.ReplaceAll(trimmed, "\\", "/")
	trimmed = strings.Trim(trimmed, "/")
	if trimmed == "" || trimmed == "." {
		return ""
	}
	parts := strings.Split(trimmed, "/")
	clean := make([]string, 0, len(parts))
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			continue
		}
		clean = append(clean, p)
	}
	return strings.Join(clean, "/")
}

func appendUnique(items []string, value string) []string {
	if slices.Contains(items, value) {
		return items
	}
	return append(items, value)
}

// buildDriveFTSMatch builds a sanitized SQLite FTS5 MATCH expression that
// unconditionally intersects with the auth-derived ws_token and scopes all user
// terms strictly to metadata/content columns (never ws_token).
func buildDriveFTSMatch(wsToken string, parsed parsedSearchQuery) string {
	return buildFTSMatch(wsToken, driveFTSUserColumns, parsed)
}

func buildFTSMatch(wsToken, userColumns string, parsed parsedSearchQuery) string {
	base := "ws_token : " + wsToken
	if len(parsed.positiveTerms) > 0 {
		parts := make([]string, 0, len(parsed.positiveTerms)+1)
		parts = append(parts, base)
		for _, term := range parsed.positiveTerms {
			parts = append(parts, formatFTSTerm(userColumns, term, !term.phrase))
		}
		base = strings.Join(parts, " AND ")
	}
	if len(parsed.excludedTerms) == 0 {
		return base
	}
	excl := make([]string, 0, len(parsed.excludedTerms))
	for _, term := range parsed.excludedTerms {
		excl = append(excl, formatFTSTerm(userColumns, term, false))
	}
	return "(" + base + ") NOT (" + strings.Join(excl, " OR ") + ")"
}

func formatFTSTerm(userColumns string, term searchTerm, prefix bool) string {
	if len(term.tokens) == 1 {
		if !prefix {
			return userColumns + ` : "` + term.tokens[0] + `"`
		}
		return userColumns + ` : "` + term.tokens[0] + `"*`
	}
	parts := make([]string, len(term.tokens))
	for i, tok := range term.tokens {
		if prefix && i == len(term.tokens)-1 {
			parts[i] = `"` + tok + `"*`
		} else {
			parts[i] = `"` + tok + `"`
		}
	}
	return userColumns + " : (" + strings.Join(parts, " + ") + ")"
}

func searchCursorFingerprint(workspaceID string, opts SearchOptions, sort string) string {
	return searchFingerprint(
		workspaceID,
		opts.Query,
		opts.Type,
		opts.Ext,
		opts.Folder,
		opts.FolderID,
		boolString(opts.InTrash),
		boolString(opts.IncludeHidden),
		sort,
	)
}

func searchFingerprint(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)[:12])
}

func boolString(v bool) string {
	if v {
		return "1"
	}
	return "0"
}
