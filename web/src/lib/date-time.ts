import { useQuery, type QueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { preferencesQuery, profileQuery } from '../api/queries';
import type { components } from '../api/schema';

export type DateFormat = 'auto' | 'mdy' | 'dmy' | 'ymd';
export type TimeFormat = '12h' | '24h';
export type WeekStart = 'sunday' | 'monday';
export type DateInput = Date | number | string;

export type DateTimePreferences = {
  /** Configured IANA time zone name, or empty string to use the browser's detected time zone. */
  timezone: string;
  timeFormat: TimeFormat;
  dateFormat: DateFormat;
  weekStart: WeekStart;
};

export type DateTimePrefsInput = Partial<DateTimePreferences> & {
  /** Optional BCP-47 locale override (primarily for deterministic tests; undefined uses browser locale). */
  locale?: string;
};

export type ResolvedDateTimePreferences = {
  /** Effective IANA time zone (always non-empty; falls back to browser zone or UTC). */
  timezone: string;
  /** Stored IANA time zone preference, or '' when set to browser auto-detect. */
  configuredTimezone: string;
  timeFormat: TimeFormat;
  dateFormat: DateFormat;
  weekStart: WeekStart;
  locale?: string;
};

export type PreferencesLike = Partial<
  Pick<
    components['schemas']['Preferences'],
    'calendar_timezone' | 'calendar_time_format' | 'calendar_week_start' | 'date_format'
  >
>;

export const DATE_FORMAT_VALUES = [
  'auto',
  'mdy',
  'dmy',
  'ymd',
] as const satisfies readonly DateFormat[];
export const TIME_FORMAT_VALUES = ['12h', '24h'] as const satisfies readonly TimeFormat[];
export const WEEK_START_VALUES = ['sunday', 'monday'] as const satisfies readonly WeekStart[];

export const DEFAULT_DATE_TIME_PREFERENCES: Readonly<DateTimePreferences> = Object.freeze({
  timezone: '',
  timeFormat: '12h',
  dateFormat: 'auto',
  weekStart: 'sunday',
});

const CIVIL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FLOATING_WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const CLOCK_TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const MAX_FORMATTER_CACHE = 128;

const formatterCache = new Map<string, Intl.DateTimeFormat>();
const numericPartsFormatters = new Map<string, Intl.DateTimeFormat>();
const validZoneCache = new Map<string, boolean>();

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function getNumericPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let cached = numericPartsFormatters.get(timeZone);
  if (!cached) {
    if (numericPartsFormatters.size >= MAX_FORMATTER_CACHE) {
      const oldest = numericPartsFormatters.keys().next().value;
      if (oldest !== undefined) numericPartsFormatters.delete(oldest);
    }
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    numericPartsFormatters.set(timeZone, cached);
  }
  return cached;
}

function getFormatter(
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = (locale ?? '') + '|' + JSON.stringify(options);
  let cached = formatterCache.get(key);
  if (!cached) {
    if (formatterCache.size >= MAX_FORMATTER_CACHE) {
      const oldest = formatterCache.keys().next().value;
      if (oldest !== undefined) formatterCache.delete(oldest);
    }
    cached = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(key, cached);
  }
  return cached;
}

function normalizeSpaces(text: string): string {
  return text.replace(/[\u2009\u202f\u00a0]/g, ' ');
}

export function parseDateFormat(value: unknown): DateFormat {
  return value === 'mdy' || value === 'dmy' || value === 'ymd' || value === 'auto' ? value : 'auto';
}

export function parseTimeFormat(value: unknown): TimeFormat {
  return value === '24h' ? '24h' : '12h';
}

export function parseWeekStart(value: unknown): WeekStart {
  return value === 'monday' ? 'monday' : 'sunday';
}

export function getBrowserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isValidTimeZone(zone: string): boolean {
  if (!zone || zone === 'Local') return false;
  const cached = validZoneCache.get(zone);
  if (cached !== undefined) return cached;
  let valid = false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    valid = true;
  } catch {
    valid = false;
  }
  if (validZoneCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = validZoneCache.keys().next().value;
    if (oldest !== undefined) validZoneCache.delete(oldest);
  }
  validZoneCache.set(zone, valid);
  return valid;
}

export function resolveTimeZone(preferred?: string, fallback?: string): string {
  if (preferred && isValidTimeZone(preferred)) return preferred;
  if (fallback && isValidTimeZone(fallback)) return fallback;
  return getBrowserTimeZone();
}

/** Sorted IANA time zones including UTC, the browser zone, and any extra saved choices. */
export function listTimeZones(
  browserZone = getBrowserTimeZone(),
  ...extra: (string | undefined)[]
): string[] {
  let supported: string[] = [];
  try {
    if (typeof Intl.supportedValuesOf === 'function') {
      supported = Intl.supportedValuesOf('timeZone');
    }
  } catch {
    supported = [];
  }
  return [
    ...new Set([
      'UTC',
      browserZone,
      ...extra.filter((zone): zone is string => Boolean(zone)),
      ...supported,
    ]),
  ].sort();
}

export function dateTimePrefsFromPreferences(prefs?: PreferencesLike | null): DateTimePreferences {
  if (!prefs) return { ...DEFAULT_DATE_TIME_PREFERENCES };
  return {
    timezone: typeof prefs.calendar_timezone === 'string' ? prefs.calendar_timezone : '',
    timeFormat: parseTimeFormat(prefs.calendar_time_format),
    dateFormat: parseDateFormat(prefs.date_format),
    weekStart: parseWeekStart(prefs.calendar_week_start),
  };
}

let currentSnapshot: DateTimePreferences = { ...DEFAULT_DATE_TIME_PREFERENCES };
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

function isPreferencesLike(
  value: Partial<DateTimePreferences> | PreferencesLike,
): value is PreferencesLike {
  return (
    'calendar_timezone' in value ||
    'calendar_time_format' in value ||
    'calendar_week_start' in value ||
    'date_format' in value
  );
}

/** Imperative snapshot getter for non-hook formatters. */
export function getDateTimePreferences(): DateTimePreferences {
  return currentSnapshot;
}

/** Updates the shared snapshot and notifies subscribers when values actually change. */
export function setDateTimePreferences(
  next: Partial<DateTimePreferences> | PreferencesLike | null,
): void {
  const normalized: DateTimePreferences =
    next === null
      ? { ...DEFAULT_DATE_TIME_PREFERENCES }
      : isPreferencesLike(next)
        ? dateTimePrefsFromPreferences(next)
        : {
            timezone: next.timezone !== undefined ? next.timezone : currentSnapshot.timezone,
            timeFormat:
              next.timeFormat !== undefined
                ? parseTimeFormat(next.timeFormat)
                : currentSnapshot.timeFormat,
            dateFormat:
              next.dateFormat !== undefined
                ? parseDateFormat(next.dateFormat)
                : currentSnapshot.dateFormat,
            weekStart:
              next.weekStart !== undefined
                ? parseWeekStart(next.weekStart)
                : currentSnapshot.weekStart,
          };

  if (
    normalized.timezone === currentSnapshot.timezone &&
    normalized.timeFormat === currentSnapshot.timeFormat &&
    normalized.dateFormat === currentSnapshot.dateFormat &&
    normalized.weekStart === currentSnapshot.weekStart
  ) {
    return;
  }
  currentSnapshot = normalized;
  notifyListeners();
}

export function subscribeDateTimePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetDateTimePreferencesForTests(): void {
  currentSnapshot = { ...DEFAULT_DATE_TIME_PREFERENCES };
  notifyListeners();
}

function isPreferencesQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === 'settings' && queryKey[1] === 'preferences';
}

function isProfileQueryKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === profileQuery.queryKey[0] && queryKey[1] === profileQuery.queryKey[1];
}

/**
 * Keeps the imperative date/time snapshot synchronized with the app's React Query cache
 * across all routes and clears it back to defaults on sign-out.
 */
export function bindDateTimePreferencesQueryClient(queryClient: QueryClient): () => void {
  const cache = queryClient.getQueryCache();
  for (const query of cache.findAll({ queryKey: ['settings', 'preferences'] })) {
    if (query.state.data && typeof query.state.data === 'object') {
      setDateTimePreferences(query.state.data as PreferencesLike);
    }
  }
  return cache.subscribe((event) => {
    const key = event.query.queryKey;
    if (isPreferencesQueryKey(key)) {
      if (event.type === 'removed') {
        setDateTimePreferences(null);
      } else if (
        event.type === 'updated' &&
        event.query.state.data &&
        typeof event.query.state.data === 'object'
      ) {
        setDateTimePreferences(event.query.state.data as PreferencesLike);
      }
      return;
    }
    if (isProfileQueryKey(key) && event.type === 'updated' && event.query.state.data === null) {
      setDateTimePreferences(null);
    }
  });
}

export function resolveDateTimePrefs(overrides?: DateTimePrefsInput): ResolvedDateTimePreferences {
  const base = currentSnapshot;
  const configuredTimezone = overrides?.timezone !== undefined ? overrides.timezone : base.timezone;
  return {
    timezone: resolveTimeZone(configuredTimezone),
    configuredTimezone,
    timeFormat:
      overrides?.timeFormat !== undefined ? parseTimeFormat(overrides.timeFormat) : base.timeFormat,
    dateFormat:
      overrides?.dateFormat !== undefined ? parseDateFormat(overrides.dateFormat) : base.dateFormat,
    weekStart:
      overrides?.weekStart !== undefined ? parseWeekStart(overrides.weekStart) : base.weekStart,
    locale: overrides?.locale,
  };
}

/**
 * Reads User Preferences from React Query (using the provided userID or the active session profile)
 * and keeps the imperative date/time snapshot synchronized.
 */
export function usePreferences(userID?: string) {
  const profile = useQuery({ ...profileQuery, enabled: !userID });
  const effectiveUserID = userID || profile.data?.id || '';
  const query = useQuery({
    ...preferencesQuery(effectiveUserID),
    enabled: Boolean(effectiveUserID),
  });

  useIsomorphicLayoutEffect(() => {
    if (query.data) {
      setDateTimePreferences(query.data);
    }
  }, [
    query.data?.calendar_timezone,
    query.data?.calendar_time_format,
    query.data?.calendar_week_start,
    query.data?.date_format,
  ]);

  return query;
}

/** Reactively resolves the user's date & time preferences. */
export function useDateTimePreferences(userID?: string): ResolvedDateTimePreferences {
  const { data } = usePreferences(userID);
  const snapshot = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const browserZone = useMemo(() => getBrowserTimeZone(), []);

  return useMemo(() => {
    const raw = data ? dateTimePrefsFromPreferences(data) : snapshot;
    return {
      timezone: resolveTimeZone(raw.timezone, browserZone),
      configuredTimezone: raw.timezone,
      timeFormat: raw.timeFormat,
      dateFormat: raw.dateFormat,
      weekStart: raw.weekStart,
    };
  }, [data, snapshot, browserZone]);
}

type ParsedDate = {
  date: Date;
  /** 'UTC' for civil dates and floating wall-clock strings; effective IANA timezone for instants. */
  timeZone: string;
  isCivil: boolean;
};

function parseDateInput(input: DateInput, resolvedTimeZone: string): ParsedDate | null {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime())
      ? null
      : { date: input, timeZone: resolvedTimeZone, isCivil: false };
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    const date = new Date(input);
    return Number.isNaN(date.getTime())
      ? null
      : { date, timeZone: resolvedTimeZone, isCivil: false };
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const civilMatch = CIVIL_DATE_RE.exec(trimmed);
  if (civilMatch) {
    const year = Number(civilMatch[1]);
    const month = Number(civilMatch[2]);
    const day = Number(civilMatch[3]);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      return null;
    }
    return { date, timeZone: 'UTC', isCivil: true };
  }

  const wallMatch = FLOATING_WALL_RE.exec(trimmed);
  if (wallMatch) {
    const year = Number(wallMatch[1]);
    const month = Number(wallMatch[2]);
    const day = Number(wallMatch[3]);
    const hour = Number(wallMatch[4]);
    const minute = Number(wallMatch[5]);
    const second = wallMatch[6] ? Number(wallMatch[6]) : 0;
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, 0);
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day ||
      date.getUTCHours() !== hour ||
      date.getUTCMinutes() !== minute ||
      date.getUTCSeconds() !== second
    ) {
      return null;
    }
    return { date, timeZone: 'UTC', isCivil: true };
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return null;
  return { date: parsed, timeZone: resolvedTimeZone, isCivil: false };
}

type DateParts = {
  year: string;
  month: string;
  day: string;
  dayNumeric: string;
  hour: string;
  minute: string;
  second: string;
};

function extractNumericParts(date: Date, timeZone: string): DateParts {
  const formatter = getNumericPartsFormatter(timeZone);
  let year = '';
  let month = '';
  let day = '';
  let hour = '00';
  let minute = '00';
  let second = '00';
  for (const part of formatter.formatToParts(date)) {
    switch (part.type) {
      case 'year':
        year = part.value.padStart(4, '0');
        break;
      case 'month':
        month = part.value;
        break;
      case 'day':
        day = part.value;
        break;
      case 'hour':
        hour = part.value === '24' ? '00' : part.value;
        break;
      case 'minute':
        minute = part.value;
        break;
      case 'second':
        second = part.value;
        break;
    }
  }
  return {
    year,
    month,
    day,
    dayNumeric: String(Number(day)),
    hour,
    minute,
    second,
  };
}

function monthName(date: Date, timeZone: string, style: 'short' | 'long', locale?: string): string {
  return getFormatter(locale, { month: style, timeZone }).format(date);
}

function weekdayName(
  date: Date,
  timeZone: string,
  style: 'long' | 'short' | 'narrow',
  locale?: string,
): string {
  return getFormatter(locale, { weekday: style, timeZone }).format(date);
}

/**
 * Strictly projects an instant into "YYYY-MM-DDTHH:MM:SS" in the exact IANA time zone given.
 * Throws RangeError if `zone` is invalid or unrecognized instead of falling back to the browser zone.
 */
export function toStrictWallClock(instant: Date | number, zone: string): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) return '';
  const parts = extractNumericParts(date, zone);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Projects an instant into a wall-clock string "YYYY-MM-DDTHH:MM:SS" in the configured timezone. */
export function toWallClock(input: DateInput, prefs?: DateTimePrefsInput): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  const parts = extractNumericParts(parsed.date, parsed.timeZone);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Returns "YYYY-MM-DD" in the configured timezone (civil/floating inputs stay unshifted). */
export function toDayKey(input: DateInput, prefs?: DateTimePrefsInput): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  const parts = extractNumericParts(parsed.date, parsed.timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Returns today's "YYYY-MM-DD" key in the configured timezone. */
export function todayKey(prefs?: DateTimePrefsInput, now: Date = new Date()): string {
  return toDayKey(now, prefs);
}

/** Returns 0 (Sunday) .. 6 (Saturday) in the configured timezone, or -1 if invalid. */
export function dayOfWeek(input: DateInput, prefs?: DateTimePrefsInput): number {
  const key = toDayKey(input, prefs);
  if (!key) return -1;
  const [year, month, day] = key.split('-').map(Number) as [number, number, number];
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  return utc.getUTCDay();
}

/** True when two inputs fall on the same civil day in the configured timezone. */
export function isSameDay(a: DateInput, b: DateInput, prefs?: DateTimePrefsInput): boolean {
  const keyA = toDayKey(a, prefs);
  const keyB = toDayKey(b, prefs);
  return Boolean(keyA && keyB && keyA === keyB);
}

/** Numeric date: MM/DD/YYYY (mdy), DD/MM/YYYY (dmy), YYYY-MM-DD (ymd), or browser locale default (auto). */
export function formatNumericDate(input: DateInput, prefs?: DateTimePrefsInput): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  if (resolved.dateFormat === 'auto') {
    return normalizeSpaces(
      getFormatter(resolved.locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        timeZone: parsed.timeZone,
      }).format(parsed.date),
    );
  }
  const parts = extractNumericParts(parsed.date, parsed.timeZone);
  if (resolved.dateFormat === 'mdy') return `${parts.month}/${parts.day}/${parts.year}`;
  if (resolved.dateFormat === 'dmy') return `${parts.day}/${parts.month}/${parts.year}`;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Short date:
 * - mdy: "Dec 9" (or "Dec 9, 2026" with includeYear)
 * - dmy: "9 Dec" (or "9 Dec 2026" with includeYear)
 * - ymd: "2026-12-09"
 * - auto: browser locale default
 */
export function formatShortDate(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  options?: { includeYear?: boolean },
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  const includeYear = Boolean(options?.includeYear);

  if (resolved.dateFormat === 'auto') {
    const fmtOpts: Intl.DateTimeFormatOptions = includeYear
      ? { month: 'short', day: 'numeric', year: 'numeric', timeZone: parsed.timeZone }
      : { month: 'short', day: 'numeric', timeZone: parsed.timeZone };
    return normalizeSpaces(getFormatter(resolved.locale, fmtOpts).format(parsed.date));
  }
  const parts = extractNumericParts(parsed.date, parsed.timeZone);
  if (resolved.dateFormat === 'ymd') {
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  const month = monthName(parsed.date, parsed.timeZone, 'short', resolved.locale);
  if (resolved.dateFormat === 'dmy') {
    return includeYear
      ? `${parts.dayNumeric} ${month} ${parts.year}`
      : `${parts.dayNumeric} ${month}`;
  }
  return includeYear
    ? `${month} ${parts.dayNumeric}, ${parts.year}`
    : `${month} ${parts.dayNumeric}`;
}

/** Medium date with year: "Dec 9, 2026" (mdy), "9 Dec 2026" (dmy), "2026-12-09" (ymd), or locale default (auto). */
export function formatMediumDate(input: DateInput, prefs?: DateTimePrefsInput): string {
  return formatShortDate(input, prefs, { includeYear: true });
}

/** Long date with full month name: "December 9, 2026" (mdy), "9 December 2026" (dmy), "2026-12-09" (ymd), or locale default (auto). */
export function formatLongDate(input: DateInput, prefs?: DateTimePrefsInput): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  if (resolved.dateFormat === 'auto') {
    return normalizeSpaces(
      getFormatter(resolved.locale, {
        month: 'long',
        day: 'numeric',
        year: 'numeric',
        timeZone: parsed.timeZone,
      }).format(parsed.date),
    );
  }
  const parts = extractNumericParts(parsed.date, parsed.timeZone);
  if (resolved.dateFormat === 'ymd') {
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  const month = monthName(parsed.date, parsed.timeZone, 'long', resolved.locale);
  if (resolved.dateFormat === 'dmy') {
    return `${parts.dayNumeric} ${month} ${parts.year}`;
  }
  return `${month} ${parts.dayNumeric}, ${parts.year}`;
}

/** Full date with weekday: "Wednesday, December 9, 2026" (mdy), "Wednesday, 9 December 2026" (dmy), "Wednesday, 2026-12-09" (ymd). */
export function formatFullDate(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  options?: { weekday?: 'long' | 'short' },
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  const weekdayStyle = options?.weekday ?? 'long';
  if (resolved.dateFormat === 'auto') {
    const fmtOpts: Intl.DateTimeFormatOptions =
      weekdayStyle === 'long'
        ? { dateStyle: 'full', timeZone: parsed.timeZone }
        : {
            weekday: 'short',
            month: 'long',
            day: 'numeric',
            year: 'numeric',
            timeZone: parsed.timeZone,
          };
    return normalizeSpaces(getFormatter(resolved.locale, fmtOpts).format(parsed.date));
  }
  const wd = weekdayName(parsed.date, parsed.timeZone, weekdayStyle, resolved.locale);
  return `${wd}, ${formatLongDate(input, resolved)}`;
}

/** Weekday + month/day without year: "Wednesday, December 9" (mdy), "Wednesday, 9 December" (dmy), "Wednesday, 2026-12-09" (ymd). */
export function formatWeekdayDate(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  options?: { weekday?: 'long' | 'short'; month?: 'long' | 'short' },
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  const weekdayStyle = options?.weekday ?? 'long';
  const monthStyle = options?.month ?? 'long';
  if (resolved.dateFormat === 'auto') {
    return normalizeSpaces(
      getFormatter(resolved.locale, {
        weekday: weekdayStyle,
        month: monthStyle,
        day: 'numeric',
        timeZone: parsed.timeZone,
      }).format(parsed.date),
    );
  }
  const wd = weekdayName(parsed.date, parsed.timeZone, weekdayStyle, resolved.locale);
  const parts = extractNumericParts(parsed.date, parsed.timeZone);
  if (resolved.dateFormat === 'ymd') {
    return `${wd}, ${parts.year}-${parts.month}-${parts.day}`;
  }
  const month = monthName(parsed.date, parsed.timeZone, monthStyle, resolved.locale);
  if (resolved.dateFormat === 'dmy') {
    return `${wd}, ${parts.dayNumeric} ${month}`;
  }
  return `${wd}, ${month} ${parts.dayNumeric}`;
}

/** Time formatted in 12-hour ("2:30 PM") or 24-hour ("14:30") clock in the configured timezone. */
export function formatTime(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  options?: { seconds?: boolean },
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  const is24h = resolved.timeFormat === '24h';
  const fmtOpts: Intl.DateTimeFormatOptions = {
    hour: is24h ? '2-digit' : 'numeric',
    minute: '2-digit',
    ...(options?.seconds ? { second: '2-digit' } : {}),
    hourCycle: is24h ? 'h23' : 'h12',
    timeZone: parsed.timeZone,
  };
  return normalizeSpaces(getFormatter(resolved.locale, fmtOpts).format(parsed.date));
}

/** Formats minutes since midnight (e.g. 870 -> "2:30 PM" or "14:30"). */
export function formatMinutesOfDay(minutes: number, prefs?: DateTimePrefsInput): string {
  if (!Number.isFinite(minutes)) return '';
  const resolved = resolveDateTimePrefs(prefs);
  const clock = new Date(0);
  clock.setUTCMinutes(Math.trunc(minutes));
  const is24h = resolved.timeFormat === '24h';
  return normalizeSpaces(
    getFormatter(resolved.locale, {
      hour: is24h ? '2-digit' : 'numeric',
      minute: '2-digit',
      hourCycle: is24h ? 'h23' : 'h12',
      timeZone: 'UTC',
    }).format(clock),
  );
}

/** Formats a floating wall-clock string ("09:30" or "14:05:00") in 12-hour or 24-hour format. */
export function formatClockTime(
  hhmm: string,
  prefs?: DateTimePrefsInput,
  options?: { seconds?: boolean },
): string {
  const match = CLOCK_TIME_RE.exec(hhmm.trim());
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] ? Number(match[3]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return '';
  const resolved = resolveDateTimePrefs(prefs);
  const clock = new Date(0);
  clock.setUTCHours(hour, minute, second, 0);
  const is24h = resolved.timeFormat === '24h';
  return normalizeSpaces(
    getFormatter(resolved.locale, {
      hour: is24h ? '2-digit' : 'numeric',
      minute: '2-digit',
      ...(options?.seconds ? { second: '2-digit' } : {}),
      hourCycle: is24h ? 'h23' : 'h12',
      timeZone: 'UTC',
    }).format(clock),
  );
}

/** Combined date + time string respecting configured dateFormat, timeFormat, and timezone. */
export function formatDateTime(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  options?: { style?: 'short' | 'medium' | 'long' | 'numeric'; seconds?: boolean },
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const style = options?.style ?? 'medium';
  let datePart = '';
  switch (style) {
    case 'numeric':
      datePart = formatNumericDate(input, resolved);
      break;
    case 'short':
      datePart = formatShortDate(input, resolved, { includeYear: false });
      break;
    case 'long':
      datePart = formatLongDate(input, resolved);
      break;
    case 'medium':
    default:
      datePart = formatMediumDate(input, resolved);
      break;
  }
  if (!datePart) return '';
  const timePart = formatTime(input, resolved, { seconds: options?.seconds });
  return timePart ? `${datePart}, ${timePart}` : datePart;
}

/** Month and year label (e.g. "December 2026" or "Dec 2026"). */
export function formatMonthYear(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  options?: { month?: 'long' | 'short' },
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  return normalizeSpaces(
    getFormatter(resolved.locale, {
      month: options?.month ?? 'long',
      year: 'numeric',
      timeZone: parsed.timeZone,
    }).format(parsed.date),
  );
}

/** Weekday name (e.g. "Wednesday", "Wed", "W"). */
export function formatWeekday(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  style: 'long' | 'short' | 'narrow' = 'long',
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const parsed = parseDateInput(input, resolved.timezone);
  if (!parsed) return '';
  return weekdayName(parsed.date, parsed.timeZone, style, resolved.locale);
}

/** Formats a date range cleanly (e.g. "Nov 29 – Dec 5", "29 Nov – 5 Dec", "2026-11-29 – 2026-12-05"). */
export function formatDateRange(
  start: DateInput,
  end: DateInput,
  prefs?: DateTimePrefsInput,
  options?: { style?: 'short' | 'long' | 'weekday'; includeYear?: boolean },
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const style = options?.style ?? 'short';
  const formatOne = (value: DateInput) => {
    if (style === 'weekday') return formatWeekdayDate(value, resolved);
    if (style === 'long') return formatLongDate(value, resolved);
    return formatShortDate(value, resolved, { includeYear: options?.includeYear });
  };
  const a = formatOne(start);
  const b = formatOne(end);
  if (!a) return b;
  if (!b || a === b) return a;
  return `${a} – ${b}`;
}

/**
 * Compact timestamp for lists (Mail, Drive, Notes, Notifications):
 * - Same day -> time ("2:30 PM" / "14:30")
 * - Same year -> short date without year ("Dec 9" / "9 Dec" / "2026-12-09")
 * - Different year -> short date with year ("Dec 9, 2025" / "9 Dec 2025" / "2025-12-09")
 */
export function formatCompactTimestamp(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  now: Date = new Date(),
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const inputDay = toDayKey(input, resolved);
  if (!inputDay) return '';
  const currentDay = toDayKey(now, resolved);
  if (inputDay === currentDay) {
    return formatTime(input, resolved);
  }
  const sameYear = currentDay !== '' && inputDay.slice(0, 4) === currentDay.slice(0, 4);
  return formatShortDate(input, resolved, { includeYear: !sameYear });
}

function shiftCivilDay(dayKey: string, delta: number): string {
  const [year, month, day] = dayKey.split('-').map(Number) as [number, number, number];
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day + delta);
  return utc.toISOString().slice(0, 10);
}

/**
 * Relative-friendly date label: "Today", "Yesterday", "Tomorrow",
 * otherwise short date (including year only when different from now).
 */
export function formatSmartDate(
  input: DateInput,
  prefs?: DateTimePrefsInput,
  now: Date = new Date(),
): string {
  const resolved = resolveDateTimePrefs(prefs);
  const inputDay = toDayKey(input, resolved);
  if (!inputDay) return '';
  const currentDay = toDayKey(now, resolved);
  if (currentDay) {
    if (inputDay === currentDay) return 'Today';
    if (inputDay === shiftCivilDay(currentDay, -1)) return 'Yesterday';
    if (inputDay === shiftCivilDay(currentDay, 1)) return 'Tomorrow';
  }
  const sameYear = currentDay !== '' && inputDay.slice(0, 4) === currentDay.slice(0, 4);
  return formatShortDate(inputDay, resolved, { includeYear: !sameYear });
}

export {
  msUntilNextMidnight,
  refreshNow,
  useNow,
  useNowMs,
  useOnLocalDayRollover,
  useToday,
} from './use-now';

/**
 * React hook returning pre-bound formatters that reactively track User Preferences.
 */
export function useDateTimeFormat(userID?: string) {
  const prefs = useDateTimePreferences(userID);
  return useMemo(
    () => ({
      prefs,
      toWallClock: (input: DateInput) => toWallClock(input, prefs),
      toDayKey: (input: DateInput) => toDayKey(input, prefs),
      todayKey: (now?: Date) => todayKey(prefs, now),
      dayOfWeek: (input: DateInput) => dayOfWeek(input, prefs),
      isSameDay: (a: DateInput, b: DateInput) => isSameDay(a, b, prefs),
      formatNumericDate: (input: DateInput) => formatNumericDate(input, prefs),
      formatShortDate: (input: DateInput, options?: { includeYear?: boolean }) =>
        formatShortDate(input, prefs, options),
      formatMediumDate: (input: DateInput) => formatMediumDate(input, prefs),
      formatLongDate: (input: DateInput) => formatLongDate(input, prefs),
      formatFullDate: (input: DateInput, options?: { weekday?: 'long' | 'short' }) =>
        formatFullDate(input, prefs, options),
      formatWeekdayDate: (
        input: DateInput,
        options?: { weekday?: 'long' | 'short'; month?: 'long' | 'short' },
      ) => formatWeekdayDate(input, prefs, options),
      formatTime: (input: DateInput, options?: { seconds?: boolean }) =>
        formatTime(input, prefs, options),
      formatMinutesOfDay: (minutes: number) => formatMinutesOfDay(minutes, prefs),
      formatClockTime: (hhmm: string, options?: { seconds?: boolean }) =>
        formatClockTime(hhmm, prefs, options),
      formatDateTime: (
        input: DateInput,
        options?: { style?: 'short' | 'medium' | 'long' | 'numeric'; seconds?: boolean },
      ) => formatDateTime(input, prefs, options),
      formatMonthYear: (input: DateInput, options?: { month?: 'long' | 'short' }) =>
        formatMonthYear(input, prefs, options),
      formatWeekday: (input: DateInput, style?: 'long' | 'short' | 'narrow') =>
        formatWeekday(input, prefs, style),
      formatDateRange: (
        start: DateInput,
        end: DateInput,
        options?: { style?: 'short' | 'long' | 'weekday'; includeYear?: boolean },
      ) => formatDateRange(start, end, prefs, options),
      formatCompactTimestamp: (input: DateInput, now?: Date) =>
        formatCompactTimestamp(input, prefs, now),
      formatSmartDate: (input: DateInput, now?: Date) => formatSmartDate(input, prefs, now),
    }),
    [prefs],
  );
}
