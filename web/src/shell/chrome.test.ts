import { describe, expect, it } from 'vitest';
import {
  isShellNavigationEvent,
  isShellNavigationTarget,
  SHELL_NAVIGATION_ATTR,
  SHELL_NAVIGATION_SELECTOR,
  shellNavigationProps,
} from './chrome';

function makeFakeElement(matchesShell: boolean): EventTarget {
  return {
    closest(selector: string) {
      return selector === SHELL_NAVIGATION_SELECTOR && matchesShell ? {} : null;
    },
  } as unknown as EventTarget;
}

describe('shell chrome helpers', () => {
  it('exposes one semantic attribute and matches targets inside Shell chrome or popovers', () => {
    expect(shellNavigationProps).toEqual({ [SHELL_NAVIGATION_ATTR]: '' });

    const insideShell = makeFakeElement(true);
    const outsideShell = makeFakeElement(false);

    expect(isShellNavigationTarget(insideShell)).toBe(true);
    expect(isShellNavigationTarget(outsideShell)).toBe(false);
    expect(isShellNavigationTarget(null)).toBe(false);
    expect(isShellNavigationTarget(undefined)).toBe(false);
  });

  it('recognizes outside-press and focus-out dismissal events targeting Shell chrome', () => {
    const insideShell = makeFakeElement(true);
    const outsideShell = makeFakeElement(false);

    expect(
      isShellNavigationEvent('outside-press', { target: insideShell } as unknown as Event),
    ).toBe(true);
    expect(
      isShellNavigationEvent('outside-press', { target: outsideShell } as unknown as Event),
    ).toBe(false);
    expect(
      isShellNavigationEvent('focus-out', { relatedTarget: insideShell } as unknown as Event),
    ).toBe(true);
    expect(
      isShellNavigationEvent('focus-out', { relatedTarget: outsideShell } as unknown as Event),
    ).toBe(false);
    expect(isShellNavigationEvent('escape-key', { target: insideShell } as unknown as Event)).toBe(
      false,
    );
  });
});
