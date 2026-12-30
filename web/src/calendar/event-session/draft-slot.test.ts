// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createCalendarDraftSlot, hasCalendarDraftInSlot } from './draft-slot';

describe('calendar draft slot', () => {
  it('starts empty and tracks dirty draft state for a User', () => {
    const slot = createCalendarDraftSlot();

    expect(slot.getState().userID).toBeNull();
    expect(slot.getState().hasDirtyDraft).toBe(false);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);

    slot.getState().setDirty('user-a', true);
    expect(slot.getState().userID).toBe('user-a');
    expect(slot.getState().hasDirtyDraft).toBe(true);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(true);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-b')).toBe(false);

    slot.getState().setDirty('user-a', false);
    expect(slot.getState().userID).toBeNull();
    expect(slot.getState().hasDirtyDraft).toBe(false);
    expect(hasCalendarDraftInSlot(slot.getState(), 'user-a')).toBe(false);
  });

  it('prevents another User from clearing or unsetting an active User dirty flag', () => {
    const slot = createCalendarDraftSlot();
    slot.getState().setDirty('user-a', true);

    slot.getState().setDirty('user-b', false);
    expect(slot.getState().userID).toBe('user-a');
    expect(slot.getState().hasDirtyDraft).toBe(true);

    slot.getState().clear('user-b');
    expect(slot.getState().userID).toBe('user-a');
    expect(slot.getState().hasDirtyDraft).toBe(true);
  });

  it('clears matching userID or clears globally when userID is omitted and notifies clear listeners', () => {
    const slot = createCalendarDraftSlot();
    const clearCalls: Array<string | undefined> = [];
    const unsubscribe = slot.subscribeClear((userID) => {
      clearCalls.push(userID);
    });
    const stateListener = vi.fn();
    slot.subscribe(stateListener);

    slot.getState().setDirty('user-a', true);
    slot.getState().clear('user-a');
    expect(slot.getState().userID).toBeNull();
    expect(slot.getState().hasDirtyDraft).toBe(false);

    slot.getState().setDirty('user-b', true);
    slot.getState().clear();
    expect(slot.getState().userID).toBeNull();
    expect(slot.getState().hasDirtyDraft).toBe(false);

    expect(clearCalls).toEqual(['user-a', undefined]);
    expect(stateListener).toHaveBeenCalled();

    unsubscribe();
    slot.getState().clear('user-a');
    expect(clearCalls).toEqual(['user-a', undefined]);
  });
});
