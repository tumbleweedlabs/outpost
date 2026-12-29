import { isPersistentBrowserStorageAllowed } from '../../cache/active-store';

export const SPLIT_KEY_STEP_PX = 16;
export const SPLIT_KEY_BIG_STEP_PX = 64;
export const SPLIT_SEPARATOR_PX = 1;

export type SplitOrientation = 'vertical' | 'horizontal';

export interface SplitLimits {
  minPrimaryRem: number;
  minSecondaryRem: number;
}

export interface SplitBounds {
  min: number;
  max: number;
}

export function splitBounds(extent: number, limits: SplitLimits, remPx: number): SplitBounds {
  const min = limits.minPrimaryRem * remPx;
  const max = Math.max(min, extent - limits.minSecondaryRem * remPx - SPLIT_SEPARATOR_PX);
  return { min, max };
}

export function clampSplitSize(
  value: number,
  extent: number,
  limits: SplitLimits,
  remPx: number,
): number {
  const { min, max } = splitBounds(extent, limits, remPx);
  return Math.min(Math.max(value, min), max);
}

export function splitPercent(value: number, extent: number): number {
  return extent > 0 ? Math.round((value / extent) * 100) : 0;
}

export type SplitKeyResult = { handled: false } | { handled: true; next: number | null };

export function splitKeyAction(
  key: string,
  options: {
    orientation: SplitOrientation;
    rtl?: boolean;
    shiftKey?: boolean;
    current: number;
  },
): SplitKeyResult {
  const { orientation, rtl = false, shiftKey = false, current } = options;
  const vertical = orientation === 'vertical';
  const step = shiftKey ? SPLIT_KEY_BIG_STEP_PX : SPLIT_KEY_STEP_PX;
  const grow = vertical ? (rtl ? 'ArrowLeft' : 'ArrowRight') : 'ArrowDown';
  const shrink = vertical ? (rtl ? 'ArrowRight' : 'ArrowLeft') : 'ArrowUp';

  switch (key) {
    case grow:
      return { handled: true, next: current + step };
    case shrink:
      return { handled: true, next: current - step };
    case 'Home':
      return { handled: true, next: 0 };
    case 'End':
      return { handled: true, next: Number.MAX_SAFE_INTEGER };
    case 'Enter':
      return { handled: true, next: null };
    default:
      return { handled: false };
  }
}

export function parseStoredSplitSize(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function defaultStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readStoredSplitSize(
  storageKey: string,
  storage: Pick<Storage, 'getItem'> | null = defaultStorage(),
): number | null {
  if (!storage || !isPersistentBrowserStorageAllowed()) return null;
  try {
    return parseStoredSplitSize(storage.getItem(storageKey));
  } catch {
    return null;
  }
}

export function writeStoredSplitSize(
  storageKey: string,
  size: number | null,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null = defaultStorage(),
): void {
  if (!storage || !isPersistentBrowserStorageAllowed()) return;
  try {
    if (size === null) storage.removeItem(storageKey);
    else storage.setItem(storageKey, String(Math.round(size)));
  } catch {
    // Browser storage is a convenience; the split still works without it.
  }
}
