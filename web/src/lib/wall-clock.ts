export type WallClockParts = {
  year: string;
  month: string;
  day: string;
  dayNumeric: string;
  hour: string;
  minute: string;
  second: string;
};

const MAX_FORMATTER_CACHE = 128;
const DAY_MS = 24 * 3_600_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

const numericPartsFormatters = new Map<string, Intl.DateTimeFormat>();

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

/** Extracts zero-padded ISO-8601 wall-clock parts for `date` in `timeZone`. Throws RangeError on invalid zones. */
export function extractWallClockParts(date: Date, timeZone: string): WallClockParts {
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

/**
 * Strictly projects an instant into "YYYY-MM-DDTHH:MM:SS" in the exact IANA time zone given.
 * Throws RangeError if `zone` is invalid or unrecognized instead of falling back to the browser zone.
 */
export function toStrictWallClock(instant: Date | number, zone: string): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) return '';
  const parts = extractWallClockParts(date, zone);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Validates `timeZone` upfront and returns a reusable wall-clock projector for that zone. */
export function createWallClock(timeZone: string): { wallClock: (instant: Date) => string } {
  getNumericPartsFormatter(timeZone);
  return {
    wallClock: (instant: Date) => toStrictWallClock(instant, timeZone),
  };
}

/** Parses a strict civil `YYYY-MM-DD` date into UTC midnight milliseconds, or `undefined` if invalid. */
export function parseCivilDateUTC(value: string): number | undefined {
  const match = DATE_RE.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return date.getTime();
}

/** Adds `days` civil days to a strict `YYYY-MM-DD` date, clamped to years 0001..9999. */
export function addCivilDays(date: string, days: number): string {
  const baseMs = parseCivilDateUTC(date);
  if (baseMs === undefined) return date;
  const result = new Date(baseMs + days * DAY_MS);
  const year = result.getUTCFullYear();
  if (year < 1) return '0001-01-01';
  if (year > 9999) return '9999-12-31';
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(year, 4)}-${pad(result.getUTCMonth() + 1)}-${pad(result.getUTCDate())}`;
}

/** Parses a strict wall-clock `YYYY-MM-DDTHH:MM[:SS]` string into UTC milliseconds, or `undefined` if invalid. */
export function parseWallDateTimeUTC(value: string): number | undefined {
  const match = WALL_RE.exec(value);
  if (!match) return undefined;
  const dayStart = parseCivilDateUTC(`${match[1]}-${match[2]}-${match[3]}`);
  if (dayStart === undefined) return undefined;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  return dayStart + ((hour * 60 + minute) * 60 + second) * 1000;
}

/** Formats UTC milliseconds as `YYYY-MM-DDTHH:MM:SS`, or `undefined` when outside years 0001..9999. */
export function formatWallDateTimeUTC(ms: number): string | undefined {
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) return undefined;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}
