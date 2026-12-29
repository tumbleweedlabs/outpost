/*
 * Post-upgrade stale-chunk recovery.
 *
 * When a running tab requests a lazily loaded JS or CSS chunk that no longer
 * exists on the server after an Outpost upgrade, reload the page once so the
 * browser fetches the new index.html and asset manifest. A sessionStorage
 * timestamp guard, offline check, unload-guard check, and speculative-preload
 * check prevent reload loops, unexpected "Leave site?" prompts, and surprise
 * reloads on link hover.
 */
import { unloadGuardRegistry } from '../shell/unload-guard';

export const CHUNK_RELOAD_STORAGE_KEY = 'outpost:chunk-reload';
export const DEFAULT_CHUNK_RELOAD_COOLDOWN_MS = 15_000;
const RELOAD_IN_FLIGHT_RESET_MS = 4_000;

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /unable to preload css for/i,
  /loading (?:css )?chunk [\w-]+ failed/i,
  /\bchunkloaderror\b/i,
];

let reloadInFlight = false;
let reloadResetTimer: ReturnType<typeof setTimeout> | undefined;
const reloadStateListeners = new Set<() => void>();

function notifyReloadStateListeners(): void {
  for (const listener of reloadStateListeners) {
    listener();
  }
}

export function subscribeChunkReloadInFlight(listener: () => void): () => void {
  reloadStateListeners.add(listener);
  return () => {
    reloadStateListeners.delete(listener);
  };
}

export class ChunkLoadError extends Error {
  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Chunk load failed: ${detail}`, { cause });
    this.name = 'ChunkLoadError';
  }
}

export interface ChunkReloadOptions {
  storage?: Storage | null;
  reload?: () => void;
  now?: () => number;
  isOnline?: () => boolean;
  isBlocked?: () => boolean;
  isSpeculative?: () => boolean;
  cooldownMs?: number;
}

function defaultSessionStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || typeof window.sessionStorage?.getItem !== 'function') {
      return null;
    }
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function defaultIsOnline(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function defaultIsBlocked(): boolean {
  return unloadGuardRegistry.shouldBlock();
}

function defaultReload(): void {
  if (typeof window !== 'undefined') {
    window.location.reload();
  }
}

function clearReloadResetTimer(): void {
  if (reloadResetTimer !== undefined) {
    clearTimeout(reloadResetTimer);
    reloadResetTimer = undefined;
  }
}

function markReloadInFlight(): void {
  clearReloadResetTimer();
  reloadInFlight = true;
  notifyReloadStateListeners();
  if (typeof setTimeout === 'function') {
    reloadResetTimer = setTimeout(() => {
      reloadInFlight = false;
      reloadResetTimer = undefined;
      notifyReloadStateListeners();
    }, RELOAD_IN_FLIGHT_RESET_MS);
  }
}

function matchesChunkError(error: unknown, depth = 0): boolean {
  if (error == null || depth > 2) return false;
  if (error instanceof ChunkLoadError) return true;
  if (typeof error === 'string') {
    return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(error));
  }
  if (typeof error === 'object') {
    const record = error as { name?: unknown; message?: unknown; cause?: unknown };
    if (typeof record.name === 'string' && record.name === 'ChunkLoadError') {
      return true;
    }
    if (
      typeof record.message === 'string' &&
      CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(record.message as string))
    ) {
      return true;
    }
    if (record.cause !== undefined && record.cause !== error) {
      return matchesChunkError(record.cause, depth + 1);
    }
  }
  return false;
}

export function isChunkLoadError(error: unknown): boolean {
  return matchesChunkError(error, 0);
}

/**
 * Wraps browser dynamic-import failures in ChunkLoadError so TanStack Router's
 * built-in lazyRouteComponent fallback does not bypass our offline, unload-guard,
 * and one-shot cooldown checks with a second reload.
 */
export function wrapChunkLoadError(error: unknown): unknown {
  if (error instanceof ChunkLoadError) return error;
  if (isChunkLoadError(error)) return new ChunkLoadError(error);
  return error;
}

export function isChunkReloadInFlight(): boolean {
  return reloadInFlight;
}

/**
 * Triggers a one-shot page reload when a stale chunk fails to load.
 * Returns true if a reload was initiated, or false if suppressed (offline,
 * unload guard active, speculative hover preload, already reloaded within the
 * cooldown window, or sessionStorage unavailable).
 */
export function tryChunkReload(options: ChunkReloadOptions = {}): boolean {
  const isOnline = options.isOnline ?? defaultIsOnline;
  if (!isOnline()) return false;

  const isBlocked = options.isBlocked ?? defaultIsBlocked;
  if (isBlocked()) return false;

  if (options.isSpeculative?.()) return false;

  const storage = options.storage !== undefined ? options.storage : defaultSessionStorage();
  if (!storage) return false;

  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? DEFAULT_CHUNK_RELOAD_COOLDOWN_MS;
  const currentTime = now();

  let previousRaw: string | null;
  try {
    previousRaw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
  } catch {
    return false;
  }

  if (previousRaw !== null) {
    const previousTime = Number(previousRaw);
    if (Number.isFinite(previousTime) && currentTime - previousTime < cooldownMs) {
      return false;
    }
  }

  try {
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(currentTime));
  } catch {
    return false;
  }

  markReloadInFlight();
  const reload = options.reload ?? defaultReload;
  reload();
  return true;
}

export function clearChunkReloadGuard(storage?: Storage | null): void {
  clearReloadResetTimer();
  if (reloadInFlight) {
    reloadInFlight = false;
    notifyReloadStateListeners();
  }
  const target = storage !== undefined ? storage : defaultSessionStorage();
  if (!target) return;
  try {
    target.removeItem(CHUNK_RELOAD_STORAGE_KEY);
  } catch {
    // Ignore storage-blocked errors.
  }
}

export function handleVitePreloadError(event: Event, options: ChunkReloadOptions = {}): boolean {
  if (reloadInFlight) {
    event.preventDefault();
    return true;
  }
  const reloaded = tryChunkReload(options);
  if (reloaded) {
    event.preventDefault();
  }
  return reloaded;
}

export function installChunkReloadHandler(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined = typeof window ===
  'undefined'
    ? undefined
    : window,
  options: ChunkReloadOptions = {},
): () => void {
  if (!target) return () => {};
  const listener = (event: Event) => {
    handleVitePreloadError(event, options);
  };
  target.addEventListener('vite:preloadError', listener);
  return () => {
    target.removeEventListener('vite:preloadError', listener);
  };
}
