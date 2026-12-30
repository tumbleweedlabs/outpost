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
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

export const DAY_MINUTES = 1440;
export const AMBIGUOUS_OR_SKIPPED_WALL_TIME_ERROR =
  'That time is skipped or repeats because of a clock change. Choose another time or use the event editor.';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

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

/** Interprets a `YYYY-MM-DDTHH:MM:SS` wall-clock string as UTC milliseconds for offset arithmetic. */
export function wallTimeToUTCMs(value: string): number {
  return new Date(`${value}Z`).getTime();
}

/** Formats UTC milliseconds as a `YYYY-MM-DDTHH:MM:SS` wall-clock string. */
export function utcMsToWallTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

/**
 * Resolves a wall-clock time to a unique UTC instant in `clock`'s zone.
 * Throws if the wall time falls inside a DST spring-forward gap or fall-back repeat.
 */
export function resolveStrictWallInstant(
  wall: string,
  clock: { wallClock: (instant: Date) => string },
  errorMessage = AMBIGUOUS_OR_SKIPPED_WALL_TIME_ERROR,
): number {
  const value = wallTimeToUTCMs(wall);
  const offsets = new Set(
    [-36, 0, 36].map((hour) => {
      const nearby = value + hour * HOUR_MS;
      return wallTimeToUTCMs(clock.wallClock(new Date(nearby))) - nearby;
    }),
  );
  const instants = [...offsets]
    .map((offset) => value - offset)
    .filter((instant) => clock.wallClock(new Date(instant)) === wall);
  if (instants.length !== 1) throw new Error(errorMessage);
  return instants[0]!;
}

/** API wall-clock value for minutes after midnight on a civil day (`1440` maps to `00:00:00` next day). */
export function wallTime(day: string, minutes: number): string {
  if (minutes >= DAY_MINUTES) return `${addCivilDays(day, 1)}T00:00:00`;
  const hh = pad2(Math.floor(minutes / 60));
  const mm = pad2(minutes % 60);
  return `${day}T${hh}:${mm}:00`;
}

/** Extracts fractional minutes after midnight from a `YYYY-MM-DDTHH:MM:SS` wall string. */
export function wallMinutes(value: string): number {
  return (
    Number(value.slice(11, 13)) * 60 +
    Number(value.slice(14, 16)) +
    Number(value.slice(17, 19)) / 60
  );
}

/** The instant a wall-clock time in a zone names. A time skipped by a clock change moves forward. */
export function wallToInstant(wall: string, zone: string): number {
  const guess = Date.parse(`${wall.slice(0, 19)}Z`);
  const offset = (at: number) => Date.parse(`${toStrictWallClock(at, zone)}Z`) - at;
  const first = guess - offset(guess);
  return guess - offset(first);
}

/** Projects an API timestamp into the viewer's IANA time zone wall clock; leaves civil dates and floating times intact. */
export function viewerWall(value: string, zone: string): string {
  if (value.length === 10) return value;
  return /(Z|[+-]\d\d:\d\d)$/i.test(value)
    ? toStrictWallClock(Date.parse(value), zone)
    : value.slice(0, 19);
}

/** Moves a wall-clock time between IANA time zones. Empty zones are floating and keep the wall clock. */
export function convertWall(wall: string, from: string, to: string): string {
  if (!from || !to || from === to || wall.length === 10) return wall;
  return toStrictWallClock(wallToInstant(wall, from), to);
}

/**
 * Returns the next whole hour after `instant` in the caller's calendar clock
 * with a 1-hour real duration, skipping nonexistent wall times across spring-forward
 * DST transitions and advancing past sub-hour DST landings.
 */
export function nextWholeHourRange(
  instant: Date,
  wallClock: (at: Date) => string,
): { start: string; end: string } {
  const nowWall = wallClock(instant);
  const minutes = Number(nowWall.slice(14, 16));
  const seconds = Number(nowWall.slice(17, 19));
  const msToNextHour = (60 - minutes) * 60_000 - seconds * 1_000 - instant.getUTCMilliseconds();
  let startMs = instant.getTime() + (msToNextHour > 0 ? msToNextHour : HOUR_MS);
  let startWall = wallClock(new Date(startMs));
  // Zones with sub-hour DST transitions (e.g. Australia/Lord_Howe) can land on :30;
  // advance to the next whole hour so the seeded slot always starts on :00.
  const startMinutes = Number(startWall.slice(14, 16));
  if (startMinutes !== 0) {
    startMs += (60 - startMinutes) * 60_000;
    startWall = wallClock(new Date(startMs));
  }
  return {
    start: startWall,
    end: wallClock(new Date(startMs + HOUR_MS)),
  };
}
