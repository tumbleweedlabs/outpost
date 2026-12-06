import { describe, expect, it } from 'vitest';
import { decideRevealStep } from './view-state';

describe('decideRevealStep', () => {
  const base = {
    targetId: 'itm_target',
    disabled: false,
    ready: true,
    items: [{ id: 'itm_1' }, { id: 'itm_2' }],
    cursors: ['cur_1'],
    hasNextPage: true,
    isFetching: false,
    isFetchNextPageError: false,
  };

  it('waits when no target is requested, disabled, or listing is not ready', () => {
    expect(decideRevealStep({ ...base, targetId: undefined })).toEqual({ kind: 'wait' });
    expect(decideRevealStep({ ...base, disabled: true })).toEqual({ kind: 'wait' });
    expect(decideRevealStep({ ...base, ready: false })).toEqual({ kind: 'wait' });
  });

  it('selects immediately once the target item is loaded, even during a background refetch', () => {
    expect(
      decideRevealStep({
        ...base,
        items: [{ id: 'itm_1' }, { id: 'itm_target' }],
        isFetching: true,
      }),
    ).toEqual({ kind: 'select', id: 'itm_target' });
  });

  it('waits while a fetch is in flight and the target is not loaded yet', () => {
    expect(decideRevealStep({ ...base, isFetching: true, hasNextPage: false })).toEqual({ kind: 'wait' });
  });

  it('fetches the next page when the target is missing and more pages remain', () => {
    expect(decideRevealStep(base)).toEqual({ kind: 'fetch-next' });
    expect(decideRevealStep({ ...base, cursors: ['cur_1', 'cur_2'] })).toEqual({ kind: 'fetch-next' });
  });

  it('gives up cleanly when pages run out or the next-page fetch errors', () => {
    expect(decideRevealStep({ ...base, hasNextPage: false })).toEqual({ kind: 'give-up' });
    expect(decideRevealStep({ ...base, isFetchNextPageError: true })).toEqual({ kind: 'give-up' });
  });

  it('guards against repeated cursors and excessive page counts', () => {
    expect(decideRevealStep({ ...base, cursors: ['cur_1', 'cur_1'] })).toEqual({ kind: 'give-up' });
    expect(decideRevealStep({ ...base, cursors: [undefined] })).toEqual({ kind: 'give-up' });
    expect(decideRevealStep({ ...base, cursors: ['c1', 'c2', 'c3'], maxPages: 3 })).toEqual({ kind: 'give-up' });
  });
});
