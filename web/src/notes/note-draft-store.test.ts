import { beforeEach, describe, expect, it } from 'vitest';
import { hasNotesDraftForUser, useNotesDraft } from './note-draft-store';

describe('notes draft store', () => {
  beforeEach(() => {
    useNotesDraft.getState().clear();
  });

  it('tracks dirty status per user and clears when saved or unmounted', () => {
    expect(hasNotesDraftForUser(useNotesDraft.getState().active, 'user-a')).toBe(false);

    useNotesDraft.getState().setActive('user-a', 'note-1', true);
    expect(hasNotesDraftForUser(useNotesDraft.getState().active, 'user-a')).toBe(true);
    expect(hasNotesDraftForUser(useNotesDraft.getState().active, 'user-b')).toBe(false);

    // Clearing a different note does not drop note-1's dirty flag.
    useNotesDraft.getState().clearItem('user-a', 'note-2');
    expect(hasNotesDraftForUser(useNotesDraft.getState().active, 'user-a')).toBe(true);

    // Marking note-1 clean clears the indicator.
    useNotesDraft.getState().setActive('user-a', 'note-1', false);
    expect(hasNotesDraftForUser(useNotesDraft.getState().active, 'user-a')).toBe(false);

    // Global clear wipes any active draft on sign-out.
    useNotesDraft.getState().setActive('user-a', 'note-1', true);
    useNotesDraft.getState().clear('user-b');
    expect(hasNotesDraftForUser(useNotesDraft.getState().active, 'user-a')).toBe(true);
    useNotesDraft.getState().clear('user-a');
    expect(hasNotesDraftForUser(useNotesDraft.getState().active, 'user-a')).toBe(false);
  });
});
