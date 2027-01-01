import { normalizeRecurrenceRule, parseRRuleToRecurrenceRule } from './recurrence';
import { isValidTimeZone, normalizeTimeZone, wallClockToInstant } from './timezone';
import type { RecurrenceRule, RecurrenceWeekday } from './types';
import { isValidCivilDate } from './wall-clock';

const COMPACT_ICAL_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const COMPACT_ICAL_DATETIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i;
const MONTHLY_ORDINAL_BYDAY_RE = /(?:^|;)BYDAY=(-?[1-5])(SU|MO|TU|WE|TH|FR|SA)(?:;|$)/i;

export interface StoredRecurrenceRule extends RecurrenceRule {
  readonly monthly_by_ordinal?: number;
  readonly monthly_by_weekday?: RecurrenceWeekday;
}

export interface ParsedIcalendarOverride {
  readonly recurrenceId: string;
  readonly cancelled: boolean;
  readonly start: string;
  readonly end: string;
  readonly wallStart: string;
  readonly wallEnd: string;
  readonly timezone: string;
  readonly allDay: boolean;
  readonly summary: string | null;
  readonly location: string | null;
  readonly description: string | null;
  readonly attendees: readonly string[] | null;
}

export interface ParsedIcalendarRecurrenceData {
  readonly masterRRule: string | null;
  readonly excludedDates: readonly string[];
  readonly overrides: readonly ParsedIcalendarOverride[];
}

interface NormalizedIcalDateTime {
  readonly value: string;
  readonly wall: string;
  readonly allDay: boolean;
  readonly timezone: string;
}

function dedupeStringsCaseInsensitive(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function dedupeExactStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function formatRfc3339Utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function unescapeIcalText(raw: string): string {
  return raw.replace(/\\([nN,;\\])/g, (_match, ch: string) =>
    ch === 'n' || ch === 'N' ? '\n' : ch,
  );
}

function findUnquotedColon(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ':' && !inQuotes) {
      return i;
    }
  }
  return -1;
}

function splitUnquotedSemicolons(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ';' && !inQuotes) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

function extractIcalParam(header: string, paramName: string): string {
  const semiIdx = header.indexOf(';');
  if (semiIdx < 0) {
    return '';
  }
  const target = paramName.toUpperCase();
  for (const part of splitUnquotedSemicolons(header.slice(semiIdx + 1))) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    if (part.slice(0, eqIdx).trim().toUpperCase() === target) {
      return part
        .slice(eqIdx + 1)
        .trim()
        .replace(/^"+|"+$/g, '');
    }
  }
  return '';
}

function normalizeIcalDateTimeValue(
  rawValue: string,
  tzid: string,
): NormalizedIcalDateTime | null {
  const trimmed = rawValue.trim();
  const dateMatch = COMPACT_ICAL_DATE_RE.exec(trimmed);
  if (dateMatch) {
    const isoDate = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
    if (!isValidCivilDate(isoDate)) {
      return null;
    }
    return { value: isoDate, wall: isoDate, allDay: true, timezone: '' };
  }
  const dtMatch = COMPACT_ICAL_DATETIME_RE.exec(trimmed);
  if (!dtMatch) {
    return null;
  }
  const isoDate = `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}`;
  if (!isValidCivilDate(isoDate)) {
    return null;
  }
  const wall = `${isoDate}T${dtMatch[4]}:${dtMatch[5]}:${dtMatch[6]}`;
  if (dtMatch[7]) {
    return { value: `${wall}Z`, wall, allDay: false, timezone: 'UTC' };
  }
  if (tzid && isValidTimeZone(tzid)) {
    const zone = normalizeTimeZone(tzid);
    const ms = wallClockToInstant(wall, zone);
    if (Number.isFinite(ms)) {
      return { value: formatRfc3339Utc(ms), wall, allDay: false, timezone: zone };
    }
  }
  return { value: wall, wall, allDay: false, timezone: tzid };
}

/**
 * Pure RFC 5545 iCalendar parser extracting the master `RRULE`, `EXDATE` exclusions,
 * and non-cancelled `RECURRENCE-ID` override `VEVENT`s (while excluding cancelled
 * overrides from master expansion).
 *
 * Handles folded lines, quoted parameters, nested `VALARM`/`VTIMEZONE` isolation,
 * and timezone-aware `DTSTART`/`DTEND`/`EXDATE`/`RECURRENCE-ID` values.
 */
export function parseIcalendarRecurrenceData(
  icalendar: string | null | undefined,
): ParsedIcalendarRecurrenceData {
  if (!icalendar) {
    return { masterRRule: null, excludedDates: [], overrides: [] };
  }
  const unfolded = icalendar.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);
  const stack: string[] = [];

  let masterRRule: string | null = null;
  const excludedDates: string[] = [];
  const overrides: ParsedIcalendarOverride[] = [];

  let inVEvent = false;
  let veventProps: { readonly header: string; readonly name: string; readonly value: string }[] =
    [];

  const finalizeVEvent = () => {
    let recurrenceId: string | null = null;
    let rrule: string | null = null;
    let cancelled = false;
    let dtStart: NormalizedIcalDateTime | null = null;
    let dtEnd: NormalizedIcalDateTime | null = null;
    let summary: string | null = null;
    let location: string | null = null;
    let description: string | null = null;
    const attendees: string[] = [];
    const exdates: string[] = [];

    for (const prop of veventProps) {
      switch (prop.name) {
        case 'RECURRENCE-ID': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          const parsed = normalizeIcalDateTimeValue(prop.value, tzid);
          if (parsed) {
            recurrenceId = parsed.value;
          }
          break;
        }
        case 'RRULE':
          rrule = prop.value.trim();
          break;
        case 'EXDATE': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          for (const entry of prop.value.split(',')) {
            const parsed = normalizeIcalDateTimeValue(entry, tzid);
            if (parsed) {
              exdates.push(parsed.value);
            }
          }
          break;
        }
        case 'STATUS':
          if (prop.value.trim().toUpperCase() === 'CANCELLED') {
            cancelled = true;
          }
          break;
        case 'DTSTART': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          dtStart = normalizeIcalDateTimeValue(prop.value, tzid);
          break;
        }
        case 'DTEND': {
          const tzid = extractIcalParam(prop.header, 'TZID');
          dtEnd = normalizeIcalDateTimeValue(prop.value, tzid);
          break;
        }
        case 'SUMMARY':
          summary = unescapeIcalText(prop.value).trim();
          break;
        case 'LOCATION':
          location = unescapeIcalText(prop.value).trim();
          break;
        case 'DESCRIPTION':
          description = unescapeIcalText(prop.value).trim();
          break;
        case 'ATTENDEE': {
          const cn = extractIcalParam(prop.header, 'CN');
          const addr = prop.value.trim().replace(/^mailto:/i, '');
          if (cn) attendees.push(cn);
          if (addr) attendees.push(addr);
          break;
        }
      }
    }

    if (recurrenceId === null) {
      if (rrule && !masterRRule) {
        masterRRule = rrule;
      }
      excludedDates.push(...exdates);
    } else {
      excludedDates.push(recurrenceId);
      if (!cancelled && dtStart) {
        overrides.push({
          recurrenceId,
          cancelled: false,
          start: dtStart.value,
          end: dtEnd?.value ?? '',
          wallStart: dtStart.wall,
          wallEnd: dtEnd?.wall ?? '',
          timezone: dtStart.timezone,
          allDay: dtStart.allDay,
          summary,
          location,
          description,
          attendees: attendees.length > 0 ? dedupeStringsCaseInsensitive(attendees) : null,
        });
      }
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const upper = line.toUpperCase();
    if (upper.startsWith('BEGIN:')) {
      const comp = upper.slice(6).trim();
      stack.push(comp);
      if (comp === 'VEVENT' && stack.length === 2 && stack[0] === 'VCALENDAR') {
        inVEvent = true;
        veventProps = [];
      }
      continue;
    }
    if (upper.startsWith('END:')) {
      const comp = upper.slice(4).trim();
      if (inVEvent && comp === 'VEVENT' && stack.length === 2) {
        finalizeVEvent();
        inVEvent = false;
        veventProps = [];
      }
      if (stack.length > 0 && stack[stack.length - 1] === comp) {
        stack.pop();
      }
      continue;
    }
    if (!inVEvent || stack.length !== 2 || stack[1] !== 'VEVENT') {
      continue;
    }
    const colonIdx = findUnquotedColon(line);
    if (colonIdx <= 0) {
      continue;
    }
    const header = line.slice(0, colonIdx);
    const semiIdx = header.indexOf(';');
    const name = (semiIdx >= 0 ? header.slice(0, semiIdx) : header).trim().toUpperCase();
    const value = line.slice(colonIdx + 1);
    veventProps.push({ header, name, value });
  }

  return {
    masterRRule,
    excludedDates: dedupeExactStrings(excludedDates),
    overrides,
  };
}

/**
 * Resolves a normalized `StoredRecurrenceRule` from an explicit API `RecurrenceRule`,
 * raw `RRULE` string, or full iCalendar document, preserving monthly ordinal
 * `BYDAY` metadata (e.g. `BYDAY=-1FR`) when present.
 */
export function resolveNormalizedRecurrence(
  rule: RecurrenceRule | null | undefined,
  rrule?: string | null,
  icalendar?: string | null,
): StoredRecurrenceRule | null {
  const rawRRule = rrule?.trim() || parseIcalendarRecurrenceData(icalendar).masterRRule;
  const attachMonthlyOrdinal = (base: RecurrenceRule): StoredRecurrenceRule => {
    if (base.frequency === 'monthly' && base.monthly_by === 'weekday' && rawRRule) {
      const match = MONTHLY_ORDINAL_BYDAY_RE.exec(rawRRule.replace(/^RRULE:/i, '').trim());
      if (match) {
        const ordinal = Number(match[1]);
        const weekday = match[2]!.toUpperCase() as RecurrenceWeekday;
        if (Number.isInteger(ordinal) && ordinal >= -5 && ordinal <= 5 && ordinal !== 0) {
          return {
            ...base,
            monthly_by_ordinal: ordinal,
            monthly_by_weekday: weekday,
          };
        }
      }
    }
    return base;
  };

  if (rule) {
    const normalized = normalizeRecurrenceRule(rule);
    if (normalized.frequency !== 'none') {
      return attachMonthlyOrdinal(normalized);
    }
  }
  if (rawRRule) {
    const parsed = parseRRuleToRecurrenceRule(rawRRule);
    if (parsed && parsed.frequency !== 'none') {
      return attachMonthlyOrdinal(parsed);
    }
  }
  return null;
}
