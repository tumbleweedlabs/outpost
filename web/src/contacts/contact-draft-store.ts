/*
 * Shell-level in-session draft store for Contact creation and editing.
 *
 * Preserves unsaved Contact form edits across Pillar switches (+ New, Unified
 * Search, Notification Bell, Navigation Rail) and restores them on returning
 * to `/contacts` in the same session. Scoped by `userID` and cleared on save,
 * explicit discard, sign-out, or user switch.
 */
import { create } from 'zustand';
import type { components } from '../api/schema';

type Card = components['schemas']['ContactOutputBody'];
type Detail = components['schemas']['Detail'];
type Edit = components['schemas']['Edit'];

export type ContactDraftRow = Detail & { key: number; removed: boolean };

export const contactNameFieldKeys = [
  'first_name',
  'last_name',
  'organization',
  'name_prefix',
  'middle_name',
  'name_suffix',
  'department',
] as const;

export type ContactNameField = typeof contactNameFieldKeys[number];

const addressFieldKeys = [
  'street',
  'extended',
  'po_box',
  'locality',
  'region',
  'postal_code',
  'country',
] as const;

/** Email and Phone always keep one empty row at the bottom to type into. */
export const contactGrowingKinds = ['EMAIL', 'TEL'] as const;

export const contactLabelChoices: Partial<Record<Detail['kind'], string[]>> = {
  EMAIL: ['Home', 'Work', 'Other'],
  TEL: ['Mobile', 'Home', 'Work', 'Main', 'Other'],
  ADR: ['Home', 'Work', 'Other'],
  URL: ['Home', 'Work', 'Blog', 'Other'],
};

const defaultLabels: Partial<Record<Detail['kind'], string>> = {
  EMAIL: 'Home',
  TEL: 'Mobile',
  ADR: 'Home',
};

export interface ContactDraftInitial {
  first_name?: string;
  last_name?: string;
  email?: string;
}

export interface ContactDraftFields {
  names: Record<ContactNameField, string>;
  rows: ContactDraftRow[];
  photo: string | undefined;
  pickedLabels: number[];
  nextKey: number;
}

export interface ContactDraftSession {
  /** Signed-in User that owns this draft. */
  userID: string;
  /** `'new'` when creating a Contact, `'edit'` when editing an existing one. */
  mode: 'new' | 'edit';
  /** Active Address Book ID when the draft was started. */
  bookID: string;
  /** Contact ID being edited (empty string when `mode === 'new'`). */
  contactID: string;
  /** ETag captured when editing started. */
  ifMatch: string;
  /** Original Contact snapshot captured when editing started. */
  original?: Card;
  /** Current form field values. */
  fields: ContactDraftFields;
  /** True when the User has unsaved edits differing from `original`. */
  dirty: boolean;
}

export function isBlankGrowingRow(row: ContactDraftRow): boolean {
  return row.line < 0 && !row.value && !row.removed;
}

/**
 * Picks the first unused label for `kind` (usual default first), ignoring the
 * trailing blank Email/Phone row waiting at the bottom.
 */
export function nextLabelForKind(kind: Detail['kind'], rows: ContactDraftRow[]): string {
  const usual = defaultLabels[kind];
  const choices = [
    ...(usual ? [usual] : []),
    ...(contactLabelChoices[kind] ?? []).filter((choice) => choice !== usual),
  ];
  if (!choices.length) return '';
  const waiting = (row: ContactDraftRow) =>
    (contactGrowingKinds as readonly string[]).includes(row.kind) && isBlankGrowingRow(row);
  const used = new Set(
    rows
      .filter((row) => row.kind === kind && !row.removed && !waiting(row))
      .map((row) => row.label.trim().toLowerCase()),
  );
  return choices.find((choice) => !used.has(choice.toLowerCase())) ?? choices.at(-1)!;
}

/**
 * Keeps one trailing blank Email and Phone row at the bottom. Each trailing
 * row's label tracks the other rows until the User edits it (`picked`).
 */
export function ensureBlankGrowingRows(
  rows: ContactDraftRow[],
  allocKey: () => number,
  picked: Set<number>,
): ContactDraftRow[] {
  let out = rows.map((row) =>
    (contactGrowingKinds as readonly string[]).includes(row.kind) && isBlankGrowingRow(row) && !picked.has(row.key)
      ? { ...row, label: nextLabelForKind(row.kind, rows) }
      : row,
  );
  for (const kind of contactGrowingKinds) {
    if (!out.some((row) => row.kind === kind && isBlankGrowingRow(row))) {
      out = [...out, { kind, line: -1, label: nextLabelForKind(kind, out), value: '', key: allocKey(), removed: false }];
    }
  }
  return out;
}

export function createContactDraftFields(
  card: Card | undefined,
  initial?: ContactDraftInitial,
): ContactDraftFields {
  let keyCounter = 0;
  const allocKey = () => keyCounter++;
  const picked = new Set<number>();
  const names = Object.fromEntries(
    contactNameFieldKeys.map((field) => [
      field,
      card?.[field] ?? (field === 'first_name' || field === 'last_name' ? initial?.[field] ?? '' : ''),
    ]),
  ) as Record<ContactNameField, string>;
  const initialRows: ContactDraftRow[] = [
    ...(card?.details ?? []).map((detail) => ({ ...detail, key: allocKey(), removed: false })),
    ...(!card && initial?.email
      ? [{ kind: 'EMAIL' as const, line: -1, label: defaultLabels.EMAIL ?? '', value: initial.email, key: allocKey(), removed: false }]
      : []),
  ];
  const rows = ensureBlankGrowingRows(initialRows, allocKey, picked);
  return {
    names,
    rows,
    photo: undefined,
    pickedLabels: [],
    nextKey: keyCounter,
  };
}

/** Builds the PATCH or POST payload containing only fields that differ from `original`. */
export function buildContactChanges(
  original: Card | undefined,
  fields: Pick<ContactDraftFields, 'names' | 'rows' | 'photo'>,
): Edit {
  const body: Edit = {};
  if (fields.photo !== undefined) body.photo = fields.photo;
  for (const field of contactNameFieldKeys) {
    const value = fields.names[field].trim();
    if (original ? value !== (original[field] ?? '') : !!value) body[field] = value;
  }
  const originalDetails = original?.details ?? [];
  const details = fields.rows.flatMap(({ key: _key, removed, ...detail }) => {
    const old = originalDetails.find((item) => item.line === detail.line);
    if (removed) return old ? [{ ...detail, value: '', address: undefined }] : [];
    const addressChanged = addressFieldKeys.some(
      (field) => (detail.address?.[field] ?? '') !== (old?.address?.[field] ?? ''),
    );
    const dirty = old
      ? detail.value !== old.value || detail.label !== old.label || addressChanged
      : !!detail.value || addressChanged;
    return dirty ? [detail] : [];
  });
  if (details.length) body.details = details;
  return body;
}

export function isContactDraftDirty(
  original: Card | undefined,
  fields: Pick<ContactDraftFields, 'names' | 'rows' | 'photo'>,
): boolean {
  return Object.keys(buildContactChanges(original, fields)).length > 0;
}

export function createContactDraftSession(
  input: Omit<ContactDraftSession, 'dirty'>,
): ContactDraftSession {
  return {
    ...input,
    dirty: isContactDraftDirty(input.original, input.fields),
  };
}

export function hasContactDraftForUser(
  session: ContactDraftSession | null,
  userID: string,
): boolean {
  return Boolean(session && session.userID === userID && session.dirty);
}

interface ContactDraftState {
  session: ContactDraftSession | null;
  setSession: (session: ContactDraftSession) => void;
  updateFields: (userID: string, fields: ContactDraftFields) => void;
  clear: (userID?: string) => void;
  clearIfClean: (userID: string) => void;
}

export const useContactDraft = create<ContactDraftState>((set) => ({
  session: null,
  setSession: (session) => set({
    session: {
      ...session,
      dirty: isContactDraftDirty(session.original, session.fields),
    },
  }),
  updateFields: (userID, fields) => set((state) => {
    if (!state.session || state.session.userID !== userID) return state;
    return {
      session: {
        ...state.session,
        fields,
        dirty: isContactDraftDirty(state.session.original, fields),
      },
    };
  }),
  clear: (userID) => set((state) => {
    if (!state.session) return state;
    if (userID !== undefined && state.session.userID !== userID) return state;
    return { session: null };
  }),
  clearIfClean: (userID) => set((state) => {
    if (!state.session || state.session.userID !== userID || state.session.dirty) return state;
    return { session: null };
  }),
}));
