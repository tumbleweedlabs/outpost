package notemeta

import (
	"bytes"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/util"
)

// SplitWikilink splits the inner text of a wikilink. In GFM tables Obsidian
// permits escaping the alias delimiter so it stays in the same table cell.
func SplitWikilink(inner string) (target, fragment, label string) {
	link, label, _ := strings.Cut(inner, "|")
	link = strings.TrimSuffix(link, "\\")
	target, fragment, _ = strings.Cut(link, "#")
	return strings.TrimSpace(target), strings.TrimSpace(fragment), strings.TrimSpace(label)
}

const wikiReferenceAttribute = "outpost-wiki-opener"
const maxReferences = 4096
const maxReferenceBytes = 4096
const maxExcerptBytes = 240
const maxDestinationSearchBytes = 16 << 10

// Reference describes one internal link occurrence. TargetStart and TargetEnd
// bound the original encoded path only. Offsets include the BOM and frontmatter.
// TargetStart and TargetEnd are -1 if the parser could not establish a safe span.
type Reference struct {
	Syntax      string
	Embed       bool
	Target      string
	Fragment    string
	Label       string
	Line        int
	Excerpt     string
	TargetStart int
	TargetEnd   int
}

// References extracts internal destinations from the Markdown parse. Reference-
// style links point at the shared definition's path span, when available.
func (d Document) References() []Reference {
	var result []Reference
	definitions := make(map[*byte]int)
	_ = ast.Walk(d.Markdown, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if n, ok := node.(*ast.LinkReferenceDefinition); entering && ok && len(n.Destination) > 0 {
			definitions[&n.Destination[0]] = destinationOffset(d.Body, n.Destination, n.Pos())
		}
		return ast.WalkContinue, nil
	})
	initialLine := d.initialLine
	lastPos := 0
	_ = ast.Walk(d.Markdown, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		if len(result) >= maxReferences {
			return ast.WalkStop, nil
		}
		ref, pos, ok := d.reference(node, definitions)
		if !ok {
			return ast.WalkContinue, nil
		}
		if pos < lastPos || pos >= len(d.Body) {
			return ast.WalkContinue, nil
		}
		initialLine += bytes.Count(d.Body[lastPos:pos], []byte{'\n'})
		lastPos = pos
		ref.Line = initialLine
		ref.Excerpt = referenceExcerpt(d.Body, pos)
		result = append(result, ref)
		return ast.WalkContinue, nil
	})
	return result
}

func (d Document) reference(node ast.Node, definitions map[*byte]int) (Reference, int, bool) {
	ref := Reference{TargetStart: -1, TargetEnd: -1}
	if opener, ok := node.AttributeString(wikiReferenceAttribute); ok {
		n := node.(*ast.Text)
		size := opener.(int)
		start, end := n.Segment.Start+size, n.Segment.Stop-2
		if end-start > maxReferenceBytes {
			return ref, 0, false
		}
		inner := string(d.Body[start:end])
		ref.Syntax, ref.Embed = "wiki", size == 3
		ref.Target, ref.Fragment, ref.Label = SplitWikilink(inner)
		if ref.Target == "" && ref.Fragment == "" {
			return ref, 0, false
		}
		if ref.Target != "" {
			leading := strings.Index(inner, ref.Target)
			ref.TargetStart = d.BodyOffset + start + leading
			ref.TargetEnd = ref.TargetStart + len(ref.Target)
		}
		return ref, n.Segment.Start, true
	}

	var dest []byte
	var reference *ast.ReferenceLink
	switch n := node.(type) {
	case *ast.Link:
		dest, reference = n.Destination, n.Reference
	case *ast.Image:
		dest, reference, ref.Embed = n.Destination, n.Reference, true
	default:
		return ref, 0, false
	}
	if len(dest) == 0 || len(dest) > maxReferenceBytes {
		return ref, 0, false
	}
	rawPath, fragment, ok := relativeDestination(dest)
	if !ok {
		return ref, 0, false
	}
	ref.Syntax, ref.Target, ref.Fragment = "relative", rawPath, fragment
	if len(rawPath) > 0 {
		start := -1
		if reference == nil {
			start = destinationOffset(d.Body, dest, node.Pos())
		} else if found, ok := definitions[&dest[0]]; ok {
			start = found
		}
		if start >= 0 {
			ref.TargetStart = start + d.BodyOffset
			ref.TargetEnd = ref.TargetStart + len(pathPart(dest))
		}
	}
	return ref, node.Pos(), true
}

// Goldmark retains the original destination slice. Checking slice identity
// distinguishes the destination from identical text in a label or a title.
func destinationOffset(body, destination []byte, from int) int {
	if len(destination) == 0 || from < 0 || from >= len(body) {
		return -1
	}
	stop := min(len(body), from+maxDestinationSearchBytes)
	for from < stop {
		delta := bytes.Index(body[from:stop], destination)
		if delta < 0 {
			break
		}
		from += delta
		if &body[from] == &destination[0] {
			return from
		}
		from++
	}
	return -1
}

func pathPart(dest []byte) []byte {
	if end := bytes.IndexAny(dest, "#?"); end >= 0 {
		return dest[:end]
	}
	return dest
}

func relativeDestination(dest []byte) (string, string, bool) {
	rawPath := pathPart(dest)
	asText := func(value []byte) string {
		return string(util.ResolveEntityNames(util.ResolveNumericReferences(util.UnescapePunctuations(value))))
	}
	encoded := asText(rawPath)
	first, _, _ := strings.Cut(encoded, "/")
	if strings.HasPrefix(encoded, "/") || strings.Contains(first, ":") {
		return "", "", false
	}
	target, err := url.PathUnescape(encoded)
	if err != nil || strings.HasPrefix(target, "/") || strings.ContainsAny(target, "\\\x00") || !utf8.ValidString(target) {
		return "", "", false
	}
	var fragment string
	if i := bytes.IndexByte(dest, '#'); i >= 0 {
		fragment, _ = url.PathUnescape(asText(dest[i+1:]))
	}
	return target, fragment, target != "" || fragment != ""
}

func referenceExcerpt(body []byte, pos int) string {
	from := max(0, pos-maxExcerptBytes/2)
	if newline := bytes.LastIndexByte(body[from:pos], '\n'); newline >= 0 {
		from += newline + 1
	}
	for !utf8.RuneStart(body[from]) {
		from++
	}
	to := min(from+maxExcerptBytes, len(body))
	if newline := bytes.IndexByte(body[pos:to], '\n'); newline >= 0 {
		to = pos + newline
	}
	for to < len(body) && !utf8.RuneStart(body[to]) {
		to--
	}
	return strings.TrimSpace(string(body[from:to]))
}
