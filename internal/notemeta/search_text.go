package notemeta

import (
	"strings"

	"github.com/yuin/goldmark/ast"
	extast "github.com/yuin/goldmark/extension/ast"
	"github.com/yuin/goldmark/util"
)

// listItemSeparator keeps a list's items apart in search excerpts. The
// search tokenizer reads it as a separator, so matching is unchanged.
const listItemSeparator = " · "

// SearchText returns the visible text of the body. Headings and tags have
// separate searchable fields, so the body does not count those matches twice.
// Struck-through text is left out: it reads as removed in the note, so it
// does not match or show in excerpts.
func (doc Document) SearchText() string {
	var body strings.Builder
	_ = ast.Walk(doc.Markdown, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			if node.Type() == ast.TypeBlock {
				body.WriteByte(' ')
			}
			return ast.WalkContinue, nil
		}
		switch n := node.(type) {
		case *ast.Heading, *tagNode, *extast.Strikethrough:
			body.WriteByte(' ')
			return ast.WalkSkipChildren, nil
		case *ast.ListItem:
			if n.PreviousSibling() != nil {
				body.WriteString(listItemSeparator)
			}
		case *ast.Text:
			value := n.Value(doc.Body)
			if n.IsRaw() {
				value = wikiSearchText(value)
			} else {
				value = util.UnescapePunctuations(value)
				value = util.ResolveNumericReferences(util.ResolveEntityNames(value))
			}
			body.Write(value)
			if n.SoftLineBreak() || n.HardLineBreak() {
				body.WriteByte(' ')
			}
		case *ast.String:
			body.Write(n.Value)
		case *ast.AutoLink:
			body.Write(n.Label(doc.Body))
		case *ast.CodeBlock, *ast.FencedCodeBlock:
			for i := range n.Lines().Len() {
				segment := n.Lines().At(i)
				body.Write(segment.Value(doc.Body))
			}
		}
		return ast.WalkContinue, nil
	})
	return body.String()
}

func wikiSearchText(source []byte) []byte {
	value, ok := strings.CutPrefix(string(source), "[[")
	if !ok || !strings.HasSuffix(value, "]]") {
		return source
	}
	value = strings.TrimSuffix(value, "]]")
	if _, label, ok := strings.Cut(value, "|"); ok {
		value = label
	}
	return []byte(value)
}
