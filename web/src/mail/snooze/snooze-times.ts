// Snooze wake times re-exported from the shared time-presets helper.
import {
  customZonedTime,
  formatScheduledTime,
  timePresets,
  userTimeZone,
  wallClockValue,
  zonedInstant,
  type TimePresetID,
} from '../time-presets';

export type SnoozePresetID = TimePresetID;

export interface SnoozePreset {
  id: SnoozePresetID;
  label: string;
  /** When the conversation comes back, or null when the choice is not offered now. */
  wakeAt: Date | null;
  /** Why the choice is not offered, when it is not. */
  note?: string;
}

export { zonedInstant, wallClockValue };

export function snoozePresets(now: Date, zone: string): SnoozePreset[] {
  return timePresets(now, zone).map(({ id, label, at, note }) => ({
    id,
    label,
    wakeAt: at,
    note,
  }));
}

export const customWakeAt = customZonedTime;
export const snoozeZone = userTimeZone;
export const formatWakeAt = formatScheduledTime;
