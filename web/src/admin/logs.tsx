import { Copy, Pause, Play } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SelectField } from '../account/controls';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { ConnectionStatus } from '../realtime/events';
import { startAdminEventStream, type AdminLogEntry } from './events';
import './logs.css';

const MAX_LOG_ENTRIES = 1000;
const BASE_SUBSYSTEMS = [
  'auth',
  'backup',
  'db',
  'drive',
  'http',
  'jobs',
  'mail',
  'sse',
  'sync',
  'system',
] as const;

function mergeLogEntries(existing: AdminLogEntry[], incoming: AdminLogEntry[]): AdminLogEntry[] {
  if (incoming.length === 0) return existing;
  if (incoming.length === 1) {
    const entry = incoming[0]!;
    if (existing.length === 0) return [entry];
    const last = existing[existing.length - 1]!;
    if (entry.seq > last.seq) {
      const next = [...existing, entry];
      return next.length > MAX_LOG_ENTRIES ? next.slice(next.length - MAX_LOG_ENTRIES) : next;
    }
  }
  const bySeq = new Map<number, AdminLogEntry>();
  for (const entry of existing) bySeq.set(entry.seq, entry);
  for (const entry of incoming) bySeq.set(entry.seq, entry);
  const merged = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
  return merged.length > MAX_LOG_ENTRIES ? merged.slice(merged.length - MAX_LOG_ENTRIES) : merged;
}

function formatLogTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toTimeString().slice(0, 8);
}

function formatLogAttrs(attrs?: Record<string, string>): string {
  if (!attrs) return '';
  const keys = Object.keys(attrs).sort();
  if (keys.length === 0) return '';
  return keys
    .map((key) => {
      const value = attrs[key] ?? '';
      return /\s/.test(value) ? `${key}=${JSON.stringify(value)}` : `${key}=${value}`;
    })
    .join(' ');
}

function formatLogText(entry: AdminLogEntry): string {
  const attrText = formatLogAttrs(entry.attrs);
  const detail = attrText ? `${entry.message} ${attrText}` : entry.message;
  return `${entry.time} ${entry.level.toUpperCase()} [${entry.subsystem}] ${detail}`;
}

function isAdminLogEntry(value: unknown): value is AdminLogEntry {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.seq === 'number' &&
    typeof obj.time === 'string' &&
    typeof obj.level === 'string' &&
    typeof obj.subsystem === 'string' &&
    typeof obj.message === 'string'
  );
}

/**
 * The server's recent log lines. The page listens for new lines only while it
 * is open: leaving it closes the stream.
 */
export function AdminLogs() {
  const [logs, setLogs] = useState<AdminLogEntry[]>([]);
  const [knownSubsystems, setKnownSubsystems] = useState<string[]>([]);
  const [logsLoading, setLogsLoading] = useState(true);
  const [logsError, setLogsError] = useState('');
  const [streamStatus, setStreamStatus] = useState<ConnectionStatus>('connecting');
  const [levelFilter, setLevelFilter] = useState<'all' | AdminLogEntry['level']>('all');
  const [subsystemFilter, setSubsystemFilter] = useState<string>('all');
  const [paused, setPaused] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const [logStatus, setLogStatus] = useState('');

  const pausedRef = useRef(false);
  const pendingLogsRef = useRef<AdminLogEntry[]>([]);
  const replaceOnResumeRef = useRef(false);
  const liveSinceOpenRef = useRef<AdminLogEntry[]>([]);
  const streamGenerationRef = useRef(0);
  const lastStatusRef = useRef('');
  const viewportRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const announceStatus = useCallback((message: string) => {
    let next = message;
    if (next === lastStatusRef.current) next += ' ';
    lastStatusRef.current = next;
    setLogStatus(next);
  }, []);

  const loadLogSnapshot = useCallback(
    async (signal: AbortSignal | undefined, replace: boolean, generation: number) => {
      try {
        const data = requireData(
          await apiClient.GET('/api/v1/admin/system/logs', {
            params: { query: { limit: MAX_LOG_ENTRIES } },
            signal,
          }),
        );
        if (signal?.aborted || generation !== streamGenerationRef.current) return;
        setLogsError('');
        setKnownSubsystems((prev) => Array.from(new Set([...prev, ...data.subsystems])).sort());
        const combined = mergeLogEntries(data.entries, liveSinceOpenRef.current);
        if (pausedRef.current) {
          if (replace) {
            pendingLogsRef.current = combined;
            replaceOnResumeRef.current = true;
          } else {
            pendingLogsRef.current = mergeLogEntries(pendingLogsRef.current, combined);
          }
          setQueuedCount(pendingLogsRef.current.length);
        } else if (replace) {
          setLogs(combined);
        } else {
          setLogs((prev) => mergeLogEntries(prev, combined));
        }
      } catch (error) {
        if (signal?.aborted) return;
        setLogsError(error instanceof Error ? error.message : 'Could not load the log.');
      } finally {
        if (!signal?.aborted) setLogsLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    let loadedOnce = false;

    const stopStream = startAdminEventStream({
      status(next) {
        setStreamStatus(next);
        if (!loadedOnce && (next === 'reconnecting' || next === 'closed')) {
          loadedOnce = true;
          void loadLogSnapshot(controller.signal, false, streamGenerationRef.current);
        }
      },
      opened(reconnected) {
        loadedOnce = true;
        streamGenerationRef.current += 1;
        liveSinceOpenRef.current = [];
        // Fetch after the stream is open so nothing emitted between snapshot
        // and subscription is missed; replace on reconnect so a server restart
        // resetting seq back to 1 never interleaves with pre-restart lines.
        void loadLogSnapshot(controller.signal, reconnected, streamGenerationRef.current);
      },
      event(event) {
        if (event.event !== 'log.entry') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!isAdminLogEntry(parsed)) return;
        liveSinceOpenRef.current = mergeLogEntries(liveSinceOpenRef.current, [parsed]);
        setKnownSubsystems((prev) =>
          prev.includes(parsed.subsystem) ? prev : [...prev, parsed.subsystem].sort(),
        );
        if (pausedRef.current) {
          pendingLogsRef.current = mergeLogEntries(pendingLogsRef.current, [parsed]);
          setQueuedCount(pendingLogsRef.current.length);
          return;
        }
        setLogs((prev) => mergeLogEntries(prev, [parsed]));
      },
      ended() {
        setStreamStatus('closed');
      },
    });

    return () => {
      controller.abort();
      stopStream();
    };
  }, [loadLogSnapshot]);

  const subsystemOptions = useMemo(() => {
    const all = new Set<string>(BASE_SUBSYSTEMS);
    for (const sub of knownSubsystems) all.add(sub);
    for (const entry of logs) all.add(entry.subsystem);
    return Array.from(all).sort();
  }, [knownSubsystems, logs]);

  const visibleLogs = useMemo(
    () =>
      logs.filter(
        (entry) =>
          (levelFilter === 'all' || entry.level === levelFilter) &&
          (subsystemFilter === 'all' || entry.subsystem === subsystemFilter),
      ),
    [logs, levelFilter, subsystemFilter],
  );

  useEffect(() => {
    const el = viewportRef.current;
    if (!el || paused || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [visibleLogs, paused]);

  function handleViewportScroll() {
    const el = viewportRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
  }

  function togglePause() {
    if (pausedRef.current) {
      pausedRef.current = false;
      setPaused(false);
      const pending = pendingLogsRef.current;
      const shouldReplace = replaceOnResumeRef.current;
      pendingLogsRef.current = [];
      replaceOnResumeRef.current = false;
      setQueuedCount(0);
      if (shouldReplace) {
        setLogs(pending);
      } else if (pending.length > 0) {
        setLogs((prev) => mergeLogEntries(prev, pending));
      }
      announceStatus('Log resumed.');
    } else {
      pausedRef.current = true;
      setPaused(true);
      announceStatus('Log paused.');
    }
  }

  async function copyLogs() {
    if (visibleLogs.length === 0) {
      announceStatus('No log lines to copy.');
      return;
    }
    const text = visibleLogs.map(formatLogText).join('\n');
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      announceStatus(
        `Copied ${visibleLogs.length} log ${visibleLogs.length === 1 ? 'line' : 'lines'}.`,
      );
    } catch {
      announceStatus('Could not copy to the clipboard.');
    }
  }

  const badge = useMemo(() => {
    if (paused) {
      return {
        tone: 'warn' as const,
        label: queuedCount > 0 ? `Paused · ${queuedCount} new` : 'Paused',
      };
    }
    if (streamStatus === 'connected') return { tone: 'ok' as const, label: 'Live' };
    if (streamStatus === 'closed') return { tone: 'err' as const, label: 'Disconnected' };
    return {
      tone: 'warn' as const,
      label: streamStatus === 'reconnecting' ? 'Reconnecting…' : 'Connecting…',
    };
  }, [paused, queuedCount, streamStatus]);

  return (
    <div className="admin-logs" data-testid="admin-logs">
      <section className="admin-logs-panel" aria-labelledby="logs-title">
        <div className="admin-logs-header">
          <div className="admin-logs-heading">
            <h2 id="logs-title">Logs</h2>
            <span
              className="admin-logs-badge"
              data-tone={badge.tone}
              data-testid="logs-stream-badge"
            >
              {badge.label}
            </span>
          </div>
          <span className="muted">The last 1,000 lines, with private details removed</span>
        </div>

        <div className="admin-logs-controls">
          <SelectField
            label="Level"
            name="log_level"
            value={levelFilter}
            onChange={(event) =>
              setLevelFilter(event.currentTarget.value as 'all' | AdminLogEntry['level'])
            }
          >
            <option value="all">All levels</option>
            <option value="error">Errors</option>
            <option value="warn">Warnings</option>
            <option value="info">Info</option>
            <option value="debug">Debug</option>
          </SelectField>
          <SelectField
            label="Part of Outpost"
            name="log_subsystem"
            value={subsystemFilter}
            onChange={(event) => setSubsystemFilter(event.currentTarget.value)}
          >
            <option value="all">Everything</option>
            {subsystemOptions.map((sub) => (
              <option key={sub} value={sub}>
                {sub}
              </option>
            ))}
          </SelectField>
          <div className="admin-logs-actions">
            <button
              type="button"
              className="secondary-button"
              aria-pressed={paused}
              onClick={togglePause}
            >
              {paused ? (
                <>
                  <Play size={14} aria-hidden="true" /> Resume
                </>
              ) : (
                <>
                  <Pause size={14} aria-hidden="true" /> Pause
                </>
              )}
            </button>
            <button type="button" className="secondary-button" onClick={() => void copyLogs()}>
              <Copy size={14} aria-hidden="true" /> Copy lines
            </button>
          </div>
        </div>

        {logsError && (
          <p className="admin-logs-error" role="alert">
            {logsError}
          </p>
        )}

        <div
          ref={viewportRef}
          className="admin-logs-viewport"
          role="region"
          aria-labelledby="logs-title"
          data-testid="logs-viewport"
          onScroll={handleViewportScroll}
        >
          {logsLoading && visibleLogs.length === 0 ? (
            <p className="muted">Loading recent log lines…</p>
          ) : visibleLogs.length === 0 ? (
            <p className="muted">No log lines match these filters.</p>
          ) : (
            <ol className="admin-logs-list">
              {visibleLogs.map((entry) => {
                const attrText = formatLogAttrs(entry.attrs);
                return (
                  <li key={entry.seq} className="admin-logs-entry">
                    <time className="admin-logs-time" dateTime={entry.time} title={entry.time}>
                      {formatLogTime(entry.time)}
                    </time>
                    <span className="admin-logs-level" data-level={entry.level}>
                      {entry.level}
                    </span>
                    <span className="admin-logs-subsystem">[{entry.subsystem}]</span>
                    <span className="admin-logs-message">
                      {entry.message}
                      {attrText && <span className="admin-logs-attrs"> {attrText}</span>}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        <p role="status" className={logStatus ? 'muted' : 'sr-only'}>
          {logStatus}
        </p>
      </section>
    </div>
  );
}
