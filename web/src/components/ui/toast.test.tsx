import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  createToastController,
  resolveLatestUndoAction,
  resolveToastStackSlots,
  TOAST_ACTION_DURATION_MS,
  TOAST_INFO_DURATION_MS,
  TOAST_MAX_VISIBLE,
  ToastBody,
  type ToastData,
  type ToastManagerLike,
  type ToastOptions,
} from './toast';

interface RecordedToast {
  id: string;
  title?: unknown;
  description?: unknown;
  timeout?: number;
  priority?: 'low' | 'high';
  actionProps?: { children?: unknown; onClick?: () => void };
  data?: ToastData;
  onClose?: () => void;
  transitionStatus?: 'starting' | 'ending';
}

function createFakeManager() {
  const active = new Map<string, RecordedToast>();
  const closed: string[] = [];

  const manager: ToastManagerLike = {
    add(options) {
      const id = options.id ?? `gen-${active.size + 1}`;
      active.set(id, { ...options, id });
      return id;
    },
    close(id) {
      if (!id) {
        for (const [key, toast] of [...active.entries()]) {
          active.delete(key);
          closed.push(key);
          toast.onClose?.();
        }
        return;
      }
      const toast = active.get(id);
      if (!toast) return;
      active.delete(id);
      closed.push(id);
      toast.onClose?.();
    },
  };

  return { manager, active, closed };
}

describe('shared global toast primitive', () => {
  it('supports persistent (duration: 0) multi-action toasts with Accept, Maybe, and Keep private', async () => {
    const { manager, active, closed } = createFakeManager();
    const controller = createToastController(manager);

    const onAccept = vi.fn(async () => {});
    const onMaybe = vi.fn(async () => {});
    const onKeepPrivate = vi.fn();
    const onClose = vi.fn();

    const id = controller.showToast({
      message: "Restored. You'd declined this.",
      duration: 0,
      actions: [
        { label: 'Accept', run: onAccept },
        { label: 'Maybe', run: onMaybe },
        { label: 'Keep private', run: onKeepPrivate, variant: 'subtle' },
      ],
      onClose,
    });

    const entry = active.get(id);
    expect(entry).toBeDefined();
    expect(entry?.timeout).toBe(0);
    expect(entry?.data?.persistent).toBe(true);
    expect(entry?.data?.actions?.map((a) => a.label)).toEqual(['Accept', 'Maybe', 'Keep private']);
    expect(entry?.data?.actions?.[2]?.variant).toBe('subtle');
    expect(entry?.data?.undo).toBeUndefined();

    // Clicking Accept awaits the async handler and closes the toast on success.
    await entry!.data!.actions![0]!.onClick();
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onMaybe).not.toHaveBeenCalled();
    expect(onKeepPrivate).not.toHaveBeenCalled();
    expect(closed).toEqual([id]);
    expect(onClose).toHaveBeenCalledWith({ acted: true });
  });

  it('invokes Maybe and closes the toast on success, and keeps toast open if an async action rejects', async () => {
    const { manager, active, closed } = createFakeManager();
    const controller = createToastController(manager);

    let rejectAccept!: (err: Error) => void;
    const failingAccept = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAccept = reject;
        }),
    );
    const onMaybe = vi.fn(async () => {});
    const onClose = vi.fn();

    const id = controller.showToast({
      message: "Restored. You'd declined this.",
      duration: 0,
      actions: [
        { label: 'Accept', run: failingAccept },
        { label: 'Maybe', run: onMaybe },
        { label: 'Keep private', run: () => {} },
      ],
      onClose,
    });

    const entry = active.get(id)!;
    const firstClick = entry.data!.actions![0]!.onClick();
    // Duplicate clicks while an async action is in flight are ignored.
    await entry.data!.actions![1]!.onClick();
    expect(onMaybe).not.toHaveBeenCalled();

    rejectAccept(new Error('network down'));
    await firstClick;

    // Toast stays open after failure so the user can retry or dismiss.
    expect(active.has(id)).toBe(true);
    expect(closed).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();

    // Retrying with Maybe succeeds and closes the toast.
    await entry.data!.actions![1]!.onClick();
    expect(onMaybe).toHaveBeenCalledTimes(1);
    expect(closed).toEqual([id]);
    expect(onClose).toHaveBeenCalledWith({ acted: true });
  });

  it('closes on Keep private without triggering other actions, and silent dismiss runs zero actions', () => {
    const { manager, active, closed } = createFakeManager();
    const controller = createToastController(manager);

    const onAccept = vi.fn();
    const onMaybe = vi.fn();
    const onKeepPrivate = vi.fn();
    const onCloseKeep = vi.fn();

    const keepID = controller.showToast({
      message: "Restored. You'd declined this.",
      duration: 0,
      actions: [
        { label: 'Accept', run: onAccept },
        { label: 'Maybe', run: onMaybe },
        { label: 'Keep private', run: onKeepPrivate, variant: 'subtle' },
      ],
      onClose: onCloseKeep,
    });

    void active.get(keepID)!.data!.actions![2]!.onClick();
    expect(onKeepPrivate).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
    expect(onMaybe).not.toHaveBeenCalled();
    expect(closed).toEqual([keepID]);
    expect(onCloseKeep).toHaveBeenCalledWith({ acted: true });

    // Silent dismiss invokes zero action handlers and reports acted: false.
    const onCloseDismiss = vi.fn();
    const dismissID = controller.showToast({
      message: "Restored. You'd declined this.",
      duration: 0,
      actions: [
        { label: 'Accept', run: onAccept },
        { label: 'Maybe', run: onMaybe },
        { label: 'Keep private', run: onKeepPrivate, variant: 'subtle' },
      ],
      onClose: onCloseDismiss,
    });

    controller.closeToast(dismissID);
    expect(onAccept).not.toHaveBeenCalled();
    expect(onMaybe).not.toHaveBeenCalled();
    expect(onKeepPrivate).toHaveBeenCalledTimes(1);
    expect(onCloseDismiss).toHaveBeenCalledWith({ acted: false });
  });

  it('preserves existing single-action Undo, default durations, and latest Undo resolution', () => {
    const { manager, active } = createFakeManager();
    const controller = createToastController(manager);

    const infoID = controller.showToast({ message: 'Link copied' });
    expect(active.get(infoID)?.timeout).toBe(TOAST_INFO_DURATION_MS);

    const undoRun = vi.fn();
    const undoID = controller.showToast({
      message: 'Moved "Standup" to Trash',
      action: { label: 'Undo', run: undoRun },
    });
    expect(active.get(undoID)?.timeout).toBe(TOAST_ACTION_DURATION_MS);
    expect(active.get(undoID)?.actionProps?.children).toBe('Undo');

    // Adding a newer multi-action restore toast without undo does not hijack Mod+Z / Undo shortcut.
    const restoreOptions: ToastOptions = {
      message: "Restored. You'd declined this.",
      duration: 0,
      actions: [
        { label: 'Accept', run: () => {} },
        { label: 'Maybe', run: () => {} },
        { label: 'Keep private', run: () => {} },
      ],
    };
    const restoreID = controller.showToast(restoreOptions);
    expect(active.get(restoreID)?.timeout).toBe(0);

    const latestUndo = resolveLatestUndoAction([...active.values()]);
    expect(latestUndo).toBeDefined();
    latestUndo!();
    expect(undoRun).toHaveBeenCalledTimes(1);
    expect(active.has(undoID)).toBe(false);
    expect(active.has(restoreID)).toBe(true);
  });

  it('renders single- and multi-action toast markup through shared ToastBody with explicit Dismiss notice button', () => {
    const html = renderToStaticMarkup(
      <ToastBody
        title="Restored. You'd declined this."
        tone="neutral"
        actions={[
          { label: 'Accept', onClick: () => {} },
          { label: 'Maybe', onClick: () => {} },
          { label: 'Keep private', variant: 'subtle', onClick: () => {} },
        ]}
        onDismiss={() => {}}
      />,
    );

    expect(html).toContain('Restored. You&#x27;d declined this.');
    expect(html).toContain('class="toast-header"');
    expect(html).toContain('class="toast-actions"');
    expect(html).toContain('>Accept</button>');
    expect(html).toContain('>Maybe</button>');
    expect(html).toContain('data-variant="subtle">Keep private</button>');
    expect(html).toContain('aria-label="Dismiss notice"');

    // A 1-item actions array uses the same stacked toast-header + toast-actions structure consistently.
    const singleListHtml = renderToStaticMarkup(
      <ToastBody
        title="Restored"
        tone="neutral"
        actions={[{ label: 'Accept', onClick: () => {} }]}
        onDismiss={() => {}}
      />,
    );
    expect(singleListHtml).toContain('class="toast-header"');
    expect(singleListHtml).toContain('class="toast-actions"');
    expect(singleListHtml).toContain('>Accept</button>');
  });

  it('caps the visible stack to 2 carousel slots, tracks overflow count, and promotes queued toasts cleanly', () => {
    expect(TOAST_MAX_VISIBLE).toBe(2);

    const fourActive = [
      { id: 't4' },
      { id: 't3' },
      { id: 't2', limited: true },
      { id: 't1', limited: true },
    ];
    const fullStack = resolveToastStackSlots(fourActive);
    expect(fullStack.overflowCount).toBe(2);
    expect(fullStack.slotById.get('t4')).toBe(0);
    expect(fullStack.slotById.get('t3')).toBe(1);
    expect(fullStack.slotById.get('t2')).toBeUndefined();
    expect(fullStack.slotById.get('t1')).toBeUndefined();

    // When the foreground toast begins exiting, Slot 1 promotes to 0 and queued t2 promotes to 1.
    const afterDismissFront = resolveToastStackSlots([
      { id: 't4', transitionStatus: 'ending' },
      { id: 't3' },
      { id: 't2' },
      { id: 't1', limited: true },
    ]);
    expect(afterDismissFront.overflowCount).toBe(1);
    expect(afterDismissFront.slotById.get('t4')).toBeUndefined();
    expect(afterDismissFront.slotById.get('t3')).toBe(0);
    expect(afterDismissFront.slotById.get('t2')).toBe(1);
    expect(afterDismissFront.slotById.get('t1')).toBeUndefined();

    // Two active toasts have zero overflow.
    const twoActive = resolveToastStackSlots([{ id: 't2' }, { id: 't1' }]);
    expect(twoActive.overflowCount).toBe(0);
    expect(twoActive.slotById.get('t2')).toBe(0);
    expect(twoActive.slotById.get('t1')).toBe(1);
  });

  it('preserves LIFO Undo resolution and onClose callbacks across 4+ rapid toasts including overflowed entries', () => {
    const { manager, active } = createFakeManager();
    const controller = createToastController(manager);

    const undone: string[] = [];
    const closedResults: { id: string; acted: boolean }[] = [];

    const ids: string[] = [];
    for (const label of ['Alpha', 'Beta', 'Gamma', 'Delta']) {
      ids.push(
        controller.showToast({
          message: `Moved "${label}" to Trash`,
          action: {
            label: 'Undo',
            run: () => {
              undone.push(label);
            },
          },
          onClose: ({ acted }) => {
            closedResults.push({ id: label, acted });
          },
        }),
      );
    }

    // Adding a newer non-undo notice does not prevent Undo from targeting Delta (newest undoable).
    controller.showToast({ message: 'Link copied' });
    const latest1 = resolveLatestUndoAction([...active.values()]);
    expect(latest1).toBeDefined();
    latest1!();
    expect(undone).toEqual(['Delta']);

    // Next Undo targets Gamma; Alpha and Beta expire naturally with acted: false (never dropped).
    const latest2 = resolveLatestUndoAction([...active.values()]);
    latest2!();
    expect(undone).toEqual(['Delta', 'Gamma']);

    controller.closeToast(ids[0]); // Alpha expires
    controller.closeToast(ids[1]); // Beta expires
    expect(closedResults).toEqual([
      { id: 'Delta', acted: true },
      { id: 'Gamma', acted: true },
      { id: 'Alpha', acted: false },
      { id: 'Beta', acted: false },
    ]);
  });
});
