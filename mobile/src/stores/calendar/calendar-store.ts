import type { OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type {
  BirthdayOccurrence,
  CalendarEventDocument,
  CalendarOccurrencesRangeResult,
  CalendarResource,
} from '../../calendar-primitives/types';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import type { StoreCoreBundle } from '../core/index';
import {
  fetchBirthdaysRangeInStore,
  fetchCalendarsInStore,
  readBirthdaysRangeFromStore,
  readCalendarsFromStore,
  readEventDetailFromStore,
  readOccurrencesRangeFromStore,
  type FetchCalendarBirthdaysRangeOptions,
  type FetchCalendarCalendarsOptions,
  type ReadCalendarBirthdaysRangeOptions,
  type ReadCalendarEventDetailOptions,
  type ReadCalendarOccurrencesRangeOptions,
} from './calendar-read-fetch';
import {
  createBirthdayRangeWatermarkTracker,
  createMonotonicWatermarkClock,
  type CalendarReadFetchDeps,
  type CalendarStoreFetchResult,
} from './calendar-sql-core';

export interface CalendarReadThroughStoreDeps {
  readonly core: StoreCoreBundle;
  readonly apiClient: OutpostApiClient;
  readonly backgroundApiClient: OutpostApiClient;
  readonly getCapabilities?: () => CapabilitySource;
  readonly getPreferences?: () => Promise<AppPreferencesSnapshot>;
  /** Optional wall-clock milliseconds supplier for deterministic watermark tests. */
  readonly nowMs?: () => number;
  /** Optional observer for non-disk-full local cache write failures. */
  readonly onBackgroundError?: (error: unknown) => void;
}

/**
 * Framework-free Calendar read-through store (`stores.calendar`) owning instant
 * frame-1 local SQLite reads and rebuild-safe, fenced Instance fetch-and-cache
 * operations.
 */
export interface CalendarReadThroughStore {
  // Instant frame-1 local reads
  readonly readCalendars: () => Promise<readonly CalendarResource[]>;
  readonly readOccurrencesRange: (
    options: ReadCalendarOccurrencesRangeOptions,
  ) => Promise<CalendarOccurrencesRangeResult>;
  readonly readBirthdaysRange: (
    options: ReadCalendarBirthdaysRangeOptions,
  ) => Promise<readonly BirthdayOccurrence[]>;
  readonly readEventDetail: (
    eventId: string,
    options?: ReadCalendarEventDetailOptions,
  ) => Promise<CalendarEventDocument | null>;

  // Instance fetch-and-cache operations
  readonly fetchCalendars: (
    options?: FetchCalendarCalendarsOptions,
  ) => Promise<CalendarStoreFetchResult<readonly CalendarResource[]>>;
  readonly fetchBirthdaysRange: (
    options: FetchCalendarBirthdaysRangeOptions,
  ) => Promise<CalendarStoreFetchResult<readonly BirthdayOccurrence[]>>;
}

/**
 * Creates a frozen, session-scoped `CalendarReadThroughStore` bound to the
 * Workspace's `StoreCoreBundle` and foreground/background API clients.
 */
export function createCalendarReadThroughStore(
  deps: CalendarReadThroughStoreDeps,
): CalendarReadThroughStore {
  const watermarkClock = createMonotonicWatermarkClock(deps.nowMs);
  const birthdayRangeWatermarks = createBirthdayRangeWatermarkTracker();
  const readFetchDeps: CalendarReadFetchDeps = {
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    watermarkClock,
    birthdayRangeWatermarks,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };

  return Object.freeze({
    readCalendars: () => readCalendarsFromStore(readFetchDeps),
    readOccurrencesRange: (options: ReadCalendarOccurrencesRangeOptions) =>
      readOccurrencesRangeFromStore(readFetchDeps, options),
    readBirthdaysRange: (options: ReadCalendarBirthdaysRangeOptions) =>
      readBirthdaysRangeFromStore(readFetchDeps, options),
    readEventDetail: (eventId: string, options?: ReadCalendarEventDetailOptions) =>
      readEventDetailFromStore(readFetchDeps, eventId, options),
    fetchCalendars: (options?: FetchCalendarCalendarsOptions) =>
      fetchCalendarsInStore(readFetchDeps, options),
    fetchBirthdaysRange: (options: FetchCalendarBirthdaysRangeOptions) =>
      fetchBirthdaysRangeInStore(readFetchDeps, options),
  });
}
