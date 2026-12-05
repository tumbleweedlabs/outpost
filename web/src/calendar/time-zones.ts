/** A time zone as people read it: "Pacific Time — Los Angeles". */
export type ZoneOption = { zone: string; label: string; search: string };

function genericName(zone: string) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(new Date());
    return parts.find(({ type }) => type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

/** The place part of a zone ID: "America/Argentina/Buenos_Aires" reads "Buenos Aires". */
export function zoneCity(zone: string) {
  return (zone.split('/').pop() ?? zone).replaceAll('_', ' ');
}

export function zoneLabel(zone: string) {
  if (zone === 'UTC' || zone === 'Etc/UTC') return 'Coordinated Universal Time — UTC';
  const name = genericName(zone);
  const city = zoneCity(zone);
  // Zones without a regional name come back as an offset such as "GMT+03:00".
  return name && !/^GMT[+-]/.test(name) && name !== city ? `${name} — ${city}` : `${city} (${name || zone})`;
}

const cache = new Map<string, ZoneOption>();

export function zoneOption(zone: string): ZoneOption {
  let option = cache.get(zone);
  if (!option) {
    const label = zoneLabel(zone);
    option = { zone, label, search: (label + ' ' + zone.replaceAll('_', ' ')).toLowerCase() };
    cache.set(zone, option);
  }
  return option;
}

/**
 * Zones matching typed text, best first: a city or name that starts with the
 * text comes before one that only contains it.
 */
export function matchZones(zones: string[], text: string, limit = 50) {
  const query = text.trim().toLowerCase();
  if (!query) return [];
  const starts: ZoneOption[] = [];
  const contains: ZoneOption[] = [];
  for (const zone of zones) {
    const option = zoneOption(zone);
    if (!option.search.includes(query)) continue;
    const words = option.search.split(/[\s/—()-]+/);
    (words.some((word) => word.startsWith(query)) ? starts : contains).push(option);
  }
  return [...starts, ...contains].slice(0, limit);
}

const wallParts = new Map<string, Intl.DateTimeFormat>();

function wallFormat(zone: string) {
  let format = wallParts.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    wallParts.set(zone, format);
  }
  return format;
}

/** The clock time in a zone at an instant, as "2027-03-09T11:15:00". */
export function instantToWall(instant: number, zone: string) {
  const parts = Object.fromEntries(wallFormat(zone).formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

/** The instant a clock time in a zone names. A time skipped by a clock change moves forward. */
export function wallToInstant(wall: string, zone: string) {
  const guess = Date.parse(wall.slice(0, 19) + 'Z');
  const offset = (at: number) => Date.parse(instantToWall(at, zone) + 'Z') - at;
  const first = guess - offset(guess);
  return guess - offset(first);
}

/** A time from the API as a clock time in the viewer's zone. Dates and floating times stay as written. */
export function viewerWall(value: string, zone: string) {
  if (value.length === 10) return value;
  return /(Z|[+-]\d\d:\d\d)$/i.test(value) ? instantToWall(Date.parse(value), zone) : value.slice(0, 19);
}

/** A clock time moved from one zone to another. Empty zones are floating and keep the clock time. */
export function convertWall(wall: string, from: string, to: string) {
  if (!from || !to || from === to || wall.length === 10) return wall;
  return instantToWall(wallToInstant(wall, from), to);
}

/** Sorted IANA time zones including UTC, the browser zone, and any saved choice. */
export function calendarTimeZones(browserZone: string, ...extra: (string | undefined)[]) {
  return [...new Set([
    'UTC', browserZone, ...extra.filter((zone): zone is string => Boolean(zone)), ...Intl.supportedValuesOf('timeZone'),
  ])].sort();
}
