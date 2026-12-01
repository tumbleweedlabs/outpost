package mailhtml

import (
	"strings"

	"github.com/tdewolff/parse/v2"
	"github.com/tdewolff/parse/v2/css"
)

// The CSS sanitizer works on the token stream from tdewolff's lexer and
// re-serializes only what it understands: style rules with simple
// selectors, @media blocks, and declarations whose property, functions and
// URLs are on the allowlist. Anything else in a rule drops that rule or
// declaration. No token containing a backslash escape survives outside a
// string, and "<" never reaches the output, so a stylesheet can't close its
// <style> element.

type cssTok struct {
	tt   css.TokenType
	data string
}

// maxMediaDepth bounds @media nesting.
const maxMediaDepth = 4

// maxCSSTokens bounds the work spent on one stylesheet or style attribute.
const maxCSSTokens = 1 << 20

func lexCSS(src string) []cssTok {
	l := css.NewLexer(parse.NewInputString(src))
	var toks []cssTok
	for len(toks) < maxCSSTokens {
		tt, data := l.Next()
		switch tt {
		case css.ErrorToken:
			return toks
		case css.CommentToken:
			// A comment separates tokens. Dropping it outright would let the
			// serializer glue neighbours into something new, such as an
			// identifier and "(" into a url( function, so it becomes a space.
			if n := len(toks); n == 0 || toks[n-1].tt != css.WhitespaceToken {
				toks = append(toks, cssTok{css.WhitespaceToken, " "})
			}
			continue
		}
		toks = append(toks, cssTok{tt, string(data)})
	}
	return toks
}

// stylesheet sanitizes the content of a <style> element.
func (s *sanitizer) stylesheet(src string) string {
	p := &cssParser{s: s, toks: lexCSS(src)}
	var b strings.Builder
	p.rules(&b, 0)
	return b.String()
}

// declarations sanitizes a style attribute.
func (s *sanitizer) declarations(src string) string {
	return s.declarationList(lexCSS(src))
}

type cssParser struct {
	s    *sanitizer
	toks []cssTok
	i    int
}

func (p *cssParser) eof() bool { return p.i >= len(p.toks) }

// rules reads rules until the end of input, or the closing brace of the
// block it was called for (which it consumes).
func (p *cssParser) rules(b *strings.Builder, depth int) {
	for !p.eof() {
		t := p.toks[p.i]
		switch t.tt {
		case css.WhitespaceToken, css.CDOToken, css.CDCToken, css.SemicolonToken:
			p.i++
		case css.RightBraceToken:
			p.i++
			if depth > 0 {
				return
			}
		case css.AtKeywordToken:
			p.atRule(b, depth)
		default:
			p.styleRule(b)
		}
	}
}

// prelude collects tokens up to a top-level "{", ";" or "}". It consumes the
// "{" or ";" and reports which ended it; a "}" is left for the caller.
func (p *cssParser) prelude() ([]cssTok, css.TokenType) {
	start := p.i
	nest := 0
	for !p.eof() {
		switch p.toks[p.i].tt {
		case css.FunctionToken, css.LeftParenthesisToken, css.LeftBracketToken:
			nest++
		case css.RightParenthesisToken, css.RightBracketToken:
			if nest > 0 {
				nest--
			}
		case css.LeftBraceToken:
			if nest == 0 {
				p.i++
				return p.toks[start : p.i-1], css.LeftBraceToken
			}
		case css.SemicolonToken:
			if nest == 0 {
				p.i++
				return p.toks[start : p.i-1], css.SemicolonToken
			}
		case css.RightBraceToken:
			return p.toks[start:p.i], css.RightBraceToken
		}
		p.i++
	}
	return p.toks[start:p.i], css.ErrorToken
}

// block returns the tokens up to the "}" matching an already consumed "{",
// and consumes that "}".
func (p *cssParser) block() []cssTok {
	start := p.i
	nest := 0
	for !p.eof() {
		switch p.toks[p.i].tt {
		case css.LeftBraceToken:
			nest++
		case css.RightBraceToken:
			if nest == 0 {
				p.i++
				return p.toks[start : p.i-1]
			}
			nest--
		}
		p.i++
	}
	return p.toks[start:p.i]
}

func (p *cssParser) styleRule(b *strings.Builder) {
	pre, end := p.prelude()
	if end != css.LeftBraceToken {
		return
	}
	body := p.block()
	sel, ok := selector(pre)
	if !ok {
		return
	}
	decls := p.s.declarationList(body)
	if decls == "" {
		return
	}
	b.WriteString(sel)
	b.WriteByte('{')
	b.WriteString(decls)
	b.WriteByte('}')
}

func (p *cssParser) atRule(b *strings.Builder, depth int) {
	name := strings.ToLower(strings.TrimPrefix(p.toks[p.i].data, "@"))
	p.i++
	pre, end := p.prelude()
	var body []cssTok
	if end == css.LeftBraceToken {
		if name == "media" && depth < maxMediaDepth {
			query, ok := mediaQuery(pre)
			var inner strings.Builder
			p.rules(&inner, depth+1)
			if ok && inner.Len() > 0 {
				b.WriteString("@media ")
				b.WriteString(query)
				b.WriteByte('{')
				b.WriteString(inner.String())
				b.WriteByte('}')
			}
			return
		}
		body = p.block()
	}
	switch name {
	case "import":
		p.countRemote(pre)
	case "font-face":
		p.countRemote(body)
	}
}

// countRemote counts each remote URL in a dropped rule as blocked content.
func (p *cssParser) countRemote(toks []cssTok) { p.s.countRemoteCSS(toks) }

// countRemoteCSS counts each remote URL in dropped CSS as blocked content,
// whatever function or property carried it.
func (s *sanitizer) countRemoteCSS(toks []cssTok) {
	for i, t := range toks {
		var raw string
		switch t.tt {
		case css.URLToken:
			raw, _ = urlTokenValue(t.data)
		case css.StringToken:
			raw, _ = stringValue(t.data)
		case css.FunctionToken:
			if strings.EqualFold(t.data, "url(") {
				for j := i + 1; j < len(toks); j++ {
					if toks[j].tt == css.StringToken {
						raw, _ = stringValue(toks[j].data)
						break
					}
					if toks[j].tt != css.WhitespaceToken {
						break
					}
				}
			}
		}
		if raw != "" {
			if kind, _ := classifyImage(raw); kind == imageRemote {
				s.blocked++
			}
		}
	}
}

var selectorFunctions = set(
	"not(", "is(", "where(", "nth-child(", "nth-last-child(", "nth-of-type(",
	"nth-last-of-type(", "lang(", "dir(",
)

var selectorDelims = set(".", "*", ">", "+", "~", "=", "-", "|")

// selector checks a rule's selector and re-serializes it.
func selector(toks []cssTok) (string, bool) {
	var b strings.Builder
	nest := 0
	for _, t := range toks {
		if strings.ContainsRune(t.data, '\\') {
			return "", false
		}
		switch t.tt {
		case css.WhitespaceToken:
			b.WriteByte(' ')
			continue
		case css.IdentToken, css.HashToken, css.ColonToken, css.CommaToken,
			css.NumberToken, css.DimensionToken,
			css.IncludeMatchToken, css.DashMatchToken, css.PrefixMatchToken,
			css.SuffixMatchToken, css.SubstringMatchToken:
		case css.DelimToken:
			if !selectorDelims[t.data] {
				return "", false
			}
		case css.StringToken:
			if strings.ContainsRune(t.data, '<') {
				return "", false
			}
		case css.LeftBracketToken:
			nest++
		case css.RightBracketToken, css.RightParenthesisToken:
			nest--
			if nest < 0 {
				return "", false
			}
		case css.FunctionToken:
			if !selectorFunctions[strings.ToLower(t.data)] {
				return "", false
			}
			nest++
		default:
			return "", false
		}
		b.WriteString(t.data)
	}
	out := strings.TrimSpace(b.String())
	return out, nest == 0 && out != ""
}

// mediaQuery checks an @media prelude: media types, features and numbers,
// nothing that loads or computes.
func mediaQuery(toks []cssTok) (string, bool) {
	var b strings.Builder
	nest := 0
	for _, t := range toks {
		if strings.ContainsRune(t.data, '\\') {
			return "", false
		}
		switch t.tt {
		case css.WhitespaceToken:
			b.WriteByte(' ')
			continue
		case css.IdentToken, css.ColonToken, css.CommaToken, css.NumberToken,
			css.DimensionToken, css.PercentageToken:
		case css.DelimToken:
			if t.data != "/" && t.data != ">" && t.data != "=" {
				return "", false
			}
		case css.LeftParenthesisToken:
			nest++
		case css.RightParenthesisToken:
			nest--
			if nest < 0 {
				return "", false
			}
		default:
			return "", false
		}
		b.WriteString(t.data)
	}
	out := strings.TrimSpace(b.String())
	return out, nest == 0 && out != ""
}

// declarationList sanitizes a run of declarations separated by ";".
func (s *sanitizer) declarationList(toks []cssTok) string {
	var out []string
	start := 0
	nest := 0
	flush := func(end int) {
		if d := s.declaration(toks[start:end]); d != "" {
			out = append(out, d)
		}
		start = end + 1
	}
	for i, t := range toks {
		switch t.tt {
		case css.FunctionToken, css.LeftParenthesisToken, css.LeftBracketToken, css.LeftBraceToken:
			nest++
		case css.RightParenthesisToken, css.RightBracketToken, css.RightBraceToken:
			if nest > 0 {
				nest--
			}
		case css.SemicolonToken:
			if nest == 0 {
				flush(i)
			}
		}
	}
	if start < len(toks) {
		flush(len(toks))
	}
	return strings.Join(out, ";")
}

func trimWS(toks []cssTok) []cssTok {
	for len(toks) > 0 && toks[0].tt == css.WhitespaceToken {
		toks = toks[1:]
	}
	for len(toks) > 0 && toks[len(toks)-1].tt == css.WhitespaceToken {
		toks = toks[:len(toks)-1]
	}
	return toks
}

// declaration sanitizes one "property: value" pair, or returns "".
func (s *sanitizer) declaration(toks []cssTok) string {
	before := s.blocked
	d := s.checkDeclaration(toks)
	if d == "" && s.blocked == before {
		// The declaration went for some other reason (an unknown property,
		// or a function such as image-set() that isn't allowed). Its remote
		// URLs were still blocked, so the reader is told.
		s.countRemoteCSS(toks)
	}
	return d
}

func (s *sanitizer) checkDeclaration(toks []cssTok) string {
	toks = trimWS(toks)
	if len(toks) < 3 || toks[0].tt != css.IdentToken {
		return ""
	}
	prop := strings.ToLower(toks[0].data)
	if strings.ContainsRune(prop, '\\') || !allowedProperty(prop) {
		return ""
	}
	rest := trimWS(toks[1:])
	if len(rest) == 0 || rest[0].tt != css.ColonToken {
		return ""
	}
	value := trimWS(rest[1:])

	important := false
	if n := len(value); n >= 2 && value[n-1].tt == css.IdentToken && strings.EqualFold(value[n-1].data, "important") {
		j := n - 2
		for j >= 0 && value[j].tt == css.WhitespaceToken {
			j--
		}
		if j >= 0 && value[j].tt == css.DelimToken && value[j].data == "!" {
			important = true
			value = trimWS(value[:j])
		}
	}
	if len(value) == 0 {
		return ""
	}

	if prop == "position" {
		if len(value) != 1 || value[0].tt != css.IdentToken || !allowedPositions[strings.ToLower(value[0].data)] {
			return ""
		}
	}

	v, ok := s.value(value)
	if !ok || v == "" {
		return ""
	}
	if important {
		v += " !important"
	}
	return prop + ":" + v
}

var allowedPositions = set("static", "relative", "absolute")

var valueFunctions = set(
	"rgb(", "rgba(", "hsl(", "hsla(", "hwb(", "lab(", "lch(", "oklab(", "oklch(", "color(",
	"calc(", "min(", "max(", "clamp(",
	"linear-gradient(", "radial-gradient(", "conic-gradient(",
	"repeating-linear-gradient(", "repeating-radial-gradient(", "repeating-conic-gradient(",
	"translate(", "translatex(", "translatey(", "scale(", "scalex(", "scaley(",
	"rotate(", "skew(", "skewx(", "skewy(", "matrix(",
)

var valueDelims = set("/", "+", "-", "*", ".", "%")

// value re-serializes a declaration value, rewriting url() references, or
// reports false when anything in it is not allowed.
func (s *sanitizer) value(toks []cssTok) (string, bool) {
	var b strings.Builder
	nest := 0
	for i := 0; i < len(toks); i++ {
		t := toks[i]
		switch t.tt {
		case css.WhitespaceToken:
			b.WriteByte(' ')
			continue
		case css.StringToken:
			if strings.ContainsAny(t.data, "\\<\n\r\f") {
				return "", false
			}
			b.WriteString(t.data)
			continue
		case css.URLToken:
			raw, ok := urlTokenValue(t.data)
			if !ok {
				return "", false
			}
			u, ok := s.image(raw)
			if !ok {
				return "", false
			}
			b.WriteString(cssURL(u))
			continue
		}
		if strings.ContainsRune(t.data, '\\') {
			return "", false
		}
		switch t.tt {
		case css.IdentToken, css.HashToken, css.NumberToken, css.PercentageToken,
			css.DimensionToken, css.CommaToken:
			b.WriteString(t.data)
		case css.DelimToken:
			if !valueDelims[t.data] {
				return "", false
			}
			b.WriteString(t.data)
		case css.FunctionToken:
			fn := strings.ToLower(t.data)
			if fn == "url(" {
				j := i + 1
				for j < len(toks) && toks[j].tt == css.WhitespaceToken {
					j++
				}
				if j >= len(toks) || toks[j].tt != css.StringToken {
					return "", false
				}
				raw, ok := stringValue(toks[j].data)
				if !ok {
					return "", false
				}
				j++
				for j < len(toks) && toks[j].tt == css.WhitespaceToken {
					j++
				}
				if j >= len(toks) || toks[j].tt != css.RightParenthesisToken {
					return "", false
				}
				u, ok := s.image(raw)
				if !ok {
					return "", false
				}
				b.WriteString(cssURL(u))
				i = j
				continue
			}
			if !valueFunctions[fn] {
				return "", false
			}
			nest++
			b.WriteString(fn)
		case css.RightParenthesisToken:
			// Only allowed functions open a parenthesis. A bare "(" has no use
			// in these values and could pair with an identifier into a call.
			nest--
			if nest < 0 {
				return "", false
			}
			b.WriteByte(')')
		default:
			return "", false
		}
	}
	if nest != 0 {
		return "", false
	}
	return strings.TrimSpace(b.String()), true
}

// urlTokenValue extracts the address from an unquoted url(...) token.
func urlTokenValue(data string) (string, bool) {
	if len(data) < 5 || !strings.EqualFold(data[:4], "url(") || !strings.HasSuffix(data, ")") {
		return "", false
	}
	v := strings.TrimSpace(data[4 : len(data)-1])
	if strings.HasPrefix(v, `"`) || strings.HasPrefix(v, "'") {
		return stringValue(v)
	}
	if strings.ContainsRune(v, '\\') {
		return "", false
	}
	return v, true
}

// stringValue extracts the content of a quoted CSS string without escapes.
func stringValue(data string) (string, bool) {
	if len(data) < 2 || strings.ContainsRune(data, '\\') {
		return "", false
	}
	q := data[0]
	if (q != '"' && q != '\'') || data[len(data)-1] != q {
		return "", false
	}
	return data[1 : len(data)-1], true
}

// cssURL writes u as a quoted url(), escaping what could end the string or
// the <style> element.
func cssURL(u string) string {
	var b strings.Builder
	b.WriteString(`url("`)
	for _, r := range u {
		switch {
		case r == '"':
			b.WriteString(`\22 `)
		case r == '\\':
			b.WriteString(`\5c `)
		case r == '<':
			b.WriteString(`\3c `)
		case r == '>':
			b.WriteString(`\3e `)
		case r < 0x20 || r == 0x7f:
			// Control characters never belong in a URL.
		default:
			b.WriteRune(r)
		}
	}
	b.WriteString(`")`)
	return b.String()
}

var allowedProperties = set(
	"background", "background-attachment", "background-clip", "background-color",
	"background-image", "background-origin", "background-position", "background-position-x",
	"background-position-y", "background-repeat", "background-size",
	"border", "border-bottom", "border-bottom-color", "border-bottom-left-radius",
	"border-bottom-right-radius", "border-bottom-style", "border-bottom-width",
	"border-collapse", "border-color", "border-left", "border-left-color",
	"border-left-style", "border-left-width", "border-radius", "border-right",
	"border-right-color", "border-right-style", "border-right-width", "border-spacing",
	"border-style", "border-top", "border-top-color", "border-top-left-radius",
	"border-top-right-radius", "border-top-style", "border-top-width", "border-width",
	"bottom", "box-shadow", "box-sizing", "caption-side", "clear", "color", "column-count",
	"column-gap", "column-width", "columns", "direction", "display", "empty-cells", "flex",
	"flex-basis", "flex-direction", "flex-flow", "flex-grow", "flex-shrink", "flex-wrap",
	"float", "font", "font-family", "font-feature-settings", "font-kerning", "font-size",
	"font-stretch", "font-style", "font-variant", "font-weight", "gap", "height",
	"hyphens", "justify-content", "align-content", "align-items", "align-self", "left",
	"letter-spacing", "line-height", "list-style", "list-style-position", "list-style-type",
	"margin", "margin-bottom", "margin-left", "margin-right", "margin-top", "max-height",
	"max-width", "min-height", "min-width", "object-fit", "object-position", "opacity",
	"order", "outline", "outline-color", "outline-offset", "outline-style", "outline-width",
	"overflow", "overflow-wrap", "overflow-x", "overflow-y", "padding", "padding-bottom",
	"padding-left", "padding-right", "padding-top", "position", "right", "row-gap",
	"tab-size", "table-layout", "text-align", "text-decoration", "text-decoration-color",
	"text-decoration-line", "text-decoration-style", "text-indent", "text-overflow",
	"text-shadow", "text-transform", "top", "transform", "transform-origin",
	"unicode-bidi", "vertical-align", "visibility", "white-space", "width", "word-break",
	"word-spacing", "word-wrap", "writing-mode", "z-index", "aspect-ratio",
	"list-style-image",
)

func allowedProperty(name string) bool { return allowedProperties[name] }
