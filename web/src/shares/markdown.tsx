import { useQuery } from '@tanstack/react-query';
import type { Element, Root, RootContent, Text } from 'hast';
import { useState, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import { apiClient } from '../api/client';
import { parentFolder, shareAPIURL, sharePageURL } from './paths';

function attachmentPlaceholder(alt?: string) {
  return alt ? `Attachment unavailable: ${alt}` : 'Attachment unavailable';
}

// Inspect parsed text only. Code and raw HTML never enter this transform.
// Wiki and Markdown references go through the same relative-path resolver.
function sharedWikilinks({ scoped }: { scoped: boolean }) {
  const wikilink = /(!?)\[\[([^\]\n]+)\]\]/g;

  function splitText(value: string): (Element | Text)[] {
    const nodes: (Element | Text)[] = [];
    let offset = 0;
    for (const match of value.matchAll(wikilink)) {
      const [source = '', embed, target = ''] = match;
      const [reference = '', alias] = target.split('|', 2);
      const label = alias ?? reference;
      if (match.index > offset)
        nodes.push({ type: 'text', value: value.slice(offset, match.index) });
      if (scoped) {
        const path = reference.split('#', 1)[0]?.trim() ?? '';
        const location = path.split('/').map(encodeURIComponent).join('/');
        const dataShareWiki = path.includes('/') ? 'path' : 'bare';
        nodes.push(
          embed
            ? {
                type: 'element',
                tagName: 'img',
                properties: { src: location, alt: label, dataShareWiki },
                children: [],
              }
            : {
                type: 'element',
                tagName: 'a',
                properties: { href: location, dataShareWiki },
                children: [{ type: 'text', value: label }],
              },
        );
      } else {
        nodes.push({
          type: 'element',
          tagName: 'span',
          properties: { className: ['share-note-reference'] },
          children: [{ type: 'text', value: embed ? attachmentPlaceholder(label) : label }],
        });
      }
      offset = match.index + source.length;
    }
    if (offset < value.length) nodes.push({ type: 'text', value: value.slice(offset) });
    return nodes;
  }

  function visit<Node extends RootContent>(node: Node): (Node | Element | Text)[] {
    if (node.type === 'text' && node.value.includes('[[')) {
      return splitText(node.value);
    }
    if (node.type === 'element' && !['a', 'pre', 'code'].includes(node.tagName)) {
      node.children = node.children.flatMap(visit);
    }
    return [node];
  }

  return (tree: Root) => {
    tree.children = tree.children.flatMap(visit);
  };
}

function relativeReference(note: string, reference: string) {
  const path = reference.split(/[?#]/, 1)[0];
  if (!path || path.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(path)) return;
  const parent = parentFolder(note);
  const parts = parent ? parent.split('/') : [];
  for (const encoded of path.split('/')) {
    let part: string;
    try {
      part = decodeURIComponent(encoded);
    } catch {
      return;
    }
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else {
      if (part.startsWith('.') || part.startsWith('~$') || /[/\\]|(?=\p{ASCII})\p{Cc}/u.test(part))
        return;
      parts.push(part);
    }
  }
  return parts.length ? parts.join('/') : undefined;
}

type SharedNoteLocation = { token: string; relative: string };

async function resolveBareReference(
  folder: SharedNoteLocation,
  target: string,
  embed: boolean,
  signal: AbortSignal,
) {
  const name = target.split('/').at(-1) ?? '';
  const result = await apiClient.GET('/api/v1/public/shares/{token}/reference', {
    signal,
    params: { path: { token: folder.token }, query: { note: folder.relative, name, embed } },
  });
  return result.data?.path ?? null;
}

const referenceQuery = {
  retry: false,
  gcTime: 0,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

function SharedNoteLink({
  folder,
  target,
  wiki,
  children,
}: {
  folder: SharedNoteLocation;
  target: string;
  wiki: unknown;
  children: ReactNode;
}) {
  const reference = useQuery({
    ...referenceQuery,
    queryKey: ['shared-note-reference', folder, target, wiki],
    queryFn: async ({ signal }) => {
      if (wiki === 'bare') return resolveBareReference(folder, target, false, signal);
      const exists = async (path: string) =>
        (await fetch(shareAPIURL(folder.token, 'download', path), { signal, method: 'HEAD' })).ok;
      if (await exists(target)) return target;
      if (wiki === 'path' && !/\.(md|markdown)$/i.test(target) && (await exists(target + '.md')))
        return target + '.md';
      return null;
    },
  });
  return reference.data ? (
    <a href={sharePageURL(folder.token, reference.data, 'file')}>{children}</a>
  ) : (
    <span className="share-note-reference">{children}</span>
  );
}

function SharedNoteWikiImage({
  folder,
  target,
  alt,
}: {
  folder: SharedNoteLocation;
  target: string;
  alt?: string;
}) {
  const reference = useQuery({
    ...referenceQuery,
    queryKey: ['shared-note-wiki-image', folder, target],
    queryFn: ({ signal }) => resolveBareReference(folder, target, true, signal),
  });
  if (!reference.data)
    return <span className="share-note-reference">{attachmentPlaceholder(alt)}</span>;
  const url = shareAPIURL(folder.token, 'content', reference.data);
  return <SharedNoteImage key={url} url={url} alt={alt} />;
}

function SharedNoteImage({ url, alt }: { url: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="share-note-reference">{attachmentPlaceholder(alt)}</span>;
  return (
    <img
      className="share-preview-image"
      src={url}
      alt={alt ?? ''}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

export function SharedMarkdown({
  source,
  folder,
}: {
  source: string;
  folder?: SharedNoteLocation;
}) {
  return (
    <article className="share-markdown" aria-label="Shared Markdown">
      <Markdown
        skipHtml
        rehypePlugins={[[sharedWikilinks, { scoped: !!folder }]]}
        allowedElements={[
          'a',
          'blockquote',
          'br',
          'code',
          'em',
          'h1',
          'h2',
          'h3',
          'h4',
          'h5',
          'h6',
          'hr',
          'img',
          'li',
          'ol',
          'p',
          'pre',
          'span',
          'strong',
          'ul',
        ]}
        urlTransform={(reference) =>
          folder ? relativeReference(folder.relative, reference) : undefined
        }
        components={{
          h1: 'h2',
          h2: 'h3',
          h3: 'h4',
          h4: 'h5',
          h5: 'h6',
          a: ({ href, children, node }) =>
            folder && href ? (
              <SharedNoteLink folder={folder} target={href} wiki={node?.properties.dataShareWiki}>
                {children}
              </SharedNoteLink>
            ) : (
              <span className="share-note-reference">{children}</span>
            ),
          img: ({ src, alt, node }) => {
            if (!folder || typeof src !== 'string' || !src) {
              return <span className="share-note-reference">{attachmentPlaceholder(alt)}</span>;
            }
            if (node?.properties.dataShareWiki === 'bare')
              return <SharedNoteWikiImage folder={folder} target={src} alt={alt} />;
            const url = shareAPIURL(folder.token, 'content', src);
            return <SharedNoteImage key={url} url={url} alt={alt} />;
          },
        }}
      >
        {source}
      </Markdown>
    </article>
  );
}
