package fts

import (
	"encoding/hex"
	"strings"
	"unicode"
	"unicode/utf8"
)

type Term struct {
	Tokens []string
	Phrase bool
}

type Lexeme struct {
	Text    string
	Quoted  bool
	Negated bool
}

// Lex splits a query into text, quoted phrases, and exclusions.
func Lex(raw string) []Lexeme {
	var lexemes []Lexeme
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
				lexemes = append(lexemes, Lexeme{Text: text, Quoted: true, Negated: negated})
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
			lexemes = append(lexemes, Lexeme{Text: token, Quoted: false, Negated: negated})
		}
	}
	return lexemes
}

// Tokenize splits raw text along the same token boundaries as
// SQLite FTS5's unicode61 tokenizer (letters, digits, and combining marks stay
// inside tokens; punctuation and whitespace split tokens). Because quotes,
// colons, operators, and wildcards are never emitted, the resulting tokens are
// safe to quote inside an FTS5 MATCH expression.
func Tokenize(raw string) []string {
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

// Match scopes every search term to fixed columns and intersects with the authenticated Workspace.
func Match(wsToken, userColumns string, positive, excluded []Term) string {
	base := "ws_token : " + wsToken
	if len(positive) > 0 {
		parts := make([]string, 0, len(positive)+1)
		parts = append(parts, base)
		for _, term := range positive {
			parts = append(parts, formatTerm(userColumns, term, !term.Phrase))
		}
		base = strings.Join(parts, " AND ")
	}
	if len(excluded) == 0 {
		return base
	}
	excl := make([]string, 0, len(excluded))
	for _, term := range excluded {
		excl = append(excl, formatTerm(userColumns, term, false))
	}
	return "(" + base + ") NOT (" + strings.Join(excl, " OR ") + ")"
}

func formatTerm(userColumns string, term Term, prefix bool) string {
	if len(term.Tokens) == 1 {
		if !prefix {
			return userColumns + ` : "` + term.Tokens[0] + `"`
		}
		return userColumns + ` : "` + term.Tokens[0] + `"*`
	}
	parts := make([]string, len(term.Tokens))
	for i, tok := range term.Tokens {
		if prefix && i == len(term.Tokens)-1 {
			parts[i] = `"` + tok + `"*`
		} else {
			parts[i] = `"` + tok + `"`
		}
	}
	return userColumns + " : (" + strings.Join(parts, " + ") + ")"
}

// WorkspaceToken encodes workspaceID into an indivisible lowercase ASCII
// token for FTS5's unicode61 tokenizer, guaranteeing a 1:1 mapping with zero
// punctuation splits or syntax injection surface.
func WorkspaceToken(workspaceID string) string {
	return "ws" + hex.EncodeToString([]byte(workspaceID))
}
