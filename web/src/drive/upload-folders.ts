import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';

export type UploadSource = { folders: string[]; file?: File };
type UnavailableSource = { name: string; status: 'skipped' | 'failed'; detail: string };
export type UploadSelectionEntry = UploadSource | UnavailableSource;

function skippedFolder(name: string): UnavailableSource {
  return {
    name,
    status: 'skipped',
    detail: 'Hidden folders are unavailable as upload destinations in Drive.',
  };
}

export function pickedUploads(files: FileList | null): UploadSelectionEntry[] {
  const entries: UploadSelectionEntry[] = [];
  const skipped = new Set<string>();
  for (const file of Array.from(files ?? [])) {
    const folders = file.webkitRelativePath.split('/').slice(0, -1);
    const hidden = folders.findIndex((name) => name.startsWith('.'));
    if (hidden === -1) {
      entries.push({ file, folders });
      continue;
    }
    const path = folders.slice(0, hidden + 1).join('/');
    if (!skipped.has(path)) {
      entries.push(skippedFolder(path));
      skipped.add(path);
    }
  }
  return entries;
}

export async function droppedUploads(transfer: DataTransfer): Promise<UploadSelectionEntry[]> {
  // Capture entries and plain Files while the drop event's data store is readable.
  const entries = Array.from(transfer.items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.webkitGetAsEntry?.() ?? item.getAsFile());
  const files = Array.from(transfer.files);
  if (!entries.some(Boolean)) return files.map((file) => ({ folders: [], file }));

  const sources: UploadSelectionEntry[] = [];
  async function visit(entry: FileSystemEntry, parents: string[]) {
    const path = [...parents, entry.name];
    if (entry.isDirectory && entry.name.startsWith('.')) {
      sources.push(skippedFolder(path.join('/')));
      return;
    }
    try {
      if (!entry.isDirectory) {
        const file = await new Promise<File>((resolve, reject) =>
          (entry as FileSystemFileEntry).file(resolve, reject),
        );
        sources.push({ folders: parents, file });
        return;
      }
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const read = () =>
        new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      let children = await read();
      if (children.length === 0) sources.push({ folders: path });
      // Chromium can return a directory's children across several reads.
      while (children.length > 0) {
        for (const child of children) await visit(child, path);
        children = await read();
      }
    } catch {
      sources.push({
        name: path.join('/'),
        status: 'failed',
        detail: entry.isDirectory
          ? 'Could not read all contents of this folder. Check that it is accessible and drop it again.'
          : 'Could not read this file. Check that it is accessible and drop it again.',
      });
    }
  }

  for (const entry of entries) {
    if (entry instanceof File) sources.push({ folders: [], file: entry });
    else if (entry) await visit(entry, []);
  }
  return sources;
}

export async function resolveUploadFolder(
  root: string | undefined,
  folders: string[],
  resolved: Map<string, string>,
  signal: AbortSignal,
) {
  let parent = root;
  let path = '';
  for (const name of folders) {
    path = path ? `${path}/${name}` : name;
    const known = resolved.get(path);
    if (known) {
      parent = known;
      continue;
    }
    try {
      const item = requireData(
        await apiClient.POST('/api/v1/drive/items/folders', {
          body: { name, parent_id: parent, reuse_existing: true },
          signal,
        }),
      );
      signal.throwIfAborted();
      parent = item.id;
      resolved.set(path, parent);
    } catch (error) {
      if (error instanceof APIError) {
        throw new APIError(error.status, error.code, `Could not prepare ${path}. ${error.message}`);
      }
      throw error;
    }
  }
  return parent;
}
