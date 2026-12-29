import { describe, expect, it, vi } from 'vitest';
import type { ToastOptions } from '../components/ui/toast';
import {
  createIdempotencyKeyTracker,
  declineTrashToastID,
  presentMailDeclineRestoreOutcome,
  restoreToastID,
  showMailDeclineTrashToast,
} from './invitation-rsvp';

describe('Mail Invite Card idempotency key tracker', () => {
  it('reuses the same key across retries for the same payload and resets after success', () => {
    let seq = 0;
    const tracker = createIdempotencyKeyTracker(() => `key-${++seq}`);

    const payload = {
      messageID: 'msg_1',
      body: { status: 'declined', notify: true, comment: 'Busy' },
    };
    const first = tracker.getKey(payload);
    expect(first).toBe('key-1');
    // Retry with identical payload reuses the exact same key.
    expect(tracker.getKey(payload)).toBe('key-1');

    // Different payload gets a fresh key.
    const silentPayload = { messageID: 'msg_1', body: { status: 'declined', notify: false } };
    expect(tracker.getKey(silentPayload)).toBe('key-2');

    // After success, resetting ensures a subsequent identical decline never replays the old key.
    tracker.reset();
    expect(tracker.getKey(silentPayload)).toBe('key-3');
  });
});

describe('Mail Invite Card decline-to-Trash toast and declined-restore flow', () => {
  it('shows single-event or series Trash toast with Undo wired to restore', () => {
    const shown: ToastOptions[] = [];
    const onUndo = vi.fn();

    showMailDeclineTrashToast({
      title: 'Trail planning',
      isRecurringSeries: false,
      trashID: 'evt_1',
      showToast: (opts) => {
        shown.push(opts);
        return 't1';
      },
      onUndo,
    });

    expect(shown).toHaveLength(1);
    expect(shown[0]!.id).toBe(declineTrashToastID('evt_1'));
    expect(shown[0]!.message).toBe('Moved "Trail planning" to Trash');
    expect(shown[0]!.action?.label).toBe('Undo');
    shown[0]!.action!.run();
    expect(onUndo).toHaveBeenCalledWith('evt_1');

    showMailDeclineTrashToast({
      title: 'Weekly standup',
      isRecurringSeries: true,
      trashID: 'evt_2',
      showToast: (opts) => {
        shown.push(opts);
        return 't2';
      },
      onUndo,
    });
    expect(shown[1]!.message).toBe('Moved "Weekly standup" series to Trash');
    expect(shown[1]!.action?.label).toBe('Undo');

    // Re-declining an already-trashed invite avoids misleading "Moved ... to Trash" copy.
    showMailDeclineTrashToast({
      title: 'Trail planning',
      isRecurringSeries: false,
      trashID: 'evt_1',
      wasAlreadyTrashed: true,
      notify: true,
      showToast: (opts) => {
        shown.push(opts);
        return 't3';
      },
      onUndo,
    });
    expect(shown[2]!.message).toBe('Decline sent');
    expect(shown[2]!.action).toBeUndefined();

    showMailDeclineTrashToast({
      title: 'Trail planning',
      isRecurringSeries: false,
      trashID: 'evt_1',
      wasAlreadyTrashed: true,
      notify: false,
      showToast: (opts) => {
        shown.push(opts);
        return 't4';
      },
      onUndo,
    });
    expect(shown[3]!.message).toBe('Declined');
    expect(shown[3]!.action).toBeUndefined();
  });

  it('shows persistent "Restored. You\'d declined this." toast with Accept, Maybe, and Keep private for non-past declined restore', async () => {
    const shown: ToastOptions[] = [];
    const respondToRestored = vi.fn(async () => {});
    let keySeq = 0;

    presentMailDeclineRestoreOutcome({
      restored: {
        id: 'evt_1',
        etag: 'W/"1"',
        summary: 'Trail planning',
        start: '2099-06-10T15:00:00Z',
        end: '2099-06-10T16:00:00Z',
        recurring: false,
        was_declined: true,
        is_past: false,
        organizer_cancelled: false,
      },
      timezone: 'UTC',
      showToast: (opts) => {
        shown.push(opts);
        return opts.id ?? 't1';
      },
      respondToRestored,
      newKey: () => `k-${++keySeq}`,
    });

    expect(shown).toHaveLength(1);
    const toast = shown[0]!;
    expect(toast.id).toBe(restoreToastID('evt_1'));
    expect(toast.message).toBe("Restored. You'd declined this.");
    expect(toast.duration).toBe(0);
    expect(toast.actions?.map((a) => a.label)).toEqual(['Accept', 'Maybe', 'Keep private']);
    expect(toast.actions?.[2]?.variant).toBe('subtle');

    // Accept routes to respondToRestored with stable key.
    await toast.actions![0]!.run();
    expect(respondToRestored).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'evt_1' }),
      'accepted',
      undefined,
      undefined,
      'k-1',
    );

    // Maybe routes to respondToRestored with its own key.
    await toast.actions![1]!.run();
    expect(respondToRestored).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'evt_1' }),
      'tentative',
      undefined,
      undefined,
      'k-2',
    );

    // Keep private sends nothing.
    respondToRestored.mockClear();
    toast.actions![2]!.run();
    expect(respondToRestored).not.toHaveBeenCalled();
  });

  it('skips the RSVP toast when the restored declined event is in the past', () => {
    const shown: ToastOptions[] = [];
    presentMailDeclineRestoreOutcome({
      restored: {
        id: 'evt_past',
        etag: 'W/"1"',
        summary: 'Old sync',
        start: '2020-01-10T15:00:00Z',
        end: '2020-01-10T16:00:00Z',
        recurring: false,
        was_declined: true,
        is_past: true,
        organizer_cancelled: false,
      },
      timezone: 'UTC',
      showToast: (opts) => {
        shown.push(opts);
        return 't1';
      },
      respondToRestored: vi.fn(async () => {}),
    });

    expect(shown).toEqual([]);
  });

  it('shows organizer-cancelled notice and skips the RSVP toast when organizer cancelled while trashed', () => {
    const shown: ToastOptions[] = [];
    presentMailDeclineRestoreOutcome({
      restored: {
        id: 'evt_cancel',
        etag: 'W/"1"',
        summary: 'Cancelled sync',
        start: '2099-06-10T15:00:00Z',
        end: '2099-06-10T16:00:00Z',
        recurring: false,
        was_declined: true,
        is_past: false,
        organizer_cancelled: true,
      },
      timezone: 'UTC',
      showToast: (opts) => {
        shown.push(opts);
        return 't1';
      },
      respondToRestored: vi.fn(async () => {}),
    });

    expect(shown).toHaveLength(1);
    expect(shown[0]!.message).toBe('This event was canceled by the organizer');
    expect(shown[0]!.actions).toBeUndefined();
  });
});
