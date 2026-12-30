import type { components } from '../api/schema';
import {
  createWallClock,
  resolveStrictWallInstant,
  utcMsToWallTime,
  wallTimeToUTCMs,
} from '../lib/wall-clock';
import type { GridTimeChange } from './shared-rules';

type EventResource = components['schemas']['CalendarEventResource'];
type EventDocument = components['schemas']['CalendarEventDocument'];
export type GridTimingEvent = Pick<EventResource, 'start' | 'end'> &
  Pick<EventDocument, 'wall_start' | 'wall_end' | 'timezone' | 'end_timezone'>;

function timeInSourceZone(
  instant: number,
  zone: string | undefined,
  previous: string,
  previousWall: string,
): string {
  if (!zone) throw new Error('Use the event editor to change this event’s time.');
  let clock: ReturnType<typeof createWallClock>;
  try {
    clock = createWallClock(zone);
  } catch {
    throw new Error('Use the event editor to change this event’s time.');
  }
  if (clock.wallClock(new Date(previous)) !== previousWall) {
    throw new Error(
      'The event uses a different time zone definition. Use the event editor to change its time.',
    );
  }
  const wall = clock.wallClock(new Date(instant));
  resolveStrictWallInstant(wall, clock);
  return wall;
}

export function gridTimingPatch(
  event: GridTimingEvent,
  change: GridTimeChange,
  viewZone: string,
  series?: GridTimingEvent,
) {
  const zoned = event.start.endsWith('Z');
  const gridInstant = (wall: string) =>
    zoned ? resolveStrictWallInstant(wall, createWallClock(viewZone)) : wallTimeToUTCMs(wall);
  const startAt = zoned ? Date.parse(event.start) : wallTimeToUTCMs(event.start);
  const endAt = zoned ? Date.parse(event.end) : wallTimeToUTCMs(event.end);
  const sourceStart = (at: number) =>
    zoned
      ? timeInSourceZone(at, event.timezone, event.start, event.wall_start)
      : utcMsToWallTime(at);
  const sourceEnd = (at: number) =>
    !zoned
      ? utcMsToWallTime(at)
      : event.wall_end
        ? timeInSourceZone(at, event.end_timezone, event.end, event.wall_end)
        : sourceStart(at);

  if (change.kind === 'resize') {
    const at = gridInstant(change.end);
    if (at <= startAt) throw new Error('The end must be after the start.');
    if (!series) return { end: sourceEnd(at) };
    // Apply the selected duration at the master start, keeping its own zone.
    const masterStart = Date.parse(series.start.endsWith('Z') ? series.start : series.start + 'Z');
    const masterEnd = masterStart + at - startAt;
    return {
      end: series.start.endsWith('Z')
        ? series.wall_end
          ? timeInSourceZone(masterEnd, series.end_timezone, series.end, series.wall_end)
          : timeInSourceZone(masterEnd, series.timezone, series.start, series.wall_start)
        : utcMsToWallTime(masterEnd),
    };
  }

  const at = gridInstant(change.start);
  const start = sourceStart(at);
  const end = event.wall_end ? sourceEnd(at + endAt - startAt) : undefined;
  if (!series) return { start, end };
  // This API scope addresses the master, whose date is usually different
  // from the selected occurrence. Apply the change to its wall time.
  const shift = wallTimeToUTCMs(start) - wallTimeToUTCMs(event.wall_start);
  const newStart = utcMsToWallTime(wallTimeToUTCMs(series.wall_start) + shift);
  const newEnd = series.wall_end
    ? utcMsToWallTime(wallTimeToUTCMs(series.wall_end) + shift)
    : undefined;
  if (series.timezone) resolveStrictWallInstant(newStart, createWallClock(series.timezone));
  if (newEnd && series.end_timezone)
    resolveStrictWallInstant(newEnd, createWallClock(series.end_timezone));
  return { start: newStart, end: newEnd };
}
