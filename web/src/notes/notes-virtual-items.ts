import type { ListedNote } from './api';
import type { NotesView } from './navigation';

export type NotesVirtualGroup = 'flat' | 'pinned' | 'others';

export type NotesVirtualItem =
  | {
      kind: 'header';
      key: string;
      id: 'notes-group-pinned' | 'notes-group-others';
      label: 'Pinned' | 'Notes';
      group: 'pinned' | 'others';
    }
  | {
      kind: 'note';
      key: string;
      note: ListedNote;
      group: NotesVirtualGroup;
      /** 0-based index in `orderedNotes` (used for `aria-posinset = rowIndex + 1`). */
      rowIndex: number;
      isFirstInGroup: boolean;
      prevNoteID?: string;
    };

export interface NotesVirtualModel {
  grouped: boolean;
  items: NotesVirtualItem[];
  indexByNoteID: Map<string, number>;
}

/** Imperative navigation handle exposed by `NoteRows`. */
export interface NoteListHandle {
  scrollToNote: (
    id: string,
    options?: {
      focus?: boolean;
      focusTarget?: 'link' | 'pin';
      align?: 'auto' | 'center' | 'start' | 'end';
    },
  ) => void;
}

/**
 * Flattens the Notes list (either flat for Pinned/Recent/unpinned lists, or
 * grouped into Pinned + Notes sections) into a virtualizer sequence with O(1)
 * note-ID lookup for data-driven keyboard navigation.
 */
export function buildNotesVirtualItems(options: {
  viewKind: NotesView['kind'];
  notes: readonly ListedNote[];
  pinned: readonly ListedNote[];
  others: readonly ListedNote[];
}): NotesVirtualModel {
  const { viewKind, notes, pinned, others } = options;
  const items: NotesVirtualItem[] = [];
  const indexByNoteID = new Map<string, number>();

  if (viewKind === 'pinned' || viewKind === 'recent' || pinned.length === 0) {
    const source = viewKind === 'pinned' || viewKind === 'recent' ? notes : others;
    for (let i = 0; i < source.length; i += 1) {
      const note = source[i]!;
      indexByNoteID.set(note.id, items.length);
      items.push({
        kind: 'note',
        key: note.id,
        note,
        group: 'flat',
        rowIndex: i,
        isFirstInGroup: i === 0,
        prevNoteID: i > 0 ? source[i - 1]!.id : undefined,
      });
    }
    return { grouped: false, items, indexByNoteID };
  }

  items.push({
    kind: 'header',
    key: 'header:pinned',
    id: 'notes-group-pinned',
    label: 'Pinned',
    group: 'pinned',
  });
  for (let i = 0; i < pinned.length; i += 1) {
    const note = pinned[i]!;
    indexByNoteID.set(note.id, items.length);
    items.push({
      kind: 'note',
      key: note.id,
      note,
      group: 'pinned',
      rowIndex: i,
      isFirstInGroup: i === 0,
      prevNoteID: i > 0 ? pinned[i - 1]!.id : undefined,
    });
  }

  if (others.length > 0) {
    items.push({
      kind: 'header',
      key: 'header:others',
      id: 'notes-group-others',
      label: 'Notes',
      group: 'others',
    });
    for (let i = 0; i < others.length; i += 1) {
      const note = others[i]!;
      indexByNoteID.set(note.id, items.length);
      items.push({
        kind: 'note',
        key: note.id,
        note,
        group: 'others',
        rowIndex: pinned.length + i,
        isFirstInGroup: i === 0,
        prevNoteID: i > 0 ? others[i - 1]!.id : undefined,
      });
    }
  }

  return { grouped: true, items, indexByNoteID };
}

/**
 * Resolves the next note ID for keyboard navigation (`ArrowDown`, `ArrowUp`,
 * `Home`, `End`) purely from the ordered note array rather than DOM queries.
 */
export function resolveNextNoteID(
  notes: readonly Pick<ListedNote, 'id'>[],
  activeID: string | undefined,
  step: number,
): string | undefined {
  if (notes.length === 0) return undefined;
  const index = activeID ? notes.findIndex((note) => note.id === activeID) : -1;
  if (!Number.isFinite(step)) {
    return step < 0 ? notes[0]?.id : notes[notes.length - 1]?.id;
  }
  if (index < 0) {
    return notes[0]?.id;
  }
  const nextIndex = Math.max(0, Math.min(notes.length - 1, index + step));
  return notes[nextIndex]?.id;
}

/**
 * Resolves the neighbour note ID after removing or unpinning a set of notes,
 * purely from the ordered note list rather than DOM queries.
 */
export function resolveNeighborNoteID(
  notes: readonly Pick<ListedNote, 'id'>[],
  removedIDs: ReadonlySet<string>,
): string | undefined {
  if (notes.length === 0 || removedIDs.size === 0) return undefined;
  let firstIdx = -1;
  let lastIdx = -1;
  for (let i = 0; i < notes.length; i += 1) {
    if (removedIDs.has(notes[i]!.id)) {
      if (firstIdx < 0) firstIdx = i;
      lastIdx = i;
    }
  }
  if (firstIdx < 0) return undefined;
  for (let i = lastIdx + 1; i < notes.length; i += 1) {
    const id = notes[i]!.id;
    if (!removedIDs.has(id)) return id;
  }
  for (let i = firstIdx - 1; i >= 0; i -= 1) {
    const id = notes[i]!.id;
    if (!removedIDs.has(id)) return id;
  }
  return undefined;
}

/** Initial height estimate for Notes list items before ResizeObserver measurement settles. */
export function estimateNoteListItemHeight(
  item: NotesVirtualItem | undefined,
  options: {
    comfortable: boolean;
    showFolder: boolean;
    phone: boolean;
  },
): number {
  const { comfortable, showFolder, phone } = options;
  if (!item) return comfortable ? 84 : 56;
  if (item.kind === 'header') {
    if (item.id === 'notes-group-others') {
      return phone ? 34 : 36;
    }
    return phone ? 34 : 24;
  }
  let base = comfortable ? (phone ? 94 : 84) : (phone ? 64 : 54);
  if (showFolder) base += 18;
  return base;
}
