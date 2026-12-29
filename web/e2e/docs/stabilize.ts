export const STABLE_DAV_USERNAME = 'maya-fe92b639f7de';
export const STABLE_SHARE_TOKEN = 'nsTcJKFVs0JEgIkV8feNsA';
export const STABLE_STORAGE_ROOT = '/data';

const STABLE_UPTIME_SECONDS = 15;
const STABLE_GOROUTINES = 28;
const STABLE_HEAP_ALLOC_BYTES = 41_300_000;
const STABLE_RSS_BYTES = 49_600_000;
const STABLE_DATABASE_BYTES = 6_200_000;
const STABLE_BACKUPS_BYTES = 12_300;
const STABLE_LOCAL_FREE_BYTES = 23_400_000_000;
const STABLE_LOCAL_TOTAL_BYTES = 994_700_000_000;

/**
 * Returns a copy of `env` with every inherited `OUTPOST_*` variable removed,
 * so a throwaway docs Instance never reads live-Instance settings.
 */
export function sanitizeInstanceEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !key.startsWith('OUTPOST_')) {
      clean[key] = value;
    }
  }
  return clean;
}

interface StorageBackendLike {
  target: string;
  latency_ms: number;
  [key: string]: unknown;
}

export interface SystemOverviewLike {
  status: string;
  version: string;
  database_ok: boolean;
  uptime_seconds: number;
  started_at: string;
  goroutines: number;
  heap_alloc_bytes: number;
  database_bytes: number;
  backups_bytes: number;
  local_storage: {
    available?: boolean;
    free_bytes: number;
    total_bytes: number;
    [key: string]: unknown;
  };
  media_tools: unknown[];
  storage_backends: StorageBackendLike[];
  user_storage: unknown[];
  [key: string]: unknown;
}

/**
 * Stabilizes volatile runtime telemetry on Admin → System overview (uptime,
 * live memory, host disk free space, temp data dir path) while preserving real
 * version, health status, media tool detection, and backend metadata.
 */
export function stabilizeAdminOverview<T extends SystemOverviewLike>(
  overview: T,
  dataDir: string,
  anchorISO: string,
): T {
  const normalizedDataDir = dataDir.replace(/\/+$/, '');
  const startedAt = new Date(Date.parse(anchorISO) - STABLE_UPTIME_SECONDS * 1_000).toISOString();
  return {
    ...overview,
    uptime_seconds: STABLE_UPTIME_SECONDS,
    started_at: startedAt,
    goroutines: STABLE_GOROUTINES,
    heap_alloc_bytes: STABLE_HEAP_ALLOC_BYTES,
    database_bytes: STABLE_DATABASE_BYTES,
    backups_bytes: STABLE_BACKUPS_BYTES,
    local_storage: {
      ...overview.local_storage,
      free_bytes: STABLE_LOCAL_FREE_BYTES,
      total_bytes: STABLE_LOCAL_TOTAL_BYTES,
    },
    storage_backends: overview.storage_backends.map((backend) => ({
      ...backend,
      latency_ms: 0,
      target:
        normalizedDataDir && backend.target.startsWith(normalizedDataDir)
          ? STABLE_STORAGE_ROOT + backend.target.slice(normalizedDataDir.length)
          : backend.target,
    })),
  };
}

export interface SystemReadingLike {
  recorded_at: string;
  interval_seconds: number;
  cpu_percent: number;
  rss_bytes: number;
  heap_alloc_bytes: number;
  goroutines: number;
  database_bytes: number;
  backups_bytes: number;
  local_storage_available: boolean;
  local_free_bytes: number;
  local_total_bytes: number;
  requests_2xx: number;
  requests_3xx: number;
  requests_4xx: number;
  requests_5xx: number;
  requests_other: number;
  requests_per_min: number;
  bytes_in: number;
  bytes_out: number;
  bytes_in_per_min: number;
  bytes_out_per_min: number;
  sync_mail_items: number;
  sync_calendar_items: number;
  sync_contacts_items: number;
  sync_items: number;
  sync_items_per_min: number;
  sync_errors: number;
  [key: string]: unknown;
}

export interface SystemReadingsPayloadLike {
  started_at?: string;
  readings: SystemReadingLike[];
  [key: string]: unknown;
}

/**
 * Stabilizes the Admin → System overview start-up reading so chart heights,
 * Y-axis scales, and the reading timestamp do not drift between runs.
 */
export function stabilizeAdminReadings<T extends SystemReadingsPayloadLike>(
  payload: T,
  anchorISO: string,
): T {
  const first = payload.readings[0];
  if (!first) return payload;
  return {
    ...payload,
    ...(payload.started_at !== undefined ? { started_at: anchorISO } : {}),
    readings: [
      {
        ...first,
        recorded_at: anchorISO,
        interval_seconds: 0,
        cpu_percent: 0,
        rss_bytes: STABLE_RSS_BYTES,
        heap_alloc_bytes: STABLE_HEAP_ALLOC_BYTES,
        goroutines: STABLE_GOROUTINES,
        database_bytes: STABLE_DATABASE_BYTES,
        backups_bytes: STABLE_BACKUPS_BYTES,
        local_storage_available: true,
        local_free_bytes: STABLE_LOCAL_FREE_BYTES,
        local_total_bytes: STABLE_LOCAL_TOTAL_BYTES,
        requests_2xx: 0,
        requests_3xx: 0,
        requests_4xx: 0,
        requests_5xx: 0,
        requests_other: 0,
        requests_per_min: 0,
        bytes_in: 0,
        bytes_out: 0,
        bytes_in_per_min: 0,
        bytes_out_per_min: 0,
        sync_mail_items: 0,
        sync_calendar_items: 0,
        sync_contacts_items: 0,
        sync_items: 0,
        sync_items_per_min: 0,
        sync_errors: 0,
      },
    ],
  };
}

export interface DAVSetupLike {
  username: string;
  server_url: string;
  calendar_home_url: string;
  contacts_home_url: string;
  virtual_calendars: unknown[];
  [key: string]: unknown;
}

/**
 * Replaces the random per-bootstrap DAV handle with a fixed showcase handle
 * while preserving the real origin and URL structure from the live server.
 */
export function stabilizeDAVSetup<T extends DAVSetupLike>(setup: T): T {
  const original = setup.username;
  if (!original || original === STABLE_DAV_USERNAME) return setup;
  const replaceHandle = (value: string) => value.replaceAll(original, STABLE_DAV_USERNAME);
  return {
    ...setup,
    username: STABLE_DAV_USERNAME,
    server_url: replaceHandle(setup.server_url),
    calendar_home_url: replaceHandle(setup.calendar_home_url),
    contacts_home_url: replaceHandle(setup.contacts_home_url),
  };
}

export interface ShareLinkItemLike {
  url?: string;
  [key: string]: unknown;
}

export interface ShareLinksPayloadLike {
  items: ShareLinkItemLike[];
  [key: string]: unknown;
}

/**
 * Replaces the random per-seed Share Link token in active share URLs while
 * preserving the real origin, label, expiration, and access metadata.
 */
export function stabilizeShareLinks<T extends ShareLinksPayloadLike>(payload: T): T {
  return {
    ...payload,
    items: payload.items.map((item) => {
      if (!item.url) return item;
      const stabilizedURL = item.url.replace(/\/s\/[^/?#]+/, `/s/${STABLE_SHARE_TOKEN}`);
      return { ...item, url: stabilizedURL };
    }),
  };
}

/**
 * Computes a deterministic avatar hue (matching Outpost's 12-step 30-degree
 * palette) from stable contact initials rather than random per-seed UUIDv7 IDs.
 */
export function stableAvatarHue(initials: string): number {
  let hash = 0;
  for (const char of initials.trim()) {
    hash = (hash * 31 + char.charCodeAt(0)) | 0;
  }
  return (Math.abs(hash) % 12) * 30;
}
