import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { addDays, wallMinutes, type ScheduledEvent } from './dates';
import type { GridCreateTime, GridTimeChange } from './event-timing';

const dayMinutes = 1440;
const slotMinutes = 15;
const clamp = (minutes: number, min: number, max: number) => Math.max(min, Math.min(max, minutes));
const snap = (minutes: number) => Math.round(minutes / slotMinutes) * slotMinutes;
const floorSlot = (minutes: number) => clamp(Math.floor(minutes / slotMinutes) * slotMinutes, 0, dayMinutes - slotMinutes);

function wallTime(day: string, minutes: number) {
  if (minutes === dayMinutes) return addDays(day, 1) + 'T00:00:00';
  const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
  const mm = String(minutes % 60).padStart(2, '0');
  return `${day}T${hh}:${mm}:00`;
}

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
  const touchSlot = useRef<HTMLElement | null>(null);
  const [preview, setPreview] = useState<Preview>();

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
    if (!enabled || active.current || !event.isPrimary || event.button !== 0) return;
    if (event.pointerType === 'touch') {
      if (action.kind === 'create') touchSlot.current = event.currentTarget;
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

  function clickSlot(event: MouseEvent<HTMLElement>) {
    // Touch taps use the normal click path so scrolling the grid still works.
    if (!enabled || !canCreate || touchSlot.current !== event.currentTarget || event.target !== event.currentTarget) return;
    touchSlot.current = null;
    const slot = gridPosition(event.currentTarget, event.clientY);
    if (slot) onCreate({ start: wallTime(slot.day, floorSlot(slot.minute)) });
  }

  return {
    preview, start, clickSlot,
    handlers: {
      onPointerDownCapture(event: PointerEvent<HTMLElement>) {
        if (event.isPrimary && event.button === 0 && !active.current) {
          suppressClick.current = false;
          touchSlot.current = null;
        }
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const current = update(event);
        if (!current?.drag.moved) return;
        setPreview(current.position ? proposedTime(current.drag, current.position) : undefined);
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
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
        if (active.current?.pointer === event.pointerId) finish(true);
      },
      onLostPointerCapture(event: PointerEvent<HTMLElement>) {
        if (active.current?.pointer === event.pointerId) finish(true);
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
