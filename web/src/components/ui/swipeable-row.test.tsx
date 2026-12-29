import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  SwipeableListProvider,
  SwipeableRow,
  createSwipePointerTracker,
  createSwipeRemovalRunner,
  resolvePrimaryActionIndex,
  type SwipeableRowAction,
} from './swipeable-row';

function makeAction(
  key: string,
  label: string,
  overrides: Partial<SwipeableRowAction> = {},
): SwipeableRowAction {
  return {
    key,
    label,
    onPress: vi.fn(),
    ...overrides,
  };
}

describe('createSwipePointerTracker', () => {
  const baseConfig = {
    enabled: true,
    startOffset: 0,
    leftTrayWidth: 136,
    rightTrayWidth: 68,
    rowWidth: 390,
    viewportWidth: 390,
    canFullSwipeLeft: true,
    canFullSwipeRight: true,
    leftPrimaryKind: 'removing' as const,
    rightPrimaryKind: 'in-place' as const,
  };

  it('ignores mouse pointers completely', () => {
    const tracker = createSwipePointerTracker();
    expect(
      tracker.pointerDown(
        {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: 200,
          clientY: 50,
          timeStamp: 100,
        },
        baseConfig,
      ),
    ).toBe(false);
    expect(
      tracker.pointerMove(
        {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: 100,
          clientY: 50,
          timeStamp: 120,
        },
        baseConfig,
      ),
    ).toBeNull();
  });

  it('excludes symmetric 24px left and right viewport edge bezels whether closed or open', () => {
    const tracker = createSwipePointerTracker();
    for (const startOffset of [0, -136, 68]) {
      const config = { ...baseConfig, startOffset };
      // Left edge (<= 24px)
      expect(
        tracker.pointerDown(
          {
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 24,
            clientY: 50,
            timeStamp: 100,
          },
          config,
        ),
      ).toBe(false);
      // Right edge (>= 390 - 24 = 366px)
      expect(
        tracker.pointerDown(
          {
            pointerId: 2,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 366,
            clientY: 50,
            timeStamp: 100,
          },
          config,
        ),
      ).toBe(false);
      // Safe interior (25..365px)
      expect(
        tracker.pointerDown(
          {
            pointerId: 3,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 200,
            clientY: 50,
            timeStamp: 100,
          },
          config,
        ),
      ).toBe(true);
      tracker.reset();
    }
  });

  it('cancels in favor of vertical scroll before horizontal lock and respects 10px slop', () => {
    const tracker = createSwipePointerTracker();
    tracker.pointerDown(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 200,
        clientY: 100,
        timeStamp: 0,
      },
      baseConfig,
    );
    // Inside 10px slop -> stays pending (null)
    expect(
      tracker.pointerMove(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 192,
          clientY: 102,
          timeStamp: 16,
        },
        baseConfig,
      ),
    ).toBeNull();
    // Vertical scroll dominates (>= 12px)
    expect(
      tracker.pointerMove(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 190,
          clientY: 115,
          timeStamp: 32,
        },
        baseConfig,
      ),
    ).toBeNull();
    // Subsequent horizontal movement stays cancelled for this gesture
    expect(
      tracker.pointerMove(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 80,
          clientY: 115,
          timeStamp: 48,
        },
        baseConfig,
      ),
    ).toBeNull();
  });

  it('does not lock horizontally when the swiped side has no actions', () => {
    const tracker = createSwipePointerTracker();
    const leftOnly = { ...baseConfig, rightTrayWidth: 0, canFullSwipeRight: false };
    tracker.pointerDown(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 100,
        clientY: 50,
        timeStamp: 0,
      },
      leftOnly,
    );
    const moveRight = tracker.pointerMove(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 140,
        clientY: 50,
        timeStamp: 16,
      },
      leftOnly,
    );
    expect(moveRight).toBeNull();
  });

  it('reveals tray on partial swipe and commits primary action past full-swipe threshold', () => {
    const tracker = createSwipePointerTracker();
    // Partial left swipe -> opens tray at -136
    tracker.pointerDown(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 300,
        clientY: 50,
        timeStamp: 0,
      },
      baseConfig,
    );
    const step1 = tracker.pointerMove(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 210,
        clientY: 52,
        timeStamp: 40,
      },
      baseConfig,
    );
    expect(step1?.lockedJustNow).toBe(true);
    expect(step1?.activeSide).toBe('left');
    expect(step1?.armedSide).toBeNull();
    const releasePartial = tracker.pointerUp(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 210,
        clientY: 52,
        timeStamp: 160,
      },
      baseConfig,
    );
    expect(releasePartial?.outcome).toBe('open');
    expect(releasePartial?.nextOpenSide).toBe('left');
    expect(releasePartial?.targetOffset).toBe(-136);

    // Full left swipe past threshold (241.8px) -> arms and commits removing left action
    tracker.pointerDown(
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 340,
        clientY: 50,
        timeStamp: 200,
      },
      baseConfig,
    );
    tracker.pointerMove(
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 200,
        clientY: 50,
        timeStamp: 230,
      },
      baseConfig,
    );
    const armedStep = tracker.pointerMove(
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 60,
        clientY: 50,
        timeStamp: 260,
      },
      baseConfig,
    );
    expect(armedStep?.armedSide).toBe('left');
    const releaseCommit = tracker.pointerUp(
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 60,
        clientY: 50,
        timeStamp: 270,
      },
      baseConfig,
    );
    expect(releaseCommit?.outcome).toBe('commit');
    expect(releaseCommit?.commitSide).toBe('left');
    expect(releaseCommit?.commitKind).toBe('removing');
  });

  it('never commits on pointerCancel or multi-touch interruption', () => {
    const tracker = createSwipePointerTracker();
    tracker.pointerDown(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 340,
        clientY: 50,
        timeStamp: 0,
      },
      baseConfig,
    );
    tracker.pointerMove(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 60,
        clientY: 50,
        timeStamp: 50,
      },
      baseConfig,
    );
    const cancelled = tracker.pointerCancel(1);
    expect(cancelled).toBe(true);
    // Subsequent pointerUp is ignored
    expect(
      tracker.pointerUp(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 60,
          clientY: 50,
          timeStamp: 60,
        },
        baseConfig,
      ),
    ).toBeNull();
  });

  it('cancels without locking or committing if enabled flips false between pointerDown and pointerMove/Up', () => {
    const tracker = createSwipePointerTracker();
    // Touch starts while enabled (e.g. user holds to trigger touch multi-select)
    expect(
      tracker.pointerDown(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 300,
          clientY: 50,
          timeStamp: 0,
        },
        baseConfig,
      ),
    ).toBe(true);

    // Long-press fires and flips enabled -> false before the finger slides
    const disabledConfig = { ...baseConfig, enabled: false };
    expect(
      tracker.pointerMove(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 50,
          clientY: 50,
          timeStamp: 550,
        },
        disabledConfig,
      ),
    ).toBeNull();
    expect(tracker.isSwiping()).toBe(false);
    expect(
      tracker.pointerUp(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 50,
          clientY: 50,
          timeStamp: 560,
        },
        disabledConfig,
      ),
    ).toBeNull();

    // Also cancels an already-locked swipe if enabled flips false mid-drag
    tracker.pointerDown(
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 300,
        clientY: 50,
        timeStamp: 600,
      },
      baseConfig,
    );
    const locked = tracker.pointerMove(
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 220,
        clientY: 50,
        timeStamp: 620,
      },
      baseConfig,
    );
    expect(locked?.lockedJustNow).toBe(true);
    const interrupted = tracker.pointerMove(
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 150,
        clientY: 50,
        timeStamp: 640,
      },
      disabledConfig,
    );
    expect(interrupted?.cancelled).toBe(true);
    expect(tracker.isSwiping()).toBe(false);
  });

  it('reports cancellation when a second finger interrupts mid-swipe so the row recovers cleanly to 0', () => {
    const tracker = createSwipePointerTracker();
    tracker.pointerDown(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 320,
        clientY: 50,
        timeStamp: 0,
      },
      baseConfig,
    );
    const step = tracker.pointerMove(
      {
        pointerId: 1,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 200,
        clientY: 50,
        timeStamp: 30,
      },
      baseConfig,
    );
    expect(step?.lockedJustNow).toBe(true);
    expect(tracker.isSwiping()).toBe(true);

    // Second finger arrives -> abort() reports true and clears active swipe so row settles back to 0
    expect(tracker.abort()).toBe(true);
    expect(tracker.isSwiping()).toBe(false);
    expect(
      tracker.pointerUp(
        {
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 180,
          clientY: 50,
          timeStamp: 60,
        },
        baseConfig,
      ),
    ).toBeNull();
  });
});

describe('createSwipeRemovalRunner', () => {
  it('restores when onPress returns false, throws, resolves to false, or rejects', async () => {
    const runner = createSwipeRemovalRunner();
    const onRestore = vi.fn();

    // Synchronous false
    runner.start({ action: { onPress: () => false }, reducedMotion: true, onRestore });
    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(runner.isActive()).toBe(false);

    // Synchronous throw
    runner.start({
      action: {
        onPress: () => {
          throw new Error('boom');
        },
      },
      reducedMotion: true,
      onRestore,
    });
    expect(onRestore).toHaveBeenCalledTimes(2);

    // Async Promise resolving to false
    runner.start({ action: { onPress: async () => false }, reducedMotion: true, onRestore });
    await Promise.resolve();
    await Promise.resolve();
    expect(onRestore).toHaveBeenCalledTimes(3);

    // Async Promise rejecting
    runner.start({
      action: { onPress: () => Promise.reject(new Error('network')) },
      reducedMotion: true,
      onRestore,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(onRestore).toHaveBeenCalledTimes(4);
  });

  it('flushes pending removing onPress once immediately on unmount/resetKey within 220ms', () => {
    vi.useFakeTimers();
    try {
      const runner = createSwipeRemovalRunner();
      const onPress = vi.fn();
      const onRestore = vi.fn();

      runner.start({ action: { onPress }, reducedMotion: false, delayMs: 220, onRestore });
      expect(onPress).not.toHaveBeenCalled();

      // Unmount / resetKey at 50ms flushes onPress immediately without waiting for timer
      vi.advanceTimersByTime(50);
      runner.flushPending({ allowRestore: false });
      expect(onPress).toHaveBeenCalledTimes(1);

      // Advancing past 220ms must NOT double-invoke onPress
      vi.advanceTimersByTime(300);
      expect(onPress).toHaveBeenCalledTimes(1);
      expect(onRestore).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses monotonically increasing tokens so a stale async failure cannot restore a newer removal', async () => {
    const runner = createSwipeRemovalRunner();
    const restoreFirst = vi.fn();
    const restoreSecond = vi.fn();

    let rejectFirst!: (err: Error) => void;
    const firstToken = runner.start({
      action: {
        onPress: () =>
          new Promise<boolean>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      },
      reducedMotion: true,
      onRestore: restoreFirst,
    });

    // Row resets/recycles and starts a second removal before first rejects
    runner.flushPending({ allowRestore: false });
    const secondToken = runner.start({
      action: { onPress: () => true },
      reducedMotion: true,
      onRestore: restoreSecond,
    });

    expect(secondToken).toBeGreaterThan(firstToken);
    rejectFirst(new Error('stale failure'));
    await Promise.resolve();
    await Promise.resolve();

    expect(restoreFirst).not.toHaveBeenCalled();
    expect(restoreSecond).not.toHaveBeenCalled();
    expect(runner.activeToken()).toBe(secondToken);
  });
});

describe('SwipeableRow markup and Wave-2 API contracts', () => {
  it('resolves primary action index for first vs outer-edge targets', () => {
    expect(resolvePrimaryActionIndex('left', 3, 'first')).toBe(0);
    expect(resolvePrimaryActionIndex('left', 3, 'outer-edge')).toBe(2);
    expect(resolvePrimaryActionIndex('left', 0, 'outer-edge')).toBe(-1);
    expect(resolvePrimaryActionIndex('right', 2, 'first')).toBe(0);
    expect(resolvePrimaryActionIndex('right', 2, 'outer-edge')).toBe(0);
  });

  it('renders accessible tray buttons with tabIndex=-1 when closed and tabIndex=0 when open', () => {
    const leftActions: SwipeableRowAction[] = [
      makeAction('archive', 'Archive', {
        tone: 'accent',
        kind: 'removing',
        ariaLabel: 'Archive Trail note 01',
      }),
      makeAction('trash', 'Trash', {
        tone: 'danger',
        kind: 'removing',
        ariaLabel: 'Move Trail note 01 to Trash',
      }),
    ];

    const closedHtml = renderToStaticMarkup(
      <SwipeableListProvider>
        <SwipeableRow rowId="msg_1" leftActions={leftActions}>
          <button type="button">Trail note 01</button>
        </SwipeableRow>
      </SwipeableListProvider>,
    );
    // Idle rows keep tray buttons unmounted so virtual lists stay lean and off-screen buttons never enter Tab order.
    expect(closedHtml).not.toContain('swipeable-row-action');
    expect(closedHtml).toContain('data-swipe-enabled="true"');

    const openHtml = renderToStaticMarkup(
      <SwipeableRow rowId="msg_1" openSide="left" leftActions={leftActions}>
        <button type="button">Trail note 01</button>
      </SwipeableRow>,
    );
    expect(openHtml).toContain('aria-hidden="false"');
    expect(openHtml).toContain('tabindex="0"');
    expect(openHtml).toContain('data-swipe-open="left"');
    expect(openHtml).toContain('aria-label="Archive Trail note 01"');
    expect(openHtml).toContain('aria-label="Move Trail note 01 to Trash"');
  });

  it('supports semantic as="li" and table-row-safe as="tr" without breaking role="row"/role="cell"', () => {
    const leftActions = [makeAction('trash', 'Trash', { tone: 'danger', kind: 'removing' })];
    const liHtml = renderToStaticMarkup(
      <SwipeableRow as="li" rowId="row_1" leftActions={leftActions}>
        <span>Item</span>
      </SwipeableRow>,
    );
    expect(liHtml.startsWith('<li ')).toBe(true);

    const trHtml = renderToStaticMarkup(
      <table>
        <tbody>
          <SwipeableRow as="tr" rowId="drv_1" role="row" leftActions={leftActions}>
            <td>Budget.pdf</td>
            <td>24 KB</td>
          </SwipeableRow>
        </tbody>
      </table>,
    );
    expect(trHtml).toContain('<tr ');
    expect(trHtml).toContain('role="row"');
    expect(trHtml).toContain('<td>Budget.pdf</td>');
    expect(trHtml).toContain('<td>24 KB</td>');
    expect(trHtml).toContain('swipeable-row-tray-cell');
  });
});
