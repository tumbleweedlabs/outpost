import { describe, expect, it } from 'vitest';
import {
  MAIL_ACCOUNT_DRAG_TYPE,
  applyAccountOrder,
  computeAccountReorder,
  isMailAccountDrag,
  moveAccountByStep,
} from './account-order';
import { MAIL_ROWS_DRAG_TYPE } from './folder-manage';

describe('account-order', () => {
  it('uses a drag type distinct from mail row drags', () => {
    expect(MAIL_ACCOUNT_DRAG_TYPE).not.toBe(MAIL_ROWS_DRAG_TYPE);
    expect(
      isMailAccountDrag({
        dataTransfer: { types: [MAIL_ACCOUNT_DRAG_TYPE] } as unknown as DataTransfer,
      }),
    ).toBe(true);
    expect(
      isMailAccountDrag({
        dataTransfer: { types: [MAIL_ROWS_DRAG_TYPE] } as unknown as DataTransfer,
      }),
    ).toBe(false);
  });

  it('reorders accounts cleanly and skips no-op drops', () => {
    const ids = ['mac_a', 'mac_b', 'mac_c'];

    // No-op drops: self, immediately before next sibling, immediately after previous sibling.
    expect(computeAccountReorder(ids, 'mac_a', 'mac_a', 'before')).toBeNull();
    expect(computeAccountReorder(ids, 'mac_a', 'mac_b', 'before')).toBeNull();
    expect(computeAccountReorder(ids, 'mac_b', 'mac_a', 'after')).toBeNull();
    expect(computeAccountReorder(ids, 'mac_c', 'mac_b', 'after')).toBeNull();
    expect(computeAccountReorder(['mac_a'], 'mac_a', 'mac_a', 'after')).toBeNull();
    expect(computeAccountReorder(ids, 'mac_missing', 'mac_a', 'before')).toBeNull();

    // Real moves.
    expect(computeAccountReorder(ids, 'mac_a', 'mac_b', 'after')).toEqual([
      'mac_b',
      'mac_a',
      'mac_c',
    ]);
    expect(computeAccountReorder(ids, 'mac_a', 'mac_c', 'after')).toEqual([
      'mac_b',
      'mac_c',
      'mac_a',
    ]);
    expect(computeAccountReorder(ids, 'mac_c', 'mac_a', 'before')).toEqual([
      'mac_c',
      'mac_a',
      'mac_b',
    ]);
    expect(computeAccountReorder(ids, 'mac_c', 'mac_b', 'before')).toEqual([
      'mac_a',
      'mac_c',
      'mac_b',
    ]);
    expect(computeAccountReorder(ids, 'mac_b', 'mac_a', 'before')).toEqual([
      'mac_b',
      'mac_a',
      'mac_c',
    ]);
  });

  it('moves accounts step-by-step and stops at boundaries', () => {
    const ids = ['mac_a', 'mac_b', 'mac_c'];
    expect(moveAccountByStep(ids, 'mac_a', -1)).toBeNull();
    expect(moveAccountByStep(ids, 'mac_c', 1)).toBeNull();
    expect(moveAccountByStep(ids, 'mac_missing', 1)).toBeNull();
    expect(moveAccountByStep(ids, 'mac_a', 1)).toEqual(['mac_b', 'mac_a', 'mac_c']);
    expect(moveAccountByStep(ids, 'mac_c', -1)).toEqual(['mac_a', 'mac_c', 'mac_b']);
  });

  it('applies ordered IDs to cached account records without losing entries', () => {
    const accounts = [
      { id: 'mac_a', name: 'Personal' },
      { id: 'mac_b', name: 'Work' },
      { id: 'mac_c', name: 'Archive' },
    ];
    expect(applyAccountOrder(accounts, ['mac_c', 'mac_a', 'mac_b']).map((a) => a.id)).toEqual([
      'mac_c',
      'mac_a',
      'mac_b',
    ]);
    // Any unmentioned account is preserved at the end rather than dropped.
    expect(applyAccountOrder(accounts, ['mac_c', 'mac_a']).map((a) => a.id)).toEqual([
      'mac_c',
      'mac_a',
      'mac_b',
    ]);
  });
});
