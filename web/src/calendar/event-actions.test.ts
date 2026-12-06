import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import type { CalendarResource } from './dates';
import {
  calendarEventContextActions,
  calendarSlotContextActions,
  canDeleteEventImmediately,
  canStartEventAction,
  duplicateActionLabel,
  getCalendarEventActionRules,
  getDefaultCalendarID,
  getWritableCalendars,
  isCalendarEventReadOnly,
  type CalendarEventMenuTarget,
} from './event-actions';

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal-1',
    slug: 'personal',
    name: 'Personal',
    color: '#2563eb',
    hidden: false,
    order: 0,
    read_only: false,
    dav_exposed: true,
    etag: 'etag-1',
    ...overrides,
  };
}

const writableCal = makeCalendar({ id: 'cal-w', name: 'Work', hidden: false, read_only: false });
const hiddenWritableCal = makeCalendar({ id: 'cal-h', name: 'Hidden', hidden: true, read_only: false });
const readOnlyCal = makeCalendar({ id: 'cal-ro', name: 'Holidays', hidden: false, read_only: true });

describe('calendar event action rules', () => {
  it('filters writable calendars and picks the first visible writable default', () => {
    expect(getWritableCalendars([readOnlyCal, hiddenWritableCal, writableCal]).map((c) => c.id)).toEqual([
      'cal-h',
      'cal-w',
    ]);
    expect(getDefaultCalendarID([readOnlyCal, hiddenWritableCal, writableCal])).toBe('cal-w');
    expect(getDefaultCalendarID([readOnlyCal, hiddenWritableCal])).toBe('cal-h');
    expect(getDefaultCalendarID([readOnlyCal])).toBe('');
  });

  it('detects read-only events and computes duplicate labels consistently', () => {
    expect(isCalendarEventReadOnly('cal-w', [writableCal, readOnlyCal])).toBe(false);
    expect(isCalendarEventReadOnly('cal-ro', [writableCal, readOnlyCal])).toBe(true);
    expect(isCalendarEventReadOnly('missing', [writableCal])).toBe(true);

    expect(duplicateActionLabel({ readOnly: false, recurring: false }, 'dialog')).toBe('Duplicate event');
    expect(duplicateActionLabel({ readOnly: false, recurring: false }, 'short')).toBe('Duplicate');
    expect(duplicateActionLabel({ readOnly: false, recurring: true }, 'dialog')).toBe('Duplicate series');
    expect(duplicateActionLabel({ readOnly: false, recurring: true }, 'short')).toBe('Duplicate series');
    expect(duplicateActionLabel({ readOnly: true, recurring: false }, 'short')).toBe('Copy to Calendar');
    expect(duplicateActionLabel({ readOnly: true, recurring: true }, 'short')).toBe('Copy series to Calendar');
  });

  it('computes capabilities and meeting link metadata for writable, recurring, and read-only events', () => {
    const writable = getCalendarEventActionRules({
      event: { calendar_id: 'cal-w', recurring: false },
      calendars: [writableCal, hiddenWritableCal, readOnlyCal],
      linkSources: { conference_url: 'https://meet.google.com/abc-defg-hij' },
    });
    expect(writable.readOnly).toBe(false);
    expect(writable.canEdit).toBe(true);
    expect(writable.canDuplicate).toBe(true);
    expect(writable.canDelete).toBe(true);
    expect(writable.canMove).toBe(true);
    expect(writable.moveTargets.map((c) => c.id)).toEqual(['cal-h']);
    expect(writable.meetingLink?.href).toBe('https://meet.google.com/abc-defg-hij');
    expect(writable.joinHost).toBe('meet.google.com');

    const readOnlyWithWritable = getCalendarEventActionRules({
      event: { calendar_id: 'cal-ro', recurring: true },
      calendars: [writableCal, readOnlyCal],
    });
    expect(readOnlyWithWritable.readOnly).toBe(true);
    expect(readOnlyWithWritable.canEdit).toBe(false);
    expect(readOnlyWithWritable.canDelete).toBe(false);
    expect(readOnlyWithWritable.canDuplicate).toBe(true);
    expect(readOnlyWithWritable.duplicateShortLabel).toBe('Copy series to Calendar');
    expect(canStartEventAction('edit', readOnlyWithWritable)).toBe(false);
    expect(canStartEventAction('delete', readOnlyWithWritable)).toBe(false);
    expect(canStartEventAction('duplicate', readOnlyWithWritable)).toBe(true);

    const readOnlyOnly = getCalendarEventActionRules({
      event: { calendar_id: 'cal-ro', recurring: false },
      calendars: [readOnlyCal],
    });
    expect(readOnlyOnly.hasWritableCalendar).toBe(false);
    expect(readOnlyOnly.canDuplicate).toBe(false);
    expect(canStartEventAction('duplicate', readOnlyOnly)).toBe(false);
  });

  it('determines immediate-delete eligibility', () => {
    expect(canDeleteEventImmediately({ recurring: false, attendees: [] })).toBe(true);
    expect(canDeleteEventImmediately({ recurring: false, attendees: null })).toBe(true);
    expect(canDeleteEventImmediately({ recurring: true, attendees: [] })).toBe(false);
    expect(canDeleteEventImmediately({ recurring: false, attendees: ['a@example.com'] })).toBe(false);
  });

  it('resolves event context menu entries for writable, recurring, and read-only events', () => {
    const callbacks = {
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onDuplicate: vi.fn(),
      onDelete: vi.fn(),
    };
    const makeTarget = (
      event: { calendar_id: string; recurring: boolean },
      calendars: readonly CalendarResource[],
      busy = false,
    ): CalendarEventMenuTarget => ({
      rules: getCalendarEventActionRules({ event, calendars, pending: busy }),
      busy,
      ...callbacks,
    });

    const writableEntries = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-w', recurring: false }, [writableCal]),
      count: 1,
    });
    expect(writableEntries.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Open',
      'Edit',
      'Duplicate',
      '---',
      'Delete',
    ]);

    const recurringEntries = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-w', recurring: true }, [writableCal]),
      count: 1,
    });
    expect(recurringEntries.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Open',
      'Edit',
      'Duplicate series',
      '---',
      'Delete',
    ]);

    const readOnlyEntries = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-ro', recurring: false }, [writableCal, readOnlyCal]),
      count: 1,
    });
    expect(readOnlyEntries.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Open',
      'Copy to Calendar',
    ]);

    const readOnlyNoWritable = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-ro', recurring: false }, [readOnlyCal]),
      count: 1,
    });
    expect(readOnlyNoWritable.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual(['Open']);
  });

  it('resolves empty time slot context menu entries respecting writable-calendar guards', () => {
    const allowed = resolveContextMenuEntries(calendarSlotContextActions, {
      target: { canCreate: true, busy: false, onCreate: vi.fn() },
      count: 1,
    });
    expect(allowed.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual(['New event']);

    const blocked = resolveContextMenuEntries(calendarSlotContextActions, {
      target: { canCreate: false, busy: false, onCreate: vi.fn() },
      count: 1,
    });
    expect(blocked).toEqual([]);
  });
});
