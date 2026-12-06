import type { DragEvent } from 'react';

/**
 * Distinct drag MIME type for reordering Mail Accounts in the sidebar.
 * Kept separate from `MAIL_ROWS_DRAG_TYPE` so dragging mail messages never
 * activates account reordering and dragging accounts never activates folder
 * or Unified drop cues.
 */
export const MAIL_ACCOUNT_DRAG_TYPE = 'application/x-outpost-mail-account';

export type AccountDropPlacement = 'before' | 'after';

export function isMailAccountDrag(event: Pick<DragEvent, 'dataTransfer'>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes(MAIL_ACCOUNT_DRAG_TYPE);
}

/**
 * Computes the next ordered list of account IDs when dragging `draggedID`
 * before or after `targetID`. Returns null when the drop would leave the
 * order unchanged or involves an unknown ID.
 */
export function computeAccountReorder(
  accountIDs: readonly string[],
  draggedID: string,
  targetID: string,
  placement: AccountDropPlacement,
): string[] | null {
  if (accountIDs.length < 2 || draggedID === targetID) return null;
  if (!accountIDs.includes(draggedID) || !accountIDs.includes(targetID)) return null;

  const without = accountIDs.filter((id) => id !== draggedID);
  const adjustedTarget = without.indexOf(targetID);
  const insertAt = placement === 'before' ? adjustedTarget : adjustedTarget + 1;
  const next = [
    ...without.slice(0, insertAt),
    draggedID,
    ...without.slice(insertAt),
  ];
  if (next.every((id, index) => id === accountIDs[index])) return null;
  return next;
}

/** Moves one account one slot earlier (-1) or later (+1), or returns null at the boundary. */
export function moveAccountByStep(
  accountIDs: readonly string[],
  accountID: string,
  delta: -1 | 1,
): string[] | null {
  const index = accountIDs.indexOf(accountID);
  if (index < 0) return null;
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= accountIDs.length) return null;
  const next = [...accountIDs];
  const [moved] = next.splice(index, 1);
  next.splice(nextIndex, 0, moved!);
  return next;
}

/** Reorders cached account objects to match `orderedIDs` without dropping any entries. */
export function applyAccountOrder<T extends { id: string }>(
  accounts: readonly T[],
  orderedIDs: readonly string[],
): T[] {
  const byID = new Map(accounts.map((account) => [account.id, account]));
  const result: T[] = [];
  const placed = new Set<string>();
  for (const id of orderedIDs) {
    const account = byID.get(id);
    if (account && !placed.has(id)) {
      result.push(account);
      placed.add(id);
    }
  }
  for (const account of accounts) {
    if (!placed.has(account.id)) result.push(account);
  }
  return result;
}
