import { isWikiImageTarget } from './obsidian-syntax';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { requireDriveData, type DriveQuerySeqTarget } from '../realtime/drive-seq';

export type AttachmentSyntax = components['schemas']['Preferences']['notes_attachment_syntax'];
export type AttachmentDestination = components['schemas']['NotesAttachmentDestination'];
export type AttachmentItem = components['schemas']['NoteAttachment'];

type AttachmentQuery = NonNullable<
  import('../api/schema').operations['resolveNoteAttachment']['parameters']['query']
>;

export async function resolveAttachment(
  noteID: string,
  query: AttachmentQuery,
  signal?: AbortSignal,
) {
  return requireData(
    await apiClient.GET('/api/v1/notes/{id}/attachment', {
      params: { path: { id: noteID }, query },
      signal,
    }),
  );
}

export async function searchAttachmentImages(
  text: string,
  signal?: AbortSignal,
  cursor?: string,
  seqTarget?: Omit<DriveQuerySeqTarget, 'signal'>,
) {
  return requireDriveData(
    await apiClient.GET('/api/v1/drive/search', {
      params: { query: { type: 'image', q: text.trim() || undefined, limit: 20, cursor } },
      signal,
    }),
    seqTarget ? { ...seqTarget, signal } : undefined,
  );
}

export function getAttachmentMetadata(id: string, signal?: AbortSignal) {
  return apiClient
    .GET('/api/v1/drive/items/{id}/metadata', { params: { path: { id } }, signal })
    .then(requireData);
}

export function isInlineImage(metadata: Awaited<ReturnType<typeof getAttachmentMetadata>>) {
  return metadata.handler === 'image' || metadata.handler === 'svg';
}

function relativePath(note: string, target: string) {
  const from = note.split('/').slice(0, -1);
  const to = target.split('/');
  let common = 0;
  while (common < from.length && from[common] === to[common]) common++;
  // Parent segments are real traversal within the Workspace. Encode each file
  // segment to preserve Markdown delimiters, literal percent signs and Unicode.
  const encode = (segment: string) =>
    encodeURIComponent(segment).replace(
      /[!'()*]/g,
      (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase(),
    );
  const destination = [...from.slice(common).map(() => '..'), ...to.slice(common).map(encode)].join(
    '/',
  );
  return common === from.length && to[common]?.includes(':') ? './' + destination : destination;
}

export function attachmentSource(
  notePath: string,
  item: Pick<AttachmentItem, 'path' | 'name' | 'wiki_target'>,
  image: boolean,
  syntax: AttachmentSyntax,
) {
  if (image && syntax === 'wiki' && item.wiki_target && isWikiImageTarget(item.wiki_target)) {
    return `![[${item.wiki_target}]]`;
  }
  const label = image ? '' : item.name.replace(/[[\]\\]/g, '\\$&');
  return `${image ? '!' : ''}[${label}](${relativePath(notePath, item.path)})`;
}
