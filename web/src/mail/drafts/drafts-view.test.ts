import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../../components/ui/context-menu-rules';
import { draftRowContextActions, type DraftRowMenuTarget } from './drafts-view';

function makeTarget(overrides: Partial<DraftRowMenuTarget> = {}): DraftRowMenuTarget {
  return {
    pending: false,
    onOpen: vi.fn(),
    onDiscard: vi.fn(),
    ...overrides,
  };
}

describe('draftRowContextActions', () => {
  it('shows Open draft and danger Discard when targeting a single draft', () => {
    const target = makeTarget();
    const entries = resolveContextMenuEntries(draftRowContextActions, { target, count: 1 });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Open draft',
      '---',
      'Discard',
    ]);
    const openItem = entries.find((entry) => entry.kind === 'item' && entry.id === 'open');
    const discardItem = entries.find((entry) => entry.kind === 'item' && entry.id === 'discard');
    expect(discardItem?.kind === 'item' && discardItem.tone).toBe('danger');
    if (openItem?.kind === 'item') openItem.onSelect({ target, count: 1 });
    if (discardItem?.kind === 'item') discardItem.onSelect({ target, count: 1 });
    expect(target.onOpen).toHaveBeenCalledTimes(1);
    expect(target.onDiscard).toHaveBeenCalledTimes(1);
  });

  it('hides Open draft and shows Discard N drafts with no leading separator for multi-select', () => {
    const target = makeTarget({ pending: true });
    const entries = resolveContextMenuEntries(draftRowContextActions, { target, count: 3 });
    expect(entries.map((entry) => (entry.kind === 'separator' ? '---' : entry.label))).toEqual([
      'Discard 3 drafts',
    ]);
    const discardItem = entries[0];
    expect(discardItem?.kind === 'item' && discardItem.disabled).toBe(true);
    expect(discardItem?.kind === 'item' && discardItem.tone).toBe('danger');
  });
});
