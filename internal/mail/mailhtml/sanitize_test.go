package mailhtml

import (
	"bytes"
	"net/url"
	"os"
	"regexp"
	"strings"
	"testing"

	"golang.org/x/net/html"
)

func inlineURL(cid string) string { return "/inline?cid=" + url.QueryEscape(cid) }

func TestSanitizeXSSCorpus(t *testing.T) {
	raw, err := os.ReadFile("testdata/xss_corpus.txt")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(string(raw), "\n====\n")
	payloads := parts[1:] // parts[0] is the header comment
	if len(payloads) < 50 {
		t.Fatalf("corpus has %d payloads, want at least 50", len(payloads))
	}
	for i, payload := range payloads {
		res := Sanitize(payload, Options{InlineURL: inlineURL})
		if problem := unsafeOutput(res.HTML); problem != "" {
			t.Errorf("payload %d %q: %s\noutput: %s", i+1, payload, problem, res.HTML)
		}
		if again := renderParsed(t, res.HTML); again != res.HTML {
			t.Errorf("payload %d %q: output changes when parsed again (mutation risk)\nfirst:  %s\nsecond: %s", i+1, payload, res.HTML, again)
		}
	}
}

// unsafeOutput checks one sanitized document against the rules every output
// must keep, and describes the first one it breaks.
func unsafeOutput(out string) string {
	lower := strings.ToLower(out)
	for _, bad := range []string{"<script", "evil.example", "javascript:", "vbscript:", "expression(", "@import", "behavior", "binding", "image-set", "var(", "position:fixed"} {
		if strings.Contains(lower, bad) {
			return "contains " + bad
		}
	}
	doc, err := html.Parse(strings.NewReader(out))
	if err != nil {
		return "does not parse: " + err.Error()
	}
	allowedURL := regexp.MustCompile(`^(https?://|mailto:|tel:|#|/inline\?cid=|data:image/(png|jpeg|gif|webp|avif|bmp);base64,)`)
	metas := 0
	var problem string
	var visit func(n *html.Node)
	visit = func(n *html.Node) {
		if problem != "" {
			return
		}
		if n.Type == html.ElementNode {
			if n.Namespace != "" {
				problem = "foreign element " + n.Data
				return
			}
			switch n.Data {
			case "html", "head", "body", "style":
			case "meta":
				metas++
			default:
				if !allowedElements[n.Data] {
					problem = "element " + n.Data
					return
				}
			}
			if n.Data == "style" {
				css := strings.ToLower(textContent(n))
				if strings.Contains(css, "</") || strings.Contains(css, "<") {
					problem = "style text contains <"
					return
				}
			}
			for _, a := range n.Attr {
				key := strings.ToLower(a.Key)
				if strings.HasPrefix(key, "on") {
					problem = "event handler " + key
					return
				}
				switch key {
				case "href", "src", "background", "action", "formaction", "srcset", "poster", "data", "xlink:href":
					if n.Data == "meta" {
						continue
					}
					if !allowedURL.MatchString(a.Val) {
						problem = "url attribute " + key + "=" + a.Val
						return
					}
				}
				if n.Data == "a" && key == "target" && a.Val != "_blank" {
					problem = "link target " + a.Val
					return
				}
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			visit(c)
		}
	}
	visit(doc)
	if problem == "" && metas != 3 {
		problem = "unexpected meta elements"
	}
	return problem
}

func renderParsed(t *testing.T, s string) string {
	t.Helper()
	doc, err := html.Parse(strings.NewReader(s))
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := html.Render(&buf, doc); err != nil {
		t.Fatal(err)
	}
	return buf.String()
}

// bodyOf returns the rendered <body> of a sanitized document.
func bodyOf(t *testing.T, out string) string {
	t.Helper()
	i := strings.Index(out, "<body")
	j := strings.LastIndex(out, "</body>")
	if i < 0 || j < 0 {
		t.Fatalf("no body in %s", out)
	}
	return out[i : j+len("</body>")]
}

// stylesOf returns the message's own sanitized stylesheets, without the base
// styles every document starts with.
func stylesOf(t *testing.T, out string) string {
	t.Helper()
	head := out[:strings.Index(out, "</head>")]
	parts := strings.Split(head, "<style>")
	var b strings.Builder
	for _, p := range parts[2:] {
		b.WriteString(strings.TrimSuffix(p, "</style>"))
	}
	return b.String()
}

func TestSanitizeKeepsFormatting(t *testing.T) {
	in := `<html><body bgcolor="#eeeeee" onload="x()"><table width="600" cellpadding="4" align="center"><tr><td colspan="2" style="color: #333; font-size: 14px">` +
		`<font face="Arial" color="red">Hi</font> <b>there</b><br><ul><li>One</li></ul></td></tr></table></body></html>`
	got := bodyOf(t, Sanitize(in, Options{}).HTML)
	want := `<body bgcolor="#eeeeee"><table align="center" cellpadding="4" width="600"><tbody><tr><td colspan="2" style="color:#333;font-size:14px">` +
		`<font color="red" face="Arial">Hi</font> <b>there</b><br/><ul><li>One</li></ul></td></tr></tbody></table></body>`
	if got != want {
		t.Fatalf("body\n got: %s\nwant: %s", got, want)
	}
}

func TestSanitizeLinksOpenInNewTabWithoutReferrer(t *testing.T) {
	in := `<a href="https://example.com/a?b=1&c=2" target="_self" rel="opener">ext</a> <a href="#top">top</a> <a href="mailto:a@example.com">mail</a> <a href="javascript:x()">bad</a>`
	got := bodyOf(t, Sanitize(in, Options{}).HTML)
	want := `<body><a href="https://example.com/a?b=1&amp;c=2" referrerpolicy="no-referrer" rel="noopener noreferrer" target="_blank">ext</a> ` +
		`<a>top</a> ` +
		`<a href="mailto:a@example.com" referrerpolicy="no-referrer" rel="noopener noreferrer" target="_blank">mail</a> ` +
		`<a>bad</a></body>`
	if got != want {
		t.Fatalf("body\n got: %s\nwant: %s", got, want)
	}
}

func TestSanitizeRewritesInlineImages(t *testing.T) {
	in := `<img src="cid:logo@example.com" alt="Logo"><img src="CID:%3Clogo%40example.com%3E"><div style="background-image:url('cid:bg')">x</div><td background="cid:cell">`
	res := Sanitize(in, Options{InlineURL: inlineURL})
	got := bodyOf(t, res.HTML)
	if !strings.Contains(got, `<img alt="Logo" src="/inline?cid=logo%40example.com"/><img src="/inline?cid=logo%40example.com"/>`) {
		t.Fatalf("inline img not rewritten: %s", got)
	}
	if !strings.Contains(got, `style="background-image:url(&#34;/inline?cid=bg&#34;)"`) {
		t.Fatalf("inline background not rewritten: %s", got)
	}
	if want := []string{"logo@example.com", "bg"}; strings.Join(res.InlineContentIDs, ",") != strings.Join(want, ",") {
		t.Fatalf("InlineContentIDs = %v, want %v", res.InlineContentIDs, want)
	}
	if res.RemoteBlocked != 0 {
		t.Fatalf("RemoteBlocked = %d, want 0", res.RemoteBlocked)
	}
}

func TestSanitizeWithoutInlineURLDropsCIDReferences(t *testing.T) {
	got := bodyOf(t, Sanitize(`<img src="cid:logo" alt="Logo">`, Options{}).HTML)
	if got != `<body><img alt="Logo"/></body>` {
		t.Fatalf("body = %s", got)
	}
}

func TestSanitizeBlocksAndCountsRemoteContent(t *testing.T) {
	in := `<html><head><link rel="stylesheet" href="https://cdn.example/a.css"><style>@import url(https://cdn.example/b.css);body{background:url(https://cdn.example/bg.png);color:red}</style></head>` +
		`<body><img src="https://track.example/p.gif" alt="pixel"><img src="//cdn.example/c.png"><img srcset="https://cdn.example/d.png 2x">` +
		`<table background="http://cdn.example/t.png"><tr><td style="background-image:url(https://cdn.example/e.png);color:blue">x</td></tr></table>` +
		`<video src="https://cdn.example/v.mp4"></video></body></html>`
	res := Sanitize(in, Options{})
	if res.RemoteBlocked != 9 {
		t.Fatalf("RemoteBlocked = %d, want 9\n%s", res.RemoteBlocked, res.HTML)
	}
	if strings.Contains(res.HTML, "example/") {
		t.Fatalf("remote reference survived: %s", res.HTML)
	}
	if got := stylesOf(t, res.HTML); got != "body{color:red}" {
		t.Fatalf("styles = %q, want only the remote background dropped", got)
	}
	if !strings.Contains(res.HTML, `<td style="color:blue">`) {
		t.Fatalf("safe declaration beside a blocked one was lost: %s", res.HTML)
	}
}

func TestSanitizeRemoteURLRewriterKeepsRemoteImages(t *testing.T) {
	proxy := func(u string) (string, bool) { return "/proxy?u=" + u, true }
	res := Sanitize(`<img src="https://cdn.example/a.png"><p style="background:url(//cdn.example/b.png)">x</p>`, Options{RemoteURL: proxy, CSP: "img-src 'self'"})
	got := bodyOf(t, res.HTML)
	if !strings.Contains(got, `<img src="/proxy?u=https://cdn.example/a.png"/>`) ||
		!strings.Contains(got, `background:url(&#34;/proxy?u=https://cdn.example/b.png&#34;)`) {
		t.Fatalf("remote images not rewritten: %s", got)
	}
	if res.RemoteBlocked != 0 || res.CSP != "img-src 'self'" || !strings.Contains(res.HTML, `content="img-src &#39;self&#39;"`) {
		t.Fatalf("RemoteBlocked = %d, CSP = %q", res.RemoteBlocked, res.CSP)
	}
}

func TestSanitizeDataImages(t *testing.T) {
	in := `<img src="data:image/png;base64,iVBO Rw0K"><img src="data:image/jpg;base64,/9j/"><img src="data:image/svg+xml;base64,PHN2Zz4="><img src="data:image/png,raw">`
	got := bodyOf(t, Sanitize(in, Options{}).HTML)
	want := `<body><img src="data:image/png;base64,iVBORw0K"/><img src="data:image/jpeg;base64,/9j/"/><img/><img/></body>`
	if got != want {
		t.Fatalf("body\n got: %s\nwant: %s", got, want)
	}
}

func TestSanitizeStylesheet(t *testing.T) {
	in := `<style>
	/* comment */
	<!--
	body, .wrap > p:first-child { color: #333 !important; margin: 0 auto; FONT-FAMILY: "Helvetica Neue", Arial }
	a[href^="https"]:not(.x) { text-decoration: none }
	@media only screen and (max-width: 600px) { .col { width: 100% !important } }
	@font-face { font-family: X; src: local(X) }
	@keyframes spin { from { transform: rotate(0deg) } }
	.bad { color: red; behavior: url(x.htc); width: calc(100% - 10px); position: fixed; z-index: 2 }
	td { background: linear-gradient(to right, rgba(0,0,0,.5), #fff) }
	-->
	</style>`
	got := stylesOf(t, Sanitize(in, Options{}).HTML)
	want := `body, .wrap > p:first-child{color:#333 !important;margin:0 auto;font-family:"Helvetica Neue", Arial}` +
		`a[href^="https"]:not(.x){text-decoration:none}` +
		`@media only screen and (max-width: 600px){.col{width:100% !important}}` +
		`.bad{color:red;width:calc(100% - 10px);z-index:2}` +
		`td{background:linear-gradient(to right, rgba(0,0,0,.5), #fff)}`
	if got != want {
		t.Fatalf("styles\n got: %s\nwant: %s", got, want)
	}
}

func TestSanitizeDocumentCarriesCSP(t *testing.T) {
	res := Sanitize(`<p>Hello</p>`, Options{})
	if res.CSP != DefaultCSP {
		t.Fatalf("CSP = %q", res.CSP)
	}
	if !strings.HasPrefix(res.HTML, `<!DOCTYPE html><html><head><meta charset="utf-8"/><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; img-src data:;`) {
		t.Fatalf("document head = %s", res.HTML)
	}
	if !strings.Contains(res.HTML, `<meta name="referrer" content="no-referrer"/>`) {
		t.Fatalf("no referrer meta: %s", res.HTML)
	}
	for _, directive := range []string{"script-src 'none'", "frame-src 'none'", "form-action 'none'", "connect-src 'none'", "base-uri 'none'"} {
		if !strings.Contains(DefaultCSP, directive) {
			t.Fatalf("DefaultCSP lacks %q", directive)
		}
	}
}

func TestSanitizeBoundsDeepNesting(t *testing.T) {
	in := strings.Repeat("<div>", 5000) + "deep" + strings.Repeat("</div>", 5000)
	out := Sanitize(in, Options{}).HTML
	if strings.Count(out, "<div>") > maxDepth+1 {
		t.Fatalf("kept %d nested divs, want at most %d", strings.Count(out, "<div>"), maxDepth+1)
	}
}

// Each of these hides a remote URL somewhere the sanitizer drops without
// keeping, so the reader must still be told it was blocked.
func TestSanitizeCountsRemoteContentInDroppedMarkupAndCSS(t *testing.T) {
	for name, in := range map[string]string{
		"picture source srcset": `<picture><source srcset="https://cdn.example/a.webp 1x, https://cdn.example/b.webp 2x"><img src="data:image/png;base64,iVBORw0KGgo=" alt=""></picture>`,
		"video source srcset":   `<video><source srcset="https://cdn.example/a.mp4"></video>`,
		"input image":           `<input type="image" src="https://cdn.example/btn.png">`,
		"image-set":             `<p style="background-image:image-set(url(https://cdn.example/a.png) 1x)">x</p>`,
		"unknown property":      `<p style="list-style-image:url(https://cdn.example/a.png)">x</p>`,
		"stylesheet image-set":  `<style>p{background:image-set("https://cdn.example/a.png" 1x)}</style>`,
	} {
		t.Run(name, func(t *testing.T) {
			res := Sanitize(in, Options{})
			if res.RemoteBlocked != 1 {
				t.Fatalf("RemoteBlocked = %d, want 1\n%s", res.RemoteBlocked, res.HTML)
			}
			if strings.Contains(res.HTML, "cdn.example") {
				t.Fatalf("remote reference survived: %s", res.HTML)
			}
		})
	}
}

// A comment between tokens must not let them be serialized back together
// into a function that was never checked.
func TestSanitizeCSSCommentsKeepTokensApart(t *testing.T) {
	for name, in := range map[string]string{
		"url comment paren": `<p style="background:url/**/('data:image/svg+xml;base64,PHN2Zz4=')">x</p>`,
		"remote url":        `<p style="background:url/**/('https://cdn.example/a.png')">x</p>`,
		"image-set":         `<style>p{background:image/**/-set('https://cdn.example/a.png' 1x)}</style>`,
		"expression":        `<p style="width:expr/**/ession(alert(1))">x</p>`,
	} {
		t.Run(name, func(t *testing.T) {
			res := Sanitize(in, Options{})
			for _, bad := range []string{"url(", "svg", "cdn.example", "image-set", "expression"} {
				if strings.Contains(res.HTML, bad) {
					t.Fatalf("%q survived: %s", bad, res.HTML)
				}
			}
		})
	}
}
