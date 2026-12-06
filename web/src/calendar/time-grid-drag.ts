import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { wallMinutes, type ScheduledEvent } from './dates';
import { wallTime } from './quick-time';
import type { GridCreateTime, GridTimeChange } from './event-timing';

const dayMinutes = 1440;
const slotMinutes = 15;
const clamp = (minutes: number, min: number, max: number) => Math.max(min, Math.min(max, minutes));
const snap = (minutes: number) => Math.round(minutes / slotMinutes) * slotMinutes;
const floorSlot = (minutes: number) => clamp(Math.floor(minutes / slotMinutes) * slotMinutes, 0, dayMinutes - slotMinutes);
// On a touch screen a tap on an empty slot does nothing, so scrolling and
// stray taps never create; holding a finger still on it does.
const longPressDelay = 500;
const longPressSlop = 8;


type Position = { day: string; minute: number };
type ItemDrag = { kind: GridTimeChange['kind']; item: ScheduledEvent };
type Drag = {
  pointer: number;
  x: number;
  y: number;
  origin: Position;
  action: ItemDrag | { kind: 'create' };
  moved: boolean;
};
type Preview = { day: string; start: number; end: number; color?: string };

function gridPosition(target: Element, clientY: number): Position | undefined {
  const column = target.closest<HTMLElement>('[data-calendar-day]');
  const day = column?.dataset.calendarDay;
  if (!column || !day) return;
  const { top, height } = column.getBoundingClientRect();
  return { day, minute: clamp((clientY - top) / height * dayMinutes, 0, dayMinutes) };
}

/** Resolves a pointer position on a time-grid column to its snapped 15-minute slot. */
export function timeSlotAtPointer(
  target: Element,
  clientY: number,
): { day: string; minute: number; start: string } | undefined {
  const position = gridPosition(target, clientY);
  if (!position) return;
  const minute = floorSlot(position.minute);
  return { day: position.day, minute, start: wallTime(position.day, minute) };
}

function proposedTime({ action, origin }: Drag, position: Position): Preview {
  if (action.kind === 'create') {
    // An empty-slot selection belongs to its starting day.
    const from = floorSlot(origin.minute);
    const to = floorSlot(position.minute);
    return { day: origin.day, start: Math.min(from, to), end: Math.max(from, to) + slotMinutes };
  }
  const { item } = action;
  const start = wallMinutes(item.start);
  const end = item.end.slice(0, 10) === item.firstDay ? wallMinutes(item.end) : dayMinutes;
  const offset = position.minute - origin.minute;
  const color = item.calendar.color;
  if (action.kind === 'resize') {
    const minimum = Math.min(dayMinutes, (Math.floor(start / slotMinutes) + 1) * slotMinutes);
    return { day: origin.day, start, end: clamp(snap(end + offset), minimum, dayMinutes), color };
  }
  const next = clamp(snap(start + offset), 0, dayMinutes - slotMinutes);
  return { day: position.day, start: next, end: Math.min(dayMinutes, next + Math.max(slotMinutes, end - start)), color };
}

export function useTimeGridDrag({ enabled, canCreate, onCreate, onChange }: {
  enabled: boolean;
  canCreate: boolean;
  onCreate: (timing: GridCreateTime) => void;
  onChange: (item: ScheduledEvent, change: GridTimeChange) => void;
}) {
  const active = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const suppressTouchContext = useRef(false);
  const press = useRef<{ pointer: number; x: number; y: number; timer: number } | null>(null);
  const [preview, setPreview] = useState<Preview>();

  function endPress() {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  }

  useEffect(() => endPress, []);

  function finish(suppress: boolean) {
    active.current = null;
    suppressClick.current = suppress;
    setPreview(undefined);
  }

  useEffect(() => {
    function cancel(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !active.current) return;
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    }
    // When the element holding the pointer leaves the page mid-drag (a view
    // change or a live update), Chromium sends lostpointercapture to the
    // document instead of the grid, so watch for it there.
    function lost(event: globalThis.PointerEvent) {
      if (active.current?.pointer === event.pointerId) finish(true);
    }
    document.addEventListener('keydown', cancel, true);
    document.addEventListener('lostpointercapture', lost, true);
    return () => {
      document.removeEventListener('keydown', cancel, true);
      document.removeEventListener('lostpointercapture', lost, true);
    };
  }, []);

  function start(event: PointerEvent<HTMLElement>, action: Drag['action']) {
    if (!enabled || active.current || !event.isPrimary || event.button !== 0 || event.ctrlKey) return;
    if (event.pointerType === 'touch') {
      if (action.kind !== 'create' || !canCreate || event.target !== event.currentTarget) return;
      const slot = gridPosition(event.currentTarget, event.clientY);
      if (!slot) return;
      endPress();
      const timer = window.setTimeout(() => {
        press.current = null;
        suppressClick.current = true;
        suppressTouchContext.current = true;
        onCreate({ start: wallTime(slot.day, floorSlot(slot.minute)) });
      }, longPressDelay);
      press.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, timer };
      return;
    }
    const origin = gridPosition(event.currentTarget, event.clientY);
    if (!origin) return;
    active.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, origin, action, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function update(event: PointerEvent<HTMLElement>) {
    const drag = active.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    drag.moved ||= Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 4;
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const position = enabled && target && event.currentTarget.contains(target) ? gridPosition(target, event.clientY) : undefined;
    return { drag, position };
  }

  return {
    preview, start,
    handlers: {
      onPointerDownCapture(event: PointerEvent<HTMLElement>) {
        if (event.isPrimary && event.button === 0 && !active.current) {
          suppressClick.current = false;
          suppressTouchContext.current = false;
        }
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const held = press.current;
        if (held?.pointer === event.pointerId && Math.hypot(event.clientX - held.x, event.clientY - held.y) > longPressSlop) endPress();
        const current = update(event);
        if (!current?.drag.moved) return;
        setPreview(current.position ? proposedTime(current.drag, current.position) : undefined);
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        if (press.current?.pointer === event.pointerId) endPress();
        const current = update(event);
        if (!current) return;
        const { drag, position } = current;
        const { action } = drag;
        finish(drag.moved || !position || action.kind === 'create');
        if (!position) return;
        if (!drag.moved) {
          if (action.kind === 'create' && canCreate) onCreate({ start: wallTime(drag.origin.day, floorSlot(drag.origin.minute)) });
          return;
        }
        const { day, start, end } = proposedTime(drag, position);
        if (action.kind === 'create') {
          if (canCreate) onCreate({ start: wallTime(day, start), end: wallTime(day, end) });
        } else if (action.kind === 'move') {
          const target = wallTime(day, start);
          if (target !== action.item.start) onChange(action.item, { kind: 'move', start: target, newDay: day !== action.item.firstDay });
        } else {
          const target = wallTime(day, end);
          if (target !== action.item.end) onChange(action.item, { kind: 'resize', end: target });
        }
      },
      onPointerCancel(event: PointerEvent<HTMLElement>) {
        if (press.current?.pointer === event.pointerId) endPress();
        if (active.current?.pointer === event.pointerId) finish(true);
      },
      onLostPointerCapture(event: PointerEvent<HTMLElement>) {
        if (active.current?.pointer === event.pointerId) finish(true);
      },
      // A held finger would otherwise open the browser's own menu. Mouse right-click
      // and Shift+right-click pass through so the Calendar ContextMenu (or browser) owns them.
      onContextMenu(event: MouseEvent<HTMLElement>) {
        if (active.current) finish(true);
        if (event.shiftKey) {
          suppressTouchContext.current = false;
          return;
        }
        if (press.current || suppressTouchContext.current) {
          suppressTouchContext.current = false;
          event.preventDefault();
        }
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (event.detail === 0 || !suppressClick.current) return;
        suppressClick.current = false;
        event.stopPropagation();
        event.preventDefault();
      },
    },
  };
}
