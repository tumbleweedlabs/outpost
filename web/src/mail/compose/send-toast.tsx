import { CalendarClock, CheckCircle2, CircleAlert, Loader2, TriangleAlert, X } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { APIError } from '../../api/result';
import { useDateTimePreferences } from '../../lib/date-time';
import { sendNow, undoAndReopen } from '../outbox/outbox';
import { scheduledKey } from '../scheduled/scheduled';
import { formatScheduledTime } from '../time-presets';
import { getOutboxEntry } from './drafts';
import {
  openCompose,
  placementFor,
  requestUndo,
  useCompose,
  type ReplyOrigin,
  type SendNotice,
} from './store';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

function undoErrorText(error: unknown) {
  if (error instanceof APIError && error.status === 409) {
    return 'Too late to undo: the message is already on its way.';
  }
  return errorText(error);
}

// useHold counts down the Undo delay the server set on the message. The
// server says how long it holds the message (deliver_at minus created_at);
// the count starts when this tab began the send (or, failing that, first saw
// the entry), so it ends no later than the server's hold and a clock that is
// off on either side doesn't matter.
function useHold(holdMs: number | null, since?: number) {
  const [start] = useState(() => since ?? Date.now());
  const [now, setNow] = useState(start);
  const remaining = holdMs === null ? 0 : Math.max(0, holdMs - (now - start));
  useEffect(() => {
    if (remaining <= 0) return undefined;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(remaining, 250));
    return () => window.clearTimeout(timer);
  }, [now, remaining]);
  return remaining;
}

function OutboxToastBody({
  userID,
  outboxID,
  since,
  origin,
  focused,
  announce,
}: {
  userID: string;
  outboxID: string;
  since?: number;
  origin?: ReplyOrigin;
  focused: boolean;
  announce: (text: string) => void;
}) {
  const setSending = useCompose((s) => s.setSending);
  const queryClient = useQueryClient();
  const queryKey = ['mail', userID, 'outbox', outboxID];
  const { data, error } = useQuery({
    queryKey,
    queryFn: () => getOutboxEntry(outboxID),
    refetchInterval: (query) => {
      const state = query.state.data?.status;
      return state === 'sent' || state === 'failed' ? false : 1000;
    },
  });
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const holdMs =
    data && data.status === 'queued' && data.attempts === 0
      ? Date.parse(data.deliver_at) - Date.parse(data.created_at)
      : null;
  const remaining = useHold(holdMs, since);
  const holding = holdMs !== null && remaining > 0;
  const state = error ? 'failed' : data?.status;
  const calendarEventState = data?.calendar_event_state ?? 'none';
  const skippedCalendarEvent = state === 'sent' && calendarEventState === 'skipped';
  const createdCalendarEvent = state === 'sent' && calendarEventState === 'created';

  useEffect(() => {
    if (!createdCalendarEvent) return;
    void queryClient.invalidateQueries({ queryKey: ['calendar', userID] });
  }, [createdCalendarEvent, queryClient, userID]);

  useEffect(() => {
    if (state !== 'sent' || focused || skippedCalendarEvent) return undefined;
    const timer = window.setTimeout(() => setSending(null), 6000);
    return () => window.clearTimeout(timer);
  }, [focused, setSending, skippedCalendarEvent, state]);

  const act = async (action: () => Promise<unknown>, onError = errorText) => {
    setBusy(true);
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(onError(err));
    } finally {
      setBusy(false);
    }
  };
  const undo = () =>
    act(async () => {
      await undoAndReopen(outboxID, origin);
      setSending(null);
    }, undoErrorText);
  const now = () =>
    act(async () => {
      await sendNow(outboxID);
      await queryClient.invalidateQueries({ queryKey });
    });

  let icon: ReactNode = <Loader2 size={15} className="compose-notice-spin" aria-hidden="true" />;
  let text = 'Sending…';
  if (skippedCalendarEvent) {
    icon = <TriangleAlert size={15} className="compose-notice-warn" aria-hidden="true" />;
    text =
      'Message sent, but no calendar event was saved because no local writable calendar was available.';
  } else if (createdCalendarEvent) {
    icon = <CheckCircle2 size={15} aria-hidden="true" />;
    text = 'Message sent and added to your Calendar';
  } else if (state === 'sent') {
    icon = <CheckCircle2 size={15} aria-hidden="true" />;
    text = 'Message sent';
  } else if (state === 'failed') {
    icon = <CircleAlert size={15} aria-hidden="true" />;
    text = `Couldn't send this message. It's waiting in the Outbox. ${data?.last_error ?? errorText(error)}`;
  } else if (holding) {
    text = `Sending in ${Math.ceil(remaining / 1000)}s`;
  } else if (data?.last_error) {
    text = 'Sending… The mail server is not answering yet, so Outpost will keep trying.';
  }
  if (actionError) text = actionError;
  // Screen readers hear each step once, not every tick of the countdown.
  const spoken = holding ? 'Sending. Undo is available for a few seconds.' : text;
  useEffect(() => announce(spoken), [announce, spoken]);

  return (
    <>
      {icon}
      <span
        className="compose-notice-text"
        data-state={state ?? 'queued'}
        data-calendar-event-state={calendarEventState !== 'none' ? calendarEventState : undefined}
      >
        {text}
      </span>
      {holding && (
        <>
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={undo}
            data-testid="send-undo"
          >
            Undo
          </button>
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={now}
            data-testid="send-now"
          >
            Send now
          </button>
        </>
      )}
    </>
  );
}

function ScheduledToastBody({
  userID,
  outboxID,
  deliverAt,
  origin,
  focused,
  announce,
}: {
  userID: string;
  outboxID: string;
  deliverAt: string;
  origin?: ReplyOrigin;
  focused: boolean;
  announce: (text: string) => void;
}) {
  const setSending = useCompose((s) => s.setSending);
  const queryClient = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (focused) return undefined;
    const timer = window.setTimeout(() => setSending(null), 8000);
    return () => window.clearTimeout(timer);
  }, [focused, setSending]);

  const text =
    actionError ??
    `Message scheduled for ${formatScheduledTime(new Date(deliverAt), dateTimePrefs.timezone, dateTimePrefs)}`;
  useEffect(() => announce(text), [announce, text]);

  const undo = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await undoAndReopen(outboxID, origin);
      await queryClient.invalidateQueries({ queryKey: scheduledKey(userID) });
      setSending(null);
    } catch (err) {
      setActionError(undoErrorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <CalendarClock size={15} aria-hidden="true" />
      <span className="compose-notice-text" data-state="scheduled">
        {text}
      </span>
      <button
        type="button"
        className="text-button"
        disabled={busy}
        onClick={() => void undo()}
        data-testid="send-undo"
      >
        Undo
      </button>
    </>
  );
}

// SendToast follows the last message sent. While the server holds it for the
// Undo delay it counts down with Undo and Send now; then it says whether the
// message went. The Outbox offers the same actions, so nothing here is the
// only way to reach them.
export function SendToast({ userID, notice }: { userID: string; notice: SendNotice }) {
  const setSending = useCompose((s) => s.setSending);
  const ref = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const [spoken, announce] = useState('');

  useLayoutEffect(() => {
    const toast = ref.current;
    if (!toast) return;
    if (typeof toast.showPopover === 'function' && !toast.matches(':popover-open')) {
      toast.showPopover();
    }
    const root = document.documentElement;
    const syncOffset = () => {
      const rect = toast.getBoundingClientRect();
      if (rect.height > 0) {
        root.style.setProperty('--compose-notice-offset', `${Math.ceil(rect.height + 8)}px`);
      } else {
        root.style.removeProperty('--compose-notice-offset');
      }
    };
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncOffset) : null;
    resizeObserver?.observe(toast);
    syncOffset();
    return () => {
      resizeObserver?.disconnect();
      root.style.removeProperty('--compose-notice-offset');
    };
  }, []);

  let body: ReactNode;
  let state = 'queued';
  if (notice.kind === 'outbox') {
    body = (
      <OutboxToastBody
        userID={userID}
        outboxID={notice.outboxID}
        since={notice.since}
        origin={notice.origin}
        focused={focused}
        announce={announce}
      />
    );
  } else if (notice.kind === 'scheduled') {
    state = 'scheduled';
    body = (
      <ScheduledToastBody
        userID={userID}
        outboxID={notice.outboxID}
        deliverAt={notice.deliverAt}
        origin={notice.origin}
        focused={focused}
        announce={announce}
      />
    );
  } else if (notice.kind === 'submitting') {
    // Undo pressed before the server answered waits for the Outbox entry,
    // then pulls it straight back.
    body = (
      <>
        <Loader2 size={15} className="compose-notice-spin" aria-hidden="true" />
        <span className="compose-notice-text">
          {notice.undo ? 'Undoing…' : notice.scheduled ? 'Scheduling…' : 'Sending…'}
        </span>
        {!notice.undo && (
          <button
            type="button"
            className="text-button"
            data-testid="send-undo"
            onClick={() => requestUndo(notice.sendID)}
          >
            Undo
          </button>
        )}
      </>
    );
  } else {
    state = 'failed';
    const { seed, origin } = notice;
    body = (
      <>
        <CircleAlert size={15} aria-hidden="true" />
        <span className="compose-notice-text">{`Couldn't send this message. ${notice.text}`}</span>
        <button
          type="button"
          className="text-button"
          onClick={() => {
            const placement = placementFor(origin);
            void openCompose(seed, placement).then((opened) => {
              if (opened && useCompose.getState().sending === notice) setSending(null);
            });
          }}
        >
          Open message
        </button>
      </>
    );
  }

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handleFocusIn = () => setFocused(true);
    const handleFocusOut = (event: FocusEvent) => {
      if (!el.contains(event.relatedTarget as Node | null)) setFocused(false);
    };
    el.addEventListener('focusin', handleFocusIn);
    el.addEventListener('focusout', handleFocusOut);
    return () => {
      el.removeEventListener('focusin', handleFocusIn);
      el.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  return (
    <div
      ref={ref}
      popover="manual"
      role="region"
      aria-label="Sending"
      className="compose-notice"
      data-state={state}
      data-testid="compose-notice"
    >
      {body}
      <span className="sr-only" role="status">
        {notice.kind === 'outbox' || notice.kind === 'scheduled'
          ? spoken
          : notice.kind === 'error'
            ? `Couldn't send this message. ${notice.text}`
            : notice.scheduled
              ? 'Scheduling'
              : 'Sending'}
      </span>
      <button
        type="button"
        className="icon-button"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={() => setSending(null)}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
