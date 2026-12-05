import { GFM, parser } from '@lezer/markdown';
import { frontmatterRange } from './frontmatter';
import { obsidianSyntax } from './obsidian-syntax';

const previewParser = parser.configure([GFM, obsidianSyntax]);
type SyntaxNode = ReturnType<typeof previewParser.parse>['topNode'];

const maxPreviewLength = 160;

const skippedInlineNodes = new Set([
  'CodeMark',
  'Comment',
  'EmphasisMark',
  'HeaderMark',
  'HTMLTag',
  'LinkLabel',
  'LinkMark',
  'LinkTitle',
  'ListMark',
  'ObsidianComment',
  'ObsidianEmbed',
  'ObsidianHighlightMark',
  'QuoteMark',
  'StrikethroughMark',
  'TaskMarker',
]);

const headingNodes = new Set([
  'ATXHeading1',
  'ATXHeading2',
  'ATXHeading3',
  'ATXHeading4',
  'ATXHeading5',
  'ATXHeading6',
  'SetextHeading1',
  'SetextHeading2',
]);

function normalizeTitle(value: string): string {
  return value.replace(/\s+/gu, ' ').trim().toLowerCase();
}

function truncatePreview(preview: string): string {
  if (preview.length <= maxPreviewLength) return preview;
  return preview.slice(0, maxPreviewLength).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

function stripFrontmatter(markdown: string): string | null {
  const text = markdown.replace(/^\uFEFF/, '');
  if (/^---\r?\n/.test(text)) {
    const range = frontmatterRange(text);
    if (!range) return null;
    return text.slice(range.bodyFrom);
  }
  return text;
}

function wikilinkDisplayText(raw: string): string {
  const inner = raw.slice(2, -2);
  const bar = inner.indexOf('|');
  return (bar < 0 ? inner : inner.slice(bar + 1).trim() || inner.slice(0, bar)).trim();
}

function extractInlineRange(body: string, node: SyntaxNode, from: number, to: number): string {
  let position = from;
  let result = '';

  node.cursor().iterate((part) => {
    if (part.from === node.from && part.to === node.to && part.name === node.name) return;
    if (part.to <= position) return false;
    if (part.from >= to) return false;
    if (part.from < position) return;

    if (part.name === 'Link' || part.name === 'Image') {
      result += body.slice(position, part.from);
      let labelFrom = part.from;
      let labelTo = Math.min(part.to, to);
      const first = part.node.firstChild;
      if (first?.name === 'LinkMark') labelFrom = first.to;
      for (let child = first?.nextSibling ?? null; child; child = child.nextSibling) {
        if (child.name === 'LinkMark' && body.slice(child.from, child.to) === ']') {
          labelTo = Math.min(child.from, to);
          break;
        }
      }
      if (labelTo > labelFrom) {
        result += extractInlineRange(body, part.node, labelFrom, labelTo);
      }
      position = Math.min(part.to, to);
      return false;
    }

    if (skippedInlineNodes.has(part.name)) {
      result += body.slice(position, part.from);
      position = Math.min(part.to, to);
      return false;
    }

    if (part.name === 'Escape') {
      result += body.slice(position, part.from) + body.slice(part.from + 1, Math.min(part.to, to));
      position = Math.min(part.to, to);
      return false;
    }

    if (part.name === 'HardBreak') {
      result += body.slice(position, part.from) + ' ';
      position = Math.min(part.to, to);
      return false;
    }

    if (part.name === 'ObsidianWikilink') {
      result += body.slice(position, part.from) + wikilinkDisplayText(body.slice(part.from, part.to));
      position = Math.min(part.to, to);
      return false;
    }
  });

  result += body.slice(position, to);
  return result;
}

function extractInlineText(body: string, node: SyntaxNode, fromOffset = node.from): string {
  return extractInlineRange(body, node, fromOffset, node.to).replace(/\s+/gu, ' ').trim();
}

function extractListText(body: string, listNode: SyntaxNode): string {
  const items: string[] = [];
  let length = 0;

  function visitList(node: SyntaxNode) {
    for (let item = node.firstChild; item; item = item.nextSibling) {
      if (length > maxPreviewLength) return;
      if (item.name !== 'ListItem') continue;
      for (let child = item.firstChild; child; child = child.nextSibling) {
        if (length > maxPreviewLength) return;
        if (child.name === 'ListMark') continue;
        if (child.name === 'BulletList' || child.name === 'OrderedList') {
          visitList(child);
        } else {
          const text = extractBlockText(body, child);
          if (text) {
            items.push(text);
            length += text.length + 3;
          }
        }
      }
    }
  }

  visitList(listNode);
  return items.join(' · ');
}

function extractBlockquoteText(body: string, quoteNode: SyntaxNode): string {
  let checkedCallout = false;
  for (let child = quoteNode.firstChild; child; child = child.nextSibling) {
    if (child.name === 'QuoteMark') continue;
    if (!checkedCallout && child.name === 'Paragraph') {
      checkedCallout = true;
      const callout = /^\[![^\]]+\][+-]?[ \t]*/u.exec(body.slice(child.from, child.to));
      if (callout) {
        const text = extractInlineText(body, child, child.from + callout[0].length);
        if (text) return text;
        continue;
      }
    }
    checkedCallout = true;
    const text = extractBlockText(body, child);
    if (text) return text;
  }
  return '';
}

function extractTableText(body: string, tableNode: SyntaxNode): string {
  for (let row = tableNode.firstChild; row; row = row.nextSibling) {
    if (row.name !== 'TableHeader' && row.name !== 'TableRow') continue;
    const cells: string[] = [];
    for (let cell = row.firstChild; cell; cell = cell.nextSibling) {
      if (cell.name !== 'TableCell') continue;
      const text = extractInlineText(body, cell);
      if (text) cells.push(text);
    }
    if (cells.length > 0) return cells.join(' · ');
  }
  return '';
}

function extractFencedCodeText(body: string, codeNode: SyntaxNode): string {
  for (let child = codeNode.firstChild; child; child = child.nextSibling) {
    if (child.name === 'CodeText') {
      return body.slice(child.from, child.to).replace(/\s+/gu, ' ').trim();
    }
  }
  return '';
}

function extractBlockText(body: string, node: SyntaxNode): string {
  if (node.name === 'Paragraph' || node.name === 'Task' || headingNodes.has(node.name)) {
    return extractInlineText(body, node);
  }
  if (node.name === 'BulletList' || node.name === 'OrderedList') {
    return extractListText(body, node);
  }
  if (node.name === 'Blockquote') {
    return extractBlockquoteText(body, node);
  }
  if (node.name === 'Table') {
    return extractTableText(body, node);
  }
  if (node.name === 'FencedCode') {
    return extractFencedCodeText(body, node);
  }
  if (node.name === 'CodeBlock') {
    return body.slice(node.from, node.to).replace(/\s+/gu, ' ').trim();
  }
  if (node.name === 'ObsidianCommentBlock') {
    return extractInlineText(body, node);
  }
  if (node.name === 'HTMLBlock') {
    return body
      .slice(node.from, node.to)
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<[^>]+>/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  }
  return '';
}

/**
 * Extracts a clean plain-text preview snippet from the first readable content
 * block after optional YAML frontmatter and the note's leading title heading.
 * Returns an empty string when no readable body content exists.
 */
export function notePreviewText(markdown: string, title?: string): string {
  const body = stripFrontmatter(markdown);
  if (body === null || !body.trim()) return '';

  const tree = previewParser.parse(body);
  let checkedLeadingTitle = false;

  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    if (child.name === 'CommentBlock' || child.name === 'HorizontalRule' || child.name === 'LinkReference') {
      continue;
    }

    if (!checkedLeadingTitle && (child.name === 'ATXHeading1' || child.name === 'SetextHeading1')) {
      checkedLeadingTitle = true;
      const heading = extractInlineText(body, child);
      if (!heading) continue;
      if (title === undefined || normalizeTitle(heading) === normalizeTitle(title)) {
        continue;
      }
      return truncatePreview(heading);
    }

    const text = extractBlockText(body, child);
    if (text) {
      checkedLeadingTitle = true;
      return truncatePreview(text);
    }
  }

  return '';
}
