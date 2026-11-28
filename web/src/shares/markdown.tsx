import type { Element, Root, RootContent, Text } from 'hast';
import Markdown from 'react-markdown';

function attachmentPlaceholder(alt?: string) {
  return alt ? `Attachment unavailable: ${alt}` : 'Attachment unavailable';
}

// Apply Obsidian link syntax to parsed text only. Verbatim code and raw HTML
// never enter this transform, and no target is passed to a DOM URL attribute.
function inertWikilinks() {
  const wikilink = /(!?)\[\[([^\]\n]+)\]\]/g;

  function splitText(value: string): (Element | Text)[] {
    const nodes: (Element | Text)[] = [];
    let offset = 0;
    for (const match of value.matchAll(wikilink)) {
      const [source = '', embed, target = ''] = match;
      const label = target.slice(target.indexOf('|') + 1);
      if (match.index > offset) nodes.push({ type: 'text', value: value.slice(offset, match.index) });
      nodes.push({
        type: 'element', tagName: 'span', properties: { className: ['share-note-reference'] },
        children: [{ type: 'text', value: embed ? attachmentPlaceholder(label) : label }],
      });
      offset = match.index + source.length;
    }
    if (offset < value.length) nodes.push({ type: 'text', value: value.slice(offset) });
    return nodes;
  }

  function visit<Node extends RootContent>(node: Node): (Node | Element | Text)[] {
    if (node.type === 'text' && node.value.includes('[[')) {
      return splitText(node.value);
    }
    if (node.type === 'element' && node.tagName !== 'pre' && node.tagName !== 'code') {
      node.children = node.children.flatMap(visit);
    }
    return [node];
  }

  return (tree: Root) => { tree.children = tree.children.flatMap(visit); };
}

export function SharedMarkdown({ source }: { source: string }) {
  return (
    <article className="share-markdown" aria-label="Shared Markdown">
      <Markdown
        skipHtml
        rehypePlugins={[inertWikilinks]}
        allowedElements={['a', 'blockquote', 'br', 'code', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
          'img', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'ul']}
        urlTransform={() => undefined}
        components={{
          h1: 'h2', h2: 'h3', h3: 'h4', h4: 'h5', h5: 'h6',
          a: ({ children }) => <span className="share-note-reference">{children}</span>,
          img: ({ alt }) => <span className="share-note-reference">{attachmentPlaceholder(alt)}</span>,
        }}
      >
        {source}
      </Markdown>
    </article>
  );
}
