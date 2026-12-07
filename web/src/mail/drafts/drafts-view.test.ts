import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../../components/ui/context-menu-rules';
import { useCompose } from '../compose/store';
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

describe('useCompose discardOpenDrafts coordination', () => {
  beforeEach(() => {
    useCompose.getState().reset();
  });

  it('closes immediately without calling flush when the open draft ID is discarded', async () => {
    const flush = vi.fn().mockResolvedValue(undefined);
    await useCompose.getState().open({
      subject: 'Open draft',
      draft: { id: 'drf_open1', etag: '"drf_open1-1"' },
    });
    useCompose.getState().setFlush(flush);

    useCompose.getState().discardOpenDrafts({ draftIDs: ['drf_open1'] });

    expect(useCompose.getState().session).toBeNull();
    expect(useCompose.getState().activeDraftID).toBeNull();
    expect(useCompose.getState().flush).toBeNull();
    expect(flush).not.toHaveBeenCalled();
  });

  it('closes when an autosaved new draft (tracked via activeDraftID) is discarded', async () => {
    await useCompose.getState().open({ subject: 'Autosaved' });
    const session = useCompose.getState().session!;
    useCompose.getState().setActiveDraftID(session.key, 'drf_auto1');

    useCompose.getState().discardOpenDrafts({ draftIDs: ['drf_auto1'] });

    expect(useCompose.getState().session).toBeNull();
  });

  it('closes when a promoted remote draft message ID is discarded', async () => {
    await useCompose.getState().open({
      subject: 'Remote draft',
      draft: { id: 'drf_prom1', etag: '"drf_prom1-1"' },
      sourceDraftMessageID: 'msg_remote1',
    });

    useCompose.getState().discardOpenDrafts({ messageIDs: ['msg_remote1'] });

    expect(useCompose.getState().session).toBeNull();
  });

  it('leaves the open composer untouched when other drafts are discarded', async () => {
    await useCompose.getState().open({
      subject: 'Keep open',
      draft: { id: 'drf_keep', etag: '"drf_keep-1"' },
    });

    useCompose.getState().discardOpenDrafts({ draftIDs: ['drf_other'], messageIDs: ['msg_other'] });

    expect(useCompose.getState().session).not.toBeNull();
    expect(useCompose.getState().activeDraftID).toBe('drf_keep');
  });
});
