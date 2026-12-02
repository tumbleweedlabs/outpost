// Package mailhtml turns the HTML body of an untrusted email into a
// self-contained document that is safe to show in a sandboxed frame.
//
// Sanitize keeps an allowlist of formatting elements, attributes, URL schemes
// and CSS properties and drops everything else: scripts, frames, plugins,
// forms, SVG and MathML, event handlers, javascript: and other unsafe URLs,
// and CSS that could run code or load something. Remote images and
// stylesheets are blocked unless Options.RemoteURL rewrites them, and the
// Result counts what was blocked so the reader can say so.
package mailhtml

import (
	"bytes"
	"sort"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// DefaultCSP is the Content-Security-Policy for a sanitized message. It lets
// the message use its own inline styles and data: images and nothing else:
// no script, no frames, no forms, no network.
const DefaultCSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; " +
	"script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
	"media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"

// maxDepth bounds how deeply nested markup may be. Deeper subtrees are
// dropped, which keeps the walk and the renderer's recursion bounded.
const maxDepth = 256

// Options adjusts how references to images outside the message body are
// handled.
type Options struct {
	// InlineURL maps the Content-ID of an inline part (a cid: reference) to
	// the URL the reader loads it from. Nil, or an empty result, drops the
	// reference.
	InlineURL func(contentID string) string

	// RemoteURL decides what happens to a remote http(s) image or
	// background. It returns the URL to use and true to keep the reference,
	// for example through an image proxy. Nil, or false, blocks the
	// reference and counts it in Result.RemoteBlocked.
	RemoteURL func(absoluteURL string) (string, bool)

	// CSP replaces DefaultCSP in the document's meta tag. A caller that lets
	// remote images through RemoteURL must widen img-src to match.
	CSP string
}

// Result is a sanitized message.
type Result struct {
	// HTML is a complete document, meant for an iframe's srcdoc.
	HTML string
	// CSP is the Content-Security-Policy the document carries.
	CSP string
	// RemoteBlocked counts remote images, backgrounds, stylesheets and
	// media that were removed.
	RemoteBlocked int
	// InlineContentIDs lists each cid: reference that was rewritten through
	// Options.InlineURL, once, in document order.
	InlineContentIDs []string
}

// Sanitize parses raw as HTML and returns the safe document.
func Sanitize(raw string, opts Options) Result {
	s := &sanitizer{opts: opts, seenCID: map[string]bool{}}
	doc, err := html.Parse(strings.NewReader(raw))
	body := &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body}
	if err == nil {
		s.document(doc, body)
	}
	csp := opts.CSP
	if csp == "" {
		csp = DefaultCSP
	}

	var b strings.Builder
	b.WriteString(`<!DOCTYPE html><html><head><meta charset="utf-8"/>`)
	b.WriteString(`<meta http-equiv="Content-Security-Policy" content="`)
	b.WriteString(html.EscapeString(csp))
	b.WriteString(`"/><meta name="referrer" content="no-referrer"/><style>`)
	b.WriteString(baseCSS)
	b.WriteString(`</style>`)
	for _, css := range s.styles {
		if css == "" {
			continue
		}
		b.WriteString(`<style>`)
		b.WriteString(css)
		b.WriteString(`</style>`)
	}
	b.WriteString(`</head>`)
	var buf bytes.Buffer
	if err := html.Render(&buf, body); err == nil {
		b.Write(buf.Bytes())
	} else {
		b.WriteString(`<body></body>`)
	}
	b.WriteString(`</html>`)

	return Result{
		HTML:             b.String(),
		CSP:              csp,
		RemoteBlocked:    s.blocked,
		InlineContentIDs: s.cids,
	}
}

// baseCSS gives every message the light page most senders design for, and
// keeps wide images inside the pane. The message's own styles come after it
// and win.
const baseCSS = `:root{color-scheme:light}html{background:#fff;color:#000}` +
	`body{margin:0;padding:16px;font-family:system-ui,sans-serif;overflow-wrap:break-word}` +
	`img{max-width:100%;height:auto}`

type sanitizer struct {
	opts    Options
	styles  []string
	blocked int
	cids    []string
	seenCID map[string]bool
}

// document walks the parsed tree. Styles from anywhere are collected; body
// content is copied into out; body attributes are kept on out.
func (s *sanitizer) document(doc *html.Node, out *html.Node) {
	var walkTop func(n *html.Node)
	walkTop = func(n *html.Node) {
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			if c.Type != html.ElementNode || c.Namespace != "" {
				continue
			}
			switch c.DataAtom {
			case atom.Html:
				walkTop(c)
			case atom.Head:
				// Head content is metadata. Keep only its styles, and count
				// the remote stylesheets that were dropped.
				s.walk(c, &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}, 0)
			case atom.Body:
				out.Attr = s.attrs(c)
				s.walk(c, out, 0)
			}
		}
	}
	walkTop(doc)
}

func (s *sanitizer) walk(src, dst *html.Node, depth int) {
	if depth > maxDepth {
		return
	}
	for c := src.FirstChild; c != nil; c = c.NextSibling {
		switch c.Type {
		case html.TextNode:
			dst.AppendChild(&html.Node{Type: html.TextNode, Data: c.Data})
		case html.ElementNode:
			s.element(c, dst, depth)
		}
	}
}

func (s *sanitizer) element(c, dst *html.Node, depth int) {
	if c.Namespace != "" {
		// SVG and MathML: foreign content parses by different rules, which
		// is where mutation XSS lives. Drop it whole.
		return
	}
	name := strings.ToLower(c.Data)
	switch {
	case name == "style":
		s.styles = append(s.styles, s.stylesheet(textContent(c)))
		return
	case name == "link":
		if rel := strings.ToLower(attr(c, "rel")); strings.Contains(rel, "stylesheet") {
			if kind, _ := classifyImage(attr(c, "href")); kind == imageRemote {
				s.blocked++
			}
		}
		return
	case name == "video" || name == "audio":
		s.countRemoteMedia(c)
		return
	case dropWithContent[name]:
		if name == "source" || name == "input" || name == "image" {
			s.countRemoteMedia(c)
		}
		return
	case allowedElements[name]:
		n := &html.Node{Type: html.ElementNode, Data: name, DataAtom: atom.Lookup([]byte(name))}
		n.Attr = s.attrs(c)
		dst.AppendChild(n)
		s.walk(c, n, depth+1)
	default:
		// Unknown or unwrapped elements (form, button, o:p, font tags from
		// other namespaces) disappear but keep their content.
		s.walk(c, dst, depth+1)
	}
}

// countRemoteMedia counts the remote sources of a dropped video or audio
// element, so the reader can say remote content was blocked.
func (s *sanitizer) countRemoteMedia(n *html.Node) {
	var visit func(n *html.Node)
	visit = func(n *html.Node) {
		if n.Type == html.ElementNode {
			for _, a := range n.Attr {
				if a.Namespace != "" {
					continue
				}
				switch strings.ToLower(a.Key) {
				case "src", "poster":
					if kind, _ := classifyImage(a.Val); kind == imageRemote {
						s.blocked++
					}
				case "srcset":
					s.countRemoteSrcset(a.Val)
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			visit(c)
		}
	}
	visit(n)
}

// countRemoteSrcset counts a dropped srcset as blocked when any of its
// candidates is remote.
func (s *sanitizer) countRemoteSrcset(v string) {
	for _, cand := range strings.Split(v, ",") {
		if f := strings.Fields(cand); len(f) > 0 {
			if kind, _ := classifyImage(f[0]); kind == imageRemote {
				s.blocked++
				return
			}
		}
	}
}

// image resolves an image reference to the URL the document may use, or
// false to drop it. Remote references that are not rewritten are counted.
func (s *sanitizer) image(raw string) (string, bool) {
	kind, v := classifyImage(raw)
	switch kind {
	case imageInline:
		if s.opts.InlineURL == nil {
			return "", false
		}
		u := s.opts.InlineURL(v)
		if u == "" {
			return "", false
		}
		if !s.seenCID[v] {
			s.seenCID[v] = true
			s.cids = append(s.cids, v)
		}
		return u, true
	case imageData:
		return v, true
	case imageRemote:
		if s.opts.RemoteURL != nil {
			if u, ok := s.opts.RemoteURL(v); ok && u != "" {
				return u, true
			}
		}
		s.blocked++
		return "", false
	default:
		return "", false
	}
}

func (s *sanitizer) attrs(n *html.Node) []html.Attribute {
	name := strings.ToLower(n.Data)
	var out []html.Attribute
	var href string
	external := false
	for _, a := range n.Attr {
		if a.Namespace != "" {
			continue
		}
		key := strings.ToLower(a.Key)
		switch {
		case key == "style":
			if css := s.declarations(a.Val); css != "" {
				out = append(out, html.Attribute{Key: "style", Val: css})
			}
		case key == "href" && name == "a":
			if u, ext, ok := linkURL(a.Val); ok {
				href, external = u, ext
			}
		case key == "src" && name == "img":
			if u, ok := s.image(a.Val); ok {
				out = append(out, html.Attribute{Key: "src", Val: u})
			}
		case key == "srcset" && name == "img":
			// Candidates are never kept; count a remote one as blocked.
			s.countRemoteSrcset(a.Val)
		case key == "background" && backgroundElements[name]:
			if u, ok := s.image(a.Val); ok {
				out = append(out, html.Attribute{Key: "background", Val: u})
			}
		case globalAttrs[key] || elementAttrs[name][key]:
			out = append(out, html.Attribute{Key: key, Val: a.Val})
		}
	}
	if name == "a" && href != "" {
		out = append(out, html.Attribute{Key: "href", Val: href})
		if external {
			out = append(out,
				html.Attribute{Key: "target", Val: "_blank"},
				html.Attribute{Key: "rel", Val: "noopener noreferrer"},
				html.Attribute{Key: "referrerpolicy", Val: "no-referrer"},
			)
		}
	}
	// A fixed order makes the output stable: the parser re-sorts the
	// attributes of formatting elements such as <a> and <font>.
	sort.SliceStable(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

func attr(n *html.Node, key string) string {
	for _, a := range n.Attr {
		if a.Namespace == "" && strings.EqualFold(a.Key, key) {
			return a.Val
		}
	}
	return ""
}

func textContent(n *html.Node) string {
	var b strings.Builder
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.TextNode {
			b.WriteString(c.Data)
		}
	}
	return b.String()
}

func set(names ...string) map[string]bool {
	m := make(map[string]bool, len(names))
	for _, n := range names {
		m[n] = true
	}
	return m
}

// allowedElements are kept with their (filtered) attributes.
var allowedElements = set(
	"a", "abbr", "acronym", "address", "article", "aside", "b", "bdi", "bdo", "big",
	"blockquote", "br", "caption", "center", "cite", "code", "col", "colgroup", "data",
	"dd", "del", "details", "dfn", "div", "dl", "dt", "em", "fieldset", "figcaption",
	"figure", "font", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup",
	"hr", "i", "img", "ins", "kbd", "label", "legend", "li", "main", "mark", "nav", "ol",
	"p", "pre", "q", "rp", "rt", "ruby", "s", "samp", "section", "small", "span",
	"strike", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th",
	"thead", "time", "tr", "tt", "u", "ul", "var", "wbr",
)

// dropWithContent are removed together with everything inside them.
var dropWithContent = set(
	"script", "noscript", "template", "iframe", "frame", "frameset", "noframes",
	"object", "embed", "applet", "param", "svg", "math", "meta", "base", "title",
	"input", "select", "textarea", "option", "optgroup", "datalist", "output",
	"source", "track", "canvas", "map", "area", "xmp", "plaintext", "listing",
	"noembed", "portal", "fencedframe", "head", "html", "body", "slot",
	"keygen", "image", "isindex", "dialog",
)

// backgroundElements may carry the legacy background attribute.
var backgroundElements = set("body", "table", "td", "th", "tr", "tbody", "thead", "tfoot")

var globalAttrs = set(
	"align", "bgcolor", "border", "class", "color", "dir", "height", "hidden", "id",
	"lang", "role", "title", "valign", "width", "aria-label", "aria-hidden",
	"aria-describedby", "aria-labelledby",
)

var elementAttrs = map[string]map[string]bool{
	"a":        set("name"),
	"img":      set("alt", "hspace", "vspace"),
	"font":     set("face", "size"),
	"table":    set("cellpadding", "cellspacing", "summary", "rules", "frame"),
	"td":       set("colspan", "rowspan", "nowrap", "scope", "headers", "abbr"),
	"th":       set("colspan", "rowspan", "nowrap", "scope", "headers", "abbr"),
	"col":      set("span"),
	"colgroup": set("span"),
	"ol":       set("start", "type", "reversed"),
	"ul":       set("type"),
	"li":       set("value", "type"),
	"time":     set("datetime"),
	"del":      set("datetime"),
	"ins":      set("datetime"),
	"br":       set("clear"),
	"body":     set("text", "link", "vlink", "alink"),
	"hr":       set("noshade", "size"),
	"details":  set("open"),
	"data":     set("value"),
}
