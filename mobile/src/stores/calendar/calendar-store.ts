import type { OutpostApiClient } from '@outpost/api-client';

import type { CapabilitySource } from '../../auth/capabilities';
import type {
  BirthdayOccurrence,
  CalendarEventDocument,
  CalendarEventResource,
  CalendarOccurrencesRangeResult,
  CalendarResource,
} from '../../calendar-primitives/types';
import type { AppPreferencesSnapshot } from '../../core/runtime/app-stores';
import type { StoreCoreBundle } from '../core/index';
import type { StoreSyncReconcileDelegate } from '../core/reconcile-coordinator';
import type { FenceToken } from '../core/tombstone-fence';
import {
  prefetchCalendarBackgroundInStore,
  warmCalendarReminderPushInStore,
  type CalendarBackgroundPrefetchOptions,
  type CalendarBackgroundPrefetchResult,
  type CalendarPrefetchDeps,
  type WarmCalendarReminderPushOptions,
  type WarmCalendarReminderPushResult,
} from './calendar-prefetch';
import {
  createCalendarSyncReconcileDelegate,
  evictCalendarCalendarsInStore,
  evictCalendarEventsInStore,
  ingestCalendarSearchHitsInStore,
  upsertCachedEventDocumentsInStore,
  upsertCachedOccurrencesInStore,
  type CalendarOnlineSearchHitInput,
  type CalendarProjectionsReconcileDeps,
  type EvictCalendarCalendarsOptions,
  type EvictCalendarCalendarsResult,
  type EvictCalendarEventsOptions,
  type EvictCalendarEventsResult,
  type IngestCalendarSearchHitsOptions,
  type IngestCalendarSearchHitsResult,
  type UpsertCachedEventDocumentsOptions,
  type UpsertCachedEventDocumentsResult,
  type UpsertCachedOccurrencesOptions,
  type UpsertCachedOccurrencesResult,
} from './calendar-projections-reconcile';
import {
  fetchBirthdaysRangeInStore,
  fetchCalendarsInStore,
  fetchEventDetailInStore,
  fetchOccurrencesRangeInStore,
  readBirthdaysRangeFromStore,
  readCalendarsFromStore,
  readEventDetailFromStore,
  readOccurrencesRangeFromStore,
  type FetchCalendarBirthdaysRangeOptions,
  type FetchCalendarCalendarsOptions,
  type FetchCalendarEventDetailOptions,
  type FetchCalendarOccurrencesRangeOptions,
  type ReadCalendarBirthdaysRangeOptions,
  type ReadCalendarEventDetailOptions,
  type ReadCalendarOccurrencesRangeOptions,
} from './calendar-read-fetch';
import {
  createBirthdayRangeWatermarkTracker,
  createMonotonicWatermarkClock,
  createOccurrenceSweepWatermarkTracker,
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
  readonly fetchOccurrencesRange: (
    options: FetchCalendarOccurrencesRangeOptions,
  ) => Promise<CalendarStoreFetchResult<CalendarOccurrencesRangeResult>>;
  readonly fetchBirthdaysRange: (
    options: FetchCalendarBirthdaysRangeOptions,
  ) => Promise<CalendarStoreFetchResult<readonly BirthdayOccurrence[]>>;
  readonly fetchEventDetail: (
    eventId: string,
    options?: FetchCalendarEventDetailOptions,
  ) => Promise<CalendarStoreFetchResult<CalendarEventDocument>>;

  // Tombstone fence & rebuild-generation helpers (for pre-request capture, e.g. Unified Search online hydration)
  readonly captureFenceToken: () => FenceToken;
  readonly captureGeneration: () => number;

  // Local write & eviction projections
  readonly upsertCachedEventDocuments: (
    docs: readonly CalendarEventDocument[],
    options?: UpsertCachedEventDocumentsOptions,
  ) => Promise<UpsertCachedEventDocumentsResult>;
  readonly upsertCachedOccurrences: (
    occurrences: readonly CalendarEventResource[],
    options?: UpsertCachedOccurrencesOptions,
  ) => Promise<UpsertCachedOccurrencesResult>;
  readonly evictEvents: (
    eventIds: readonly string[],
    options?: EvictCalendarEventsOptions,
  ) => Promise<EvictCalendarEventsResult>;
  readonly evictCalendars: (
    calendarIds: readonly string[],
    options?: EvictCalendarCalendarsOptions,
  ) => Promise<EvictCalendarCalendarsResult>;

  // Online Unified Search hit ingestion (INSERT OR IGNORE + event/calendar fence check)
  readonly ingestSearchHits: (
    hits: readonly CalendarOnlineSearchHitInput[],
    options: IngestCalendarSearchHitsOptions,
  ) => Promise<IngestCalendarSearchHitsResult>;

  // Calendar sync-reconciliation delegate (`SyncReconcileStoreDelegates['calendar']`)
  readonly reconcileSyncChanges: StoreSyncReconcileDelegate;

  // Background prefetch & visible-push reminder warmups
  readonly prefetchBackground: (
    options?: CalendarBackgroundPrefetchOptions,
  ) => Promise<CalendarBackgroundPrefetchResult>;
  readonly warmReminderPush: (
    options: WarmCalendarReminderPushOptions,
  ) => Promise<WarmCalendarReminderPushResult>;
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
  const occurrenceSweepWatermarks = createOccurrenceSweepWatermarkTracker();
  const readFetchDeps: CalendarReadFetchDeps = {
    core: deps.core,
    apiClient: deps.apiClient,
    backgroundApiClient: deps.backgroundApiClient,
    watermarkClock,
    birthdayRangeWatermarks,
    occurrenceSweepWatermarks,
    ...(deps.getCapabilities ? { getCapabilities: deps.getCapabilities } : {}),
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };

  const projectionDeps: CalendarProjectionsReconcileDeps = {
    core: deps.core,
    watermarkClock,
    occurrenceSweepWatermarks,
    ...(deps.onBackgroundError ? { onBackgroundError: deps.onBackgroundError } : {}),
  };

  const prefetchDeps: CalendarPrefetchDeps = {
    ...readFetchDeps,
    ...(deps.getPreferences ? { getPreferences: deps.getPreferences } : {}),
    ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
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
    fetchOccurrencesRange: (options: FetchCalendarOccurrencesRangeOptions) =>
      fetchOccurrencesRangeInStore(readFetchDeps, options),
    fetchBirthdaysRange: (options: FetchCalendarBirthdaysRangeOptions) =>
      fetchBirthdaysRangeInStore(readFetchDeps, options),
    fetchEventDetail: (eventId: string, options?: FetchCalendarEventDetailOptions) =>
      fetchEventDetailInStore(readFetchDeps, eventId, options),
    captureFenceToken: () => deps.core.fences.captureFetchToken(),
    captureGeneration: () => deps.core.queue.captureGeneration(),
    upsertCachedEventDocuments: (
      docs: readonly CalendarEventDocument[],
      options?: UpsertCachedEventDocumentsOptions,
    ) => upsertCachedEventDocumentsInStore(projectionDeps, docs, options),
    upsertCachedOccurrences: (
      occurrences: readonly CalendarEventResource[],
      options?: UpsertCachedOccurrencesOptions,
    ) => upsertCachedOccurrencesInStore(projectionDeps, occurrences, options),
    evictEvents: (eventIds: readonly string[], options?: EvictCalendarEventsOptions) =>
      evictCalendarEventsInStore(projectionDeps, eventIds, options),
    evictCalendars: (calendarIds: readonly string[], options?: EvictCalendarCalendarsOptions) =>
      evictCalendarCalendarsInStore(projectionDeps, calendarIds, options),
    ingestSearchHits: (
      hits: readonly CalendarOnlineSearchHitInput[],
      options: IngestCalendarSearchHitsOptions,
    ) => ingestCalendarSearchHitsInStore(projectionDeps, hits, options),
    reconcileSyncChanges: createCalendarSyncReconcileDelegate(),
    prefetchBackground: (options?: CalendarBackgroundPrefetchOptions) =>
      prefetchCalendarBackgroundInStore(prefetchDeps, options),
    warmReminderPush: (options: WarmCalendarReminderPushOptions) =>
      warmCalendarReminderPushInStore(prefetchDeps, options),
  });
}
