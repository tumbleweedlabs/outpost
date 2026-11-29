package drive

import (
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const driveFTSUserColumns = "{name rel_path extension media_category body_text}"

type parsedSearchQuery struct {
	positiveTerms       []fts.Term
	excludedTerms       []fts.Term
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

	for _, lex := range fts.Lex(opts.Query) {
		if lex.Quoted {
			addSearchTextTerm(&parsed, lex.Text, true, lex.Negated)
			continue
		}
		if key, val, ok := splitFilterOperator(lex.Text); ok {
			if applyFilterOperator(&parsed, key, val, lex.Negated) {
				continue
			}
		}
		addSearchTextTerm(&parsed, lex.Text, false, lex.Negated)
	}

	return parsed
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
	tokens := fts.Tokenize(raw)
	if len(tokens) == 0 {
		return
	}
	term := fts.Term{Tokens: tokens, Phrase: phrase}
	if negated {
		parsed.excludedTerms = append(parsed.excludedTerms, term)
	} else {
		parsed.positiveTerms = append(parsed.positiveTerms, term)
	}
	parsed.hasUserFilter = true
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
	return fts.Match(wsToken, driveFTSUserColumns, parsed.positiveTerms, parsed.excludedTerms)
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
