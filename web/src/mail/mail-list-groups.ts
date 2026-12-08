import type { ListRow } from './mail-list-rows';
import type { MailSelection } from './unified-nav';

export type MailWeekStart = 'sunday' | 'monday';
export type MailListSort = 'default' | 'newest';
export type MailListSectionKind = 'pinned' | 'date';

export interface MailListSection<T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'> = ListRow> {
  key: string;
  label: string;
  kind: MailListSectionKind;
  rows: T[];
}

export interface GroupMailListOptions {
  pinnedFirst: boolean;
  zone: string;
  weekStart: MailWeekStart;
  now?: Date;
}

interface CalendarDay {
  year: number;
  month: number;
  day: number;
  /** 0 for Sunday through 6 for Saturday. */
  weekday: number;
  /** Integer day index since the Unix epoch, immune to DST shifts. */
  dayNum: number;
}

const DAY_MS = 86_400_000;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const monthYearFormatter = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});

function dayFormatterForZone(zone: string): Intl.DateTimeFormat {
  const cached = dayFormatters.get(zone);
  if (cached) return cached;
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
    });
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      weekday: 'short',
    });
  }
  dayFormatters.set(zone, fmt);
  return fmt;
}

function calendarDayInZone(date: Date, fmt: Intl.DateTimeFormat): CalendarDay {
  let year = 0;
  let month = 0;
  let day = 0;
  let weekday = 0;
  for (const part of fmt.formatToParts(date)) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'weekday') {
      const idx = WEEKDAYS.indexOf(part.value as (typeof WEEKDAYS)[number]);
      weekday = idx >= 0 ? idx : 0;
    }
  }
  const dayNum = Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
  return { year, month, day, weekday, dayNum };
}

function weekStartOffset(weekday: number, weekStart: MailWeekStart): number {
  return weekStart === 'monday' ? (weekday + 6) % 7 : weekday;
}

/**
 * True for chronological mail views (Inbox, All Inboxes, Sent, Archive, All Mail,
 * Starred, Trash, Spam, custom folders); false in Search, Outbox, Scheduled, and Drafts.
 */
export function shouldGroupMailList(options: {
  searchActive: boolean;
  outboxOpen: boolean;
  selection: MailSelection;
  selectedFolderRole?: string;
}): boolean {
  const { searchActive, outboxOpen, selection, selectedFolderRole } = options;
  if (searchActive || outboxOpen) return false;
  if (selection.kind === 'scheduled') return false;
  if (selection.kind === 'unified' && selection.id === 'drafts') return false;
  if (selection.kind === 'folder' && selectedFolderRole === 'drafts') return false;
  return true;
}

/**
 * Mirrors backend `messageFilter.pinnedFirst()`: pinned messages float into a
 * top Pinned section in Inbox and All Inboxes under default sort, and stay
 * inline in their chronological date sections under `sort=newest` or in other views.
 */
export function isPinnedFirstList(options: {
  selection: MailSelection;
  selectedFolderRole?: string;
  sort?: MailListSort;
}): boolean {
  const { selection, selectedFolderRole, sort = 'default' } = options;
  if (sort === 'newest') return false;
  if (selection.kind === 'folder') return selectedFolderRole === 'inbox';
  if (selection.kind === 'unified') return selection.id === 'all_inboxes';
  return false;
}

interface BucketContext {
  fmt: Intl.DateTimeFormat;
  today: CalendarDay;
  thisWeekStart: number;
  lastWeekStart: number;
  lastMonthYear: number;
  lastMonth: number;
}

function createBucketContext(zone: string, weekStart: MailWeekStart, now: Date): BucketContext {
  const fmt = dayFormatterForZone(zone);
  const today = calendarDayInZone(now, fmt);
  const thisWeekStart = today.dayNum - weekStartOffset(today.weekday, weekStart);
  const lastWeekStart = thisWeekStart - 7;
  const lastMonthYear = today.month === 1 ? today.year - 1 : today.year;
  const lastMonth = today.month === 1 ? 12 : today.month - 1;
  return { fmt, today, thisWeekStart, lastWeekStart, lastMonthYear, lastMonth };
}

function bucketForDate(date: Date, ctx: BucketContext): { key: string; label: string } {
  if (Number.isNaN(date.getTime())) return { key: 'older', label: 'Older' };
  const rowDay = calendarDayInZone(date, ctx.fmt);
  const { today, thisWeekStart, lastWeekStart, lastMonthYear, lastMonth } = ctx;

  if (rowDay.dayNum >= today.dayNum) {
    return { key: 'today', label: 'Today' };
  }
  if (rowDay.dayNum === today.dayNum - 1) {
    return { key: 'yesterday', label: 'Yesterday' };
  }
  if (rowDay.dayNum >= thisWeekStart) {
    return { key: 'this_week', label: 'This week' };
  }
  if (rowDay.dayNum >= lastWeekStart) {
    return { key: 'last_week', label: 'Last week' };
  }
  if (rowDay.year === today.year && rowDay.month === today.month) {
    return { key: 'earlier_this_month', label: 'Earlier this month' };
  }
  if (rowDay.year === lastMonthYear && rowDay.month === lastMonth) {
    return { key: 'last_month', label: 'Last month' };
  }
  const monthKey = `${rowDay.year}-${String(rowDay.month).padStart(2, '0')}`;
  const label = monthYearFormatter.format(new Date(Date.UTC(rowDay.year, rowDay.month - 1, 15)));
  return { key: `month:${monthKey}`, label };
}

/** Projects an ISO timestamp into `zone` and returns its Outlook-style date bucket. */
export function dateBucketForTimestamp(
  iso: string,
  options: { zone: string; weekStart: MailWeekStart; now?: Date },
): { key: string; label: string } {
  const ctx = createBucketContext(options.zone, options.weekStart, options.now ?? new Date());
  return bucketForDate(new Date(iso), ctx);
}

/**
 * Groups mail list rows into an optional top Pinned section (when `pinnedFirst`
 * is true and at least one row is pinned) followed by chronological date sections
 * computed from each row's `sortAt` (falling back to `receivedAt`) in `zone`.
 */
export function groupMailListRows<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(rows: readonly T[], options: GroupMailListOptions): MailListSection<T>[] {
  if (rows.length === 0) return [];
  const ctx = createBucketContext(options.zone, options.weekStart, options.now ?? new Date());

  const pinnedRows: T[] = [];
  const dateSections = new Map<string, MailListSection<T>>();

  for (const row of rows) {
    if (options.pinnedFirst && row.isPinned) {
      pinnedRows.push(row);
      continue;
    }
    const timestamp = row.sortAt || row.receivedAt;
    const bucket = bucketForDate(new Date(timestamp), ctx);
    let section = dateSections.get(bucket.key);
    if (!section) {
      section = { key: bucket.key, label: bucket.label, kind: 'date', rows: [] };
      dateSections.set(bucket.key, section);
    }
    section.rows.push(row);
  }

  const result: MailListSection<T>[] = [];
  if (pinnedRows.length > 0) {
    result.push({ key: 'pinned', label: 'Pinned', kind: 'pinned', rows: pinnedRows });
  }
  for (const section of dateSections.values()) {
    result.push(section);
  }
  return result;
}

/** Returns only rows in non-collapsed sections, preserving exact visual list order. */
export function visibleRowsFromSections<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(sections: readonly MailListSection<T>[], collapsedKeys: ReadonlySet<string>): T[] {
  if (sections.length === 0) return [];
  const visible: T[] = [];
  for (const section of sections) {
    if (collapsedKeys.has(section.key)) continue;
    for (const row of section.rows) visible.push(row);
  }
  return visible;
}

/** Returns the set of row IDs currently hidden inside collapsed sections. */
export function collapsedRowIDsFromSections<
  T extends Pick<ListRow, 'id' | 'isPinned' | 'sortAt' | 'receivedAt'>,
>(sections: readonly MailListSection<T>[], collapsedKeys: ReadonlySet<string>): ReadonlySet<string> {
  if (collapsedKeys.size === 0 || sections.length === 0) return new Set();
  const hidden = new Set<string>();
  for (const section of sections) {
    if (!collapsedKeys.has(section.key)) continue;
    for (const row of section.rows) hidden.add(row.id);
  }
  return hidden;
}
