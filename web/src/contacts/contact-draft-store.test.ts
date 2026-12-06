import { beforeEach, describe, expect, it } from 'vitest';
import {
  buildContactChanges,
  createContactDraftFields,
  createContactDraftSession,
  ensureBlankGrowingRows,
  hasContactDraftForUser,
  isBlankGrowingRow,
  isContactDraftDirty,
  nextLabelForKind,
  useContactDraft,
} from './contact-draft-store';
import type { components } from '../api/schema';

type Card = components['schemas']['ContactOutputBody'];

const sampleCard: Card = {
  id: 'contact-1',
  address_book_id: 'book-1',
  etag: '"etag-1"',
  first_name: 'Ada',
  last_name: 'Lovelace',
  organization: 'Analytical Engine',
  name_prefix: '',
  middle_name: '',
  name_suffix: '',
  department: '',
  has_photo: false,
  details: [
    { kind: 'EMAIL', line: 0, label: 'Work', value: 'ada@engine.test' },
  ],
};

describe('contact draft store', () => {
  beforeEach(() => {
    useContactDraft.getState().clear();
  });

  it('detects dirty changes for new and existing contacts', () => {
    const blankNew = createContactDraftFields(undefined);
    expect(isContactDraftDirty(undefined, blankNew)).toBe(false);
    expect(buildContactChanges(undefined, blankNew)).toEqual({});

    const typedNew = {
      ...blankNew,
      names: { ...blankNew.names, first_name: 'Grace' },
    };
    expect(isContactDraftDirty(undefined, typedNew)).toBe(true);
    expect(buildContactChanges(undefined, typedNew)).toEqual({ first_name: 'Grace' });

    const editFields = createContactDraftFields(sampleCard);
    expect(isContactDraftDirty(sampleCard, editFields)).toBe(false);

    const edited = {
      ...editFields,
      names: { ...editFields.names, last_name: 'Byron' },
    };
    expect(isContactDraftDirty(sampleCard, edited)).toBe(true);
    expect(buildContactChanges(sampleCard, edited)).toEqual({ last_name: 'Byron' });

    // Reverting back to the original value makes the draft clean again.
    const reverted = {
      ...edited,
      names: { ...edited.names, last_name: 'Lovelace' },
    };
    expect(isContactDraftDirty(sampleCard, reverted)).toBe(false);
  });

  it('marks a seeded new contact draft dirty immediately', () => {
    const fields = createContactDraftFields(undefined, { first_name: 'Ada', last_name: 'Lovelace' });
    const session = createContactDraftSession({
      userID: 'user-a',
      mode: 'new',
      bookID: 'book-1',
      contactID: '',
      ifMatch: '',
      fields,
    });
    expect(session.dirty).toBe(true);
    useContactDraft.getState().setSession(session);
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(true);
  });

  it('updates fields, preserves dirty drafts on clearIfClean, and clears on save or discard', () => {
    const fields = createContactDraftFields(sampleCard);
    useContactDraft.getState().setSession(createContactDraftSession({
      userID: 'user-a',
      mode: 'edit',
      bookID: 'book-1',
      contactID: sampleCard.id,
      ifMatch: '"etag-1"',
      original: sampleCard,
      fields,
    }));

    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(false);
    useContactDraft.getState().clearIfClean('user-a');
    expect(useContactDraft.getState().session).toBeNull();

    useContactDraft.getState().setSession(createContactDraftSession({
      userID: 'user-a',
      mode: 'edit',
      bookID: 'book-1',
      contactID: sampleCard.id,
      ifMatch: '"etag-1"',
      original: sampleCard,
      fields,
    }));
    useContactDraft.getState().updateFields('user-a', {
      ...fields,
      names: { ...fields.names, organization: 'Babbage Labs' },
    });

    expect(useContactDraft.getState().session?.dirty).toBe(true);
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(true);

    useContactDraft.getState().clearIfClean('user-a');
    expect(useContactDraft.getState().session?.fields.names.organization).toBe('Babbage Labs');

    useContactDraft.getState().clear('user-a');
    expect(useContactDraft.getState().session).toBeNull();
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(false);
  });

  it('isolates drafts across users', () => {
    const fields = createContactDraftFields(undefined, { first_name: 'Secret' });
    useContactDraft.getState().setSession(createContactDraftSession({
      userID: 'user-a',
      mode: 'new',
      bookID: 'book-1',
      contactID: '',
      ifMatch: '',
      fields,
    }));

    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-a')).toBe(true);
    expect(hasContactDraftForUser(useContactDraft.getState().session, 'user-b')).toBe(false);

    useContactDraft.getState().updateFields('user-b', createContactDraftFields(undefined));
    useContactDraft.getState().clear('user-b');
    expect(useContactDraft.getState().session?.fields.names.first_name).toBe('Secret');

    useContactDraft.getState().clear();
    expect(useContactDraft.getState().session).toBeNull();
  });

  it('maintains trailing blank Email and Phone growing rows with unused default labels', () => {
    let key = 1;
    const allocKey = () => key++;
    const picked = new Set<number>();

    const initial = ensureBlankGrowingRows([], allocKey, picked);
    expect(initial).toHaveLength(2);
    expect(initial.every(isBlankGrowingRow)).toBe(true);
    expect(initial.find((row) => row.kind === 'EMAIL')?.label).toBe('Home');
    expect(initial.find((row) => row.kind === 'TEL')?.label).toBe('Mobile');

    // Filling the Home email row appends a fresh blank Work email row.
    const withOneEmail = ensureBlankGrowingRows(
      initial.map((row) => row.kind === 'EMAIL' ? { ...row, value: 'ada@home.test' } : row),
      allocKey,
      picked,
    );
    const emails = withOneEmail.filter((row) => row.kind === 'EMAIL');
    expect(emails).toHaveLength(2);
    expect(emails[1]!.value).toBe('');
    expect(emails[1]!.label).toBe('Work');
    expect(nextLabelForKind('EMAIL', withOneEmail)).toBe('Work');

    // User-picked label on the trailing blank row is preserved.
    picked.add(emails[1]!.key);
    const withCustomLabel = ensureBlankGrowingRows(
      withOneEmail.map((row) => row.key === emails[1]!.key ? { ...row, label: 'Personal' } : row),
      allocKey,
      picked,
    );
    expect(withCustomLabel.find((row) => row.key === emails[1]!.key)?.label).toBe('Personal');
  });
});
