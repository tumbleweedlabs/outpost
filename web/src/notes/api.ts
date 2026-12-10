import { useInfiniteQuery, useQuery, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { isIndexing } from '../drive/listing';
import { resolveDateTimePrefs } from '../lib/date-time';

export type NoteFolder = components['schemas']['NoteFolder'];
export type ListedNote = components['schemas']['ListedNote'];
export type NotesSort = components['schemas']['Preferences']['notes_sort'];
export type NotesLayout = components['schemas']['Preferences']['notes_layout'];
export type NotesEditorWidth = components['schemas']['Preferences']['notes_editor_width'];
export type NoteDocument = components['schemas']['NoteDocument'];
export type NoteSaveResult = components['schemas']['NoteSaveResult'];
export type NoteRenameResult = components['schemas']['NoteRenameResult'];
export type NoteList = components['schemas']['NoteList'];
export type NoteTag = components['schemas']['NoteTag'];
export type ScratchpadDocument = components['schemas']['ScratchpadDocument'];
type NoteTagList = components['schemas']['NoteTagList'];

export interface NoteConflictDetails {
  detail: string;
  etag?: string;
  updatedAt?: string;
}

export class NoteConflictError extends APIError {
  constructor(readonly conflict: NoteConflictDetails) {
    super(412, 'version_conflict', conflict.detail);
  }
}

export function isMarkdownFile(name: string): boolean {
  return name.length > 3 && name.toLowerCase().endsWith('.md');
}

export function isPathInNoteFolders(itemPath: string, folders: readonly NoteFolder[]): boolean {
  return folders.some((folder) => itemPath.startsWith(folder.path + '/'));
}

export function toMarkdownFilename(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().endsWith('.md')) {
    return trimmed.slice(0, -3) + '.md';
  }
  return trimmed + '.md';
}

export async function getNoteFoldersRequest(signal?: AbortSignal): Promise<components['schemas']['NoteFolderList']> {
  return requireData(await apiClient.GET('/api/v1/notes/folders', { signal }));
}

export function useNoteFolderStatus(userID: string, enabled = true) {
  return useQuery<components["schemas"]["NoteFolderList"]>({
    queryKey: ['notes', userID, 'folders'],
    enabled,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query) => (isIndexing(query.state.error) ? 1000 : false),
    queryFn: ({ signal }) => getNoteFoldersRequest(signal),
  });
}

export function useNoteFolders(userID: string, enabled = true) {
  const query = useNoteFolderStatus(userID, enabled);
  return { ...query, data: query.data?.items };
}

export type NoteTagsSort = 'name' | 'count';

export function useNoteTags(
  userID: string,
  enabled: boolean,
  options?: { sort?: NoteTagsSort; limit?: number },
) {
  const sort = options?.sort ?? 'name';
  const limit = options?.limit;
  return useInfiniteQuery<NoteTagList, Error, InfiniteData<NoteTagList>, QueryKey, string | undefined>({
    queryKey: ['notes', userID, 'tags', sort, limit ?? null],
    enabled,
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query) => (isIndexing(query.state.error) ? 1000 : false),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ signal, pageParam }) => requireData(await apiClient.GET('/api/v1/notes/tags', {
      signal, params: { query: { sort, cursor: pageParam, ...(limit !== undefined ? { limit } : {}) } },
    })),
  });
}

export interface NotesListQueryParams {
  parentID: string | null;
  sort: NotesSort;
  direct: boolean;
  preview: boolean;
  pinned: boolean;
}

export function notesListQueryKey(userID: string, params: NotesListQueryParams) {
  return ['notes', userID, 'list', params] as const;
}

export function isPinnedNotesListQueryKey(key: QueryKey): boolean {
  const params = key[3];
  return (
    key[0] === 'notes' &&
    key[2] === 'list' &&
    typeof params === 'object' &&
    params !== null &&
    (params as Partial<NotesListQueryParams>).pinned === true
  );
}

export interface UseNotesListOptions {
  sort: NotesSort;
  parentID?: string;
  direct?: boolean;
  preview?: boolean;
  enabled?: boolean;
  pinned?: boolean;
}

export function useNotesList(userID: string, options: UseNotesListOptions) {
  const { sort, parentID, direct = false, preview = false, enabled = true, pinned = false } = options;
  return useInfiniteQuery<NoteList, Error, InfiniteData<NoteList>, QueryKey, string | undefined>({
    queryKey: notesListQueryKey(userID, { parentID: parentID ?? null, sort, direct, preview, pinned }),
    enabled,
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query) => (isIndexing(query.state.error) ? 1000 : false),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ signal, pageParam }): Promise<NoteList> => requireData(
      await apiClient.GET('/api/v1/notes', {
        signal,
        params: {
          query: {
            parent_id: parentID,
            sort,
            direct,
            preview,
            ...(pinned ? { pinned: true } : {}),
            cursor: pageParam,
          },
        },
      }),
    ),
  });
}

export async function getNoteRequest(itemID: string, signal?: AbortSignal): Promise<NoteDocument> {
  return requireData(await apiClient.GET('/api/v1/notes/{id}', {
    signal,
    params: { path: { id: itemID } },
  }));
}

function localTimeZone(): string {
  return resolveDateTimePrefs().timezone;
}

export interface CreateNoteRequestParams {
  parentID?: string;
  name?: string;
  content?: string;
  templateID?: string;
  idempotencyKey?: string;
  driveDestination?: boolean;
  autoNumber?: boolean;
}

function postCreateNote(params: CreateNoteRequestParams) {
  return apiClient.POST('/api/v1/notes', {
    params: {
      header: params.idempotencyKey ? { 'Idempotency-Key': params.idempotencyKey } : undefined,
    },
    body: {
      parent_id: params.parentID,
      name: params.name,
      content: params.content,
      drive_destination: params.driveDestination,
      auto_number: params.autoNumber,
      template_id: params.templateID,
      time_zone: params.templateID ? localTimeZone() : undefined,
    },
  });
}

export async function createNoteRequest(params: CreateNoteRequestParams = {}): Promise<NoteDocument> {
  return requireData(await postCreateNote(params));
}

export async function createNoteCreatedRequest(params: CreateNoteRequestParams = {}): Promise<NoteDocument> {
  const result = await postCreateNote(params);
  const data = requireData(result);
  if (result.response.status !== 201) {
    throw new APIError(result.response.status, 'unexpected_status', 'Could not create the new note.');
  }
  return data;
}

export async function getScratchpadRequest(signal?: AbortSignal): Promise<ScratchpadDocument> {
  return requireData(await apiClient.GET('/api/v1/notes/scratchpad', { signal }));
}

export async function saveScratchpadRequest(content: string, etag: string): Promise<ScratchpadDocument> {
  const result = await apiClient.PUT('/api/v1/notes/scratchpad', {
    params: {
      header: { 'If-Match': etag },
    },
    body: { content },
  });
  if (result.response.status === 412) {
    const problem = result.error as { detail?: string; etag?: string; current_etag?: string; updated_at?: string } | undefined;
    throw new NoteConflictError({
      detail: problem?.detail ?? 'Scratchpad changed in storage. Reload the latest version or copy your unsaved text.',
      etag: problem?.current_etag ?? problem?.etag ?? result.response.headers.get('ETag') ?? undefined,
      updatedAt: problem?.updated_at,
    });
  }
  return requireData(result);
}

export async function renderNoteTemplate(itemID: string, templateID: string): Promise<string> {
  const data = requireData(await apiClient.POST('/api/v1/notes/{id}/template', {
    params: { path: { id: itemID } },
    body: { template_id: templateID, time_zone: localTimeZone() },
  }));
  return data.content;
}

export async function saveNoteRequest(itemID: string, content: string, etag: string): Promise<NoteSaveResult> {
  const result = await apiClient.PUT('/api/v1/notes/{id}', {
    params: {
      path: { id: itemID },
      header: { 'If-Match': etag },
    },
    body: { content },
  });
  if (result.response.status === 412) {
    const problem = result.error as { detail?: string; etag?: string; current_etag?: string; updated_at?: string } | undefined;
    throw new NoteConflictError({
      detail: problem?.detail ?? 'This note changed in storage. Reload the latest version or copy your unsaved text.',
      etag: problem?.current_etag ?? problem?.etag ?? result.response.headers.get('ETag') ?? undefined,
      updatedAt: problem?.updated_at,
    });
  }
  return requireData(result);
}

export async function renameNoteRequest(itemID: string, name: string, etag?: string): Promise<NoteRenameResult> {
  const result = await apiClient.PATCH('/api/v1/notes/{id}', {
    params: {
      path: { id: itemID },
      header: etag ? { 'If-Match': etag } : undefined,
    },
    body: { name },
  });
  if (result.response.status === 412) {
    const problem = result.error as { detail?: string; etag?: string; current_etag?: string; updated_at?: string } | undefined;
    throw new NoteConflictError({
      detail: problem?.detail ?? 'This note changed in storage before it could be renamed.',
      etag: problem?.current_etag ?? problem?.etag ?? result.response.headers.get('ETag') ?? undefined,
      updatedAt: problem?.updated_at,
    });
  }
  return requireData(result);
}
