import type { components } from '../api/schema';
import { createWallClock } from '../lib/wall-clock';
import type { GridTimeChange } from './shared-rules';

type EventResource = components['schemas']['CalendarEventResource'];
type EventDocument = components['schemas']['CalendarEventDocument'];
export type GridTimingEvent = Pick<EventResource, 'start' | 'end'> &
  Pick<EventDocument, 'wall_start' | 'wall_end' | 'timezone' | 'end_timezone'>;

const HOUR_MS = 3_600_000;
const TIME_ERROR =
  'That time is skipped or repeats because of a clock change. Choose another time or use the event editor.';

function wallValue(value: string): number {
  return new Date(value + 'Z').getTime();
}

function toWall(value: number): string {
  return new Date(value).toISOString().slice(0, 19);
}

// A drag selects a wall time in the grid's zone. The editor API accepts wall
// times in the event's own zone, so check both mappings before writing.
function wallInstant(wall: string, clock: ReturnType<typeof createWallClock>): number {
  const value = wallValue(wall);
  const offsets = new Set(
    [-36, 0, 36].map((hour) => {
      const nearby = value + hour * HOUR_MS;
      return wallValue(clock.wallClock(new Date(nearby))) - nearby;
    }),
  );
  const instants = [...offsets]
    .map((offset) => value - offset)
    .filter((instant) => clock.wallClock(new Date(instant)) === wall);
  if (instants.length !== 1) throw new Error(TIME_ERROR);
  return instants[0]!;
}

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
  wallInstant(wall, clock);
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
    zoned ? wallInstant(wall, createWallClock(viewZone)) : wallValue(wall);
  const startAt = zoned ? Date.parse(event.start) : wallValue(event.start);
  const endAt = zoned ? Date.parse(event.end) : wallValue(event.end);
  const sourceStart = (at: number) =>
    zoned ? timeInSourceZone(at, event.timezone, event.start, event.wall_start) : toWall(at);
  const sourceEnd = (at: number) =>
    !zoned
      ? toWall(at)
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
        : toWall(masterEnd),
    };
  }

  const at = gridInstant(change.start);
  const start = sourceStart(at);
  const end = event.wall_end ? sourceEnd(at + endAt - startAt) : undefined;
  if (!series) return { start, end };
  // This API scope addresses the master, whose date is usually different
  // from the selected occurrence. Apply the change to its wall time.
  const shift = wallValue(start) - wallValue(event.wall_start);
  const newStart = toWall(wallValue(series.wall_start) + shift);
  const newEnd = series.wall_end ? toWall(wallValue(series.wall_end) + shift) : undefined;
  if (series.timezone) wallInstant(newStart, createWallClock(series.timezone));
  if (newEnd && series.end_timezone) wallInstant(newEnd, createWallClock(series.end_timezone));
  return { start: newStart, end: newEnd };
}
