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
	// A list item's separator is written with its first visible text, so an
	// item that is all struck through leaves no empty " · " behind.
	separate := false
	write := func(text []byte) {
		if separate && len(text) > 0 {
			body.WriteString(listItemSeparator)
			separate = false
		}
		body.Write(text)
	}
	_ = ast.Walk(doc.Markdown, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			if node.Type() == ast.TypeBlock {
				body.WriteByte(' ')
			}
			if _, ok := node.(*ast.List); ok && !isListItem(node.Parent()) {
				separate = false
			}
			return ast.WalkContinue, nil
		}
		switch n := node.(type) {
		case *ast.Heading, *tagNode, *extast.Strikethrough:
			body.WriteByte(' ')
			return ast.WalkSkipChildren, nil
		case *ast.ListItem:
			// Every item after the first in a list, and every item of a list
			// nested in an item, follows other item text.
			if n.PreviousSibling() != nil || isListItem(n.Parent().Parent()) {
				separate = true
			}
		case *ast.Text:
			value := n.Value(doc.Body)
			if n.IsRaw() {
				value = wikiSearchText(value)
			} else {
				value = util.UnescapePunctuations(value)
				value = util.ResolveNumericReferences(util.ResolveEntityNames(value))
			}
			write(value)
			if n.SoftLineBreak() || n.HardLineBreak() {
				body.WriteByte(' ')
			}
		case *ast.String:
			write(n.Value)
		case *ast.AutoLink:
			write(n.Label(doc.Body))
		case *ast.CodeBlock, *ast.FencedCodeBlock:
			for i := range n.Lines().Len() {
				segment := n.Lines().At(i)
				write(segment.Value(doc.Body))
			}
		}
		return ast.WalkContinue, nil
	})
	return body.String()
}

func isListItem(node ast.Node) bool {
	_, ok := node.(*ast.ListItem)
	return ok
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
