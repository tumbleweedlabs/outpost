import { AlertTriangle, CheckCircle2, Copy, Info, Pause, Play, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SelectField } from '../account/controls';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { ConnectionStatus } from '../realtime/events';
import { startAdminEventStream, type AdminLogEntry } from './events';
import './system.css';

interface ChartSeries {
  id: string;
  title: string;
  current: string;
  summary: string;
  description: string;
  points: number[];
}

const MAX_LOG_ENTRIES = 1000;
const BASE_SUBSYSTEMS = ['auth', 'backup', 'db', 'drive', 'http', 'jobs', 'mail', 'sse', 'sync', 'system'] as const;

const CHARTS: ChartSeries[] = [
  {
    id: 'cpu-memory',
    title: 'Processor & memory',
    current: '14% CPU · 48 MiB RSS',
    summary: 'Peak 31% CPU · 52 MiB RSS over 24h',
    description: '24-hour processor and memory trend peaking at 31 percent CPU and 52 MiB RSS, currently 14 percent CPU and 48 MiB RSS.',
    points: [12, 14, 13, 11, 10, 11, 15, 24, 31, 22, 18, 16, 15, 19, 25, 20, 17, 16, 14, 15, 13, 14, 15, 14],
  },
  {
    id: 'requests-errors',
    title: 'Requests & errors',
    current: '42 req/min · 0.2% 5xx',
    summary: '58,420 requests · 14 errors (24h)',
    description: '24-hour HTTP request rate totaling 58,420 requests with 14 server errors, currently 42 requests per minute.',
    points: [18, 15, 12, 10, 14, 22, 35, 58, 64, 52, 48, 55, 61, 59, 47, 44, 50, 46, 39, 41, 38, 40, 44, 42],
  },
  {
    id: 'bandwidth',
    title: 'Bandwidth',
    current: '1.8 MiB/min in · 3.4 MiB/min out',
    summary: '1.9 GiB in · 3.7 GiB out (24h)',
    description: '24-hour network throughput totaling 1.9 GiB received and 3.7 GiB sent.',
    points: [10, 8, 9, 12, 14, 18, 28, 42, 39, 31, 29, 36, 48, 52, 38, 30, 26, 33, 29, 24, 21, 25, 27, 23],
  },
  {
    id: 'sync-throughput',
    title: 'Background sync activity',
    current: '18 items/min',
    summary: 'Mail, CalDAV & CardDAV workers',
    description: '24-hour background sync throughput across mail, calendar, and contacts workers, currently 18 items per minute.',
    points: [20, 16, 14, 12, 13, 19, 32, 45, 38, 28, 24, 22, 26, 30, 29, 25, 21, 19, 23, 20, 17, 19, 18, 18],
  },
];

const MEDIA_TOOLS = [
  { name: 'ffmpeg', status: 'found' as const, detail: 'Video and audio thumbnails active' },
  { name: 'libvips', status: 'found' as const, detail: 'Image thumbnails and resizing active' },
  { name: 'poppler', status: 'missing' as const, detail: 'Not found on PATH — PDF previews unavailable' },
];

const STORAGE_BACKENDS = [
  { name: 'Local default', target: '/var/lib/outpost/storage', status: 'reachable' as const, detail: 'Writable · 1.2 ms check' },
  { name: 'S3 archive', target: 'https://s3.example.internal/outpost', status: 'unreachable' as const, detail: 'Connection timed out (sample error state)' },
];

const USER_STORAGE = [
  { user: 'Alex Rivera', total: '18.4 GiB', files: '6.2 GiB', photos: '7.1 GiB', music: '1.4 GiB', videos: '2.9 GiB', notes: '42 MiB', other: '410 MiB', trash: '348 MiB' },
  { user: 'Samira Patel', total: '9.1 GiB', files: '4.0 GiB', photos: '3.3 GiB', music: '520 MiB', videos: '890 MiB', notes: '18 MiB', other: '215 MiB', trash: '175 MiB' },
  { user: 'Jordan Lee', total: '3.6 GiB', files: '1.9 GiB', photos: '1.1 GiB', music: '120 MiB', videos: '310 MiB', notes: '12 MiB', other: '95 MiB', trash: '64 MiB' },
];

function buildSparklinePath(points: number[], width: number, height: number, pad: number) {
  if (points.length === 0) return { line: '', area: '' };
  const max = Math.max(...points, 1);
  const min = Math.min(...points, 0);
  const span = Math.max(max - min, 1);
  const step = (width - pad * 2) / Math.max(points.length - 1, 1);
  const coords = points.map((value, index) => {
    const x = pad + index * step;
    const y = height - pad - ((value - min) / span) * (height - pad * 2);
    return [x, y] as const;
  });
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  const line = coords.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${last[0].toFixed(1)},${(height - pad).toFixed(1)} L${first[0].toFixed(1)},${(height - pad).toFixed(1)} Z`;
  return { line, area };
}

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
  return typeof obj.seq === 'number'
    && typeof obj.time === 'string'
    && typeof obj.level === 'string'
    && typeof obj.subsystem === 'string'
    && typeof obj.message === 'string';
}

export function AdminSystem({ userID: _userID }: { userID: string }) {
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
    if (next === lastStatusRef.current) next += '\u00A0';
    lastStatusRef.current = next;
    setLogStatus(next);
  }, []);

  const loadLogSnapshot = useCallback(async (signal: AbortSignal | undefined, replace: boolean, generation: number) => {
    try {
      const data = requireData(await apiClient.GET('/api/v1/admin/system/logs', {
        params: { query: { limit: MAX_LOG_ENTRIES } },
        signal,
      }));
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
      setLogsError(error instanceof Error ? error.message : 'Could not load the log tail.');
    } finally {
      if (!signal?.aborted) setLogsLoading(false);
    }
  }, []);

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
        setKnownSubsystems((prev) => (prev.includes(parsed.subsystem) ? prev : [...prev, parsed.subsystem].sort()));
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
    () => logs.filter((entry) =>
      (levelFilter === 'all' || entry.level === levelFilter)
      && (subsystemFilter === 'all' || entry.subsystem === subsystemFilter)),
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
      announceStatus('Log tail resumed.');
    } else {
      pausedRef.current = true;
      setPaused(true);
      announceStatus('Log tail paused.');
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
      announceStatus(`Copied ${visibleLogs.length} log ${visibleLogs.length === 1 ? 'line' : 'lines'}.`);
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
    if (streamStatus === 'connected') return { tone: 'ok' as const, label: 'Streaming' };
    if (streamStatus === 'closed') return { tone: 'err' as const, label: 'Disconnected' };
    return { tone: 'warn' as const, label: streamStatus === 'reconnecting' ? 'Reconnecting…' : 'Connecting…' };
  }, [paused, queuedCount, streamStatus]);

  return (
    <div className="admin-system" data-testid="admin-system">
      <section className="admin-system-panel" aria-labelledby="system-overview-title">
        <div className="admin-system-header">
          <div className="admin-system-heading">
            <h2 id="system-overview-title">System overview</h2>
            <span className="admin-system-badge" data-tone="ok">
              <CheckCircle2 size={14} aria-hidden="true" /> Healthy
            </span>
            <span className="admin-system-badge">v1.0.0-dev</span>
          </div>
          <span className="admin-system-badge">Placeholder data</span>
        </div>

        <p className="admin-system-notice" role="note">
          <Info size={16} aria-hidden="true" />
          <span>
            Monitoring keeps 24 hours of totals in memory only and starts empty after a restart. No per-User traffic or
            file names are stored. Sample readings are shown while live telemetry is being built.
          </span>
        </p>

        <div className="admin-system-cards">
          <article className="admin-system-card" aria-labelledby="system-runtime-title">
            <h3 id="system-runtime-title">Instance runtime</h3>
            <dl className="admin-system-metrics">
              <div><dt>Status</dt><dd>Healthy</dd></div>
              <div><dt>Uptime</dt><dd>4d 12h 18m</dd></div>
              <div><dt>Processor</dt><dd>14%</dd></div>
              <div><dt>Memory (RSS / heap)</dt><dd>48 MiB / 21 MiB</dd></div>
              <div><dt>Goroutines</dt><dd>64</dd></div>
            </dl>
          </article>

          <article className="admin-system-card" aria-labelledby="system-disk-title">
            <h3 id="system-disk-title">Database &amp; local disk</h3>
            <dl className="admin-system-metrics">
              <div><dt>SQLite database</dt><dd>142 MiB</dd></div>
              <div><dt>Backups folder</dt><dd>318 MiB</dd></div>
              <div><dt>Local storage free</dt><dd>64.2 GiB of 120 GiB</dd></div>
              <div><dt>Latest backup</dt><dd>Succeeded · 3h ago</dd></div>
            </dl>
          </article>

          <article className="admin-system-card" aria-labelledby="system-media-title">
            <h3 id="system-media-title">Media tools</h3>
            <ul className="admin-system-status-list">
              {MEDIA_TOOLS.map((tool) => (
                <li key={tool.name} className="admin-system-status-row">
                  <div className="admin-system-status-meta">
                    <strong>{tool.name}</strong>
                    <small>{tool.detail}</small>
                  </div>
                  <span className="admin-system-badge" data-tone={tool.status === 'found' ? 'ok' : 'warn'}>
                    {tool.status === 'found'
                      ? <><CheckCircle2 size={13} aria-hidden="true" /> Found</>
                      : <><AlertTriangle size={13} aria-hidden="true" /> Missing</>}
                  </span>
                </li>
              ))}
            </ul>
          </article>

          <article className="admin-system-card" aria-labelledby="system-backends-title">
            <h3 id="system-backends-title">Storage Backends</h3>
            <ul className="admin-system-status-list">
              {STORAGE_BACKENDS.map((backend) => (
                <li key={backend.name} className="admin-system-status-row">
                  <div className="admin-system-status-meta">
                    <strong>{backend.name}</strong>
                    <small>{backend.target}</small>
                    <small>{backend.detail}</small>
                  </div>
                  <span className="admin-system-badge" data-tone={backend.status === 'reachable' ? 'ok' : 'err'}>
                    {backend.status === 'reachable'
                      ? <><CheckCircle2 size={13} aria-hidden="true" /> Reachable</>
                      : <><XCircle size={13} aria-hidden="true" /> Unreachable</>}
                  </span>
                </li>
              ))}
            </ul>
          </article>
        </div>
      </section>

      <section className="admin-system-panel" aria-labelledby="system-charts-title" data-testid="admin-system-charts">
        <div className="admin-system-header">
          <h2 id="system-charts-title">Last 24 hours</h2>
          <span className="muted">1-minute samples · live updates over Admin stream</span>
        </div>
        <div className="admin-system-charts">
          {CHARTS.map((chart) => {
            const { line, area } = buildSparklinePath(chart.points, 320, 88, 6);
            return (
              <figure key={chart.id} className="admin-system-chart-card">
                <div className="admin-system-chart-header">
                  <figcaption>{chart.title}</figcaption>
                  <span className="admin-system-chart-value">{chart.current}</span>
                </div>
                <svg
                  className="admin-system-chart-svg"
                  viewBox="0 0 320 88"
                  preserveAspectRatio="none"
                  role="img"
                  aria-label={chart.description}
                >
                  <path d={area} fill="var(--accent-soft)" />
                  <path d={line} fill="none" stroke="var(--accent)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
                </svg>
                <div className="admin-system-chart-axis">
                  <span>-24h</span>
                  <span>{chart.summary}</span>
                  <span>Now</span>
                </div>
              </figure>
            );
          })}
        </div>
      </section>

      <section className="admin-system-panel" aria-labelledby="system-user-storage-title">
        <div className="admin-system-header">
          <h2 id="system-user-storage-title">Storage by User</h2>
          <span className="muted">Category totals only — never file names</span>
        </div>
        <div
          className="admin-system-table-wrap"
          tabIndex={0}
          role="region"
          aria-labelledby="system-user-storage-title"
        >
          <table className="admin-system-table">
            <caption>Per-User storage totals by category</caption>
            <thead>
              <tr>
                <th scope="col">User</th>
                <th scope="col">Total</th>
                <th scope="col">Files</th>
                <th scope="col">Photos</th>
                <th scope="col">Music</th>
                <th scope="col">Videos</th>
                <th scope="col">Notes</th>
                <th scope="col">Other</th>
                <th scope="col">Trash</th>
              </tr>
            </thead>
            <tbody>
              {USER_STORAGE.map((row) => (
                <tr key={row.user}>
                  <th scope="row">{row.user}</th>
                  <td data-label="Total">{row.total}</td>
                  <td data-label="Files">{row.files}</td>
                  <td data-label="Photos">{row.photos}</td>
                  <td data-label="Music">{row.music}</td>
                  <td data-label="Videos">{row.videos}</td>
                  <td data-label="Notes">{row.notes}</td>
                  <td data-label="Other">{row.other}</td>
                  <td data-label="Trash">{row.trash}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="admin-system-panel" aria-labelledby="system-logs-title" data-testid="admin-system-logs">
        <div className="admin-system-header">
          <div className="admin-system-heading">
            <h2 id="system-logs-title">Live log tail</h2>
            <span className="admin-system-badge" data-tone={badge.tone} data-testid="system-log-stream-badge">
              {badge.label}
            </span>
          </div>
          <span className="muted">Last 1,000 redacted entries in memory</span>
        </div>

        <div className="admin-system-log-controls">
          <SelectField
            label="Level"
            name="log_level"
            value={levelFilter}
            onChange={(event) => setLevelFilter(event.currentTarget.value as 'all' | AdminLogEntry['level'])}
          >
            <option value="all">All levels</option>
            <option value="error">Error</option>
            <option value="warn">Warn</option>
            <option value="info">Info</option>
            <option value="debug">Debug</option>
          </SelectField>
          <SelectField
            label="Subsystem"
            name="log_subsystem"
            value={subsystemFilter}
            onChange={(event) => setSubsystemFilter(event.currentTarget.value)}
          >
            <option value="all">All subsystems</option>
            {subsystemOptions.map((sub) => (
              <option key={sub} value={sub}>{sub}</option>
            ))}
          </SelectField>
          <div className="admin-system-log-actions">
            <button
              type="button"
              className="secondary-button"
              aria-pressed={paused}
              onClick={togglePause}
            >
              {paused ? <><Play size={14} aria-hidden="true" /> Resume</> : <><Pause size={14} aria-hidden="true" /> Pause</>}
            </button>
            <button type="button" className="secondary-button" onClick={() => void copyLogs()}>
              <Copy size={14} aria-hidden="true" /> Copy lines
            </button>
          </div>
        </div>

        {logsError && (
          <p className="admin-system-log-error" role="alert">
            {logsError}
          </p>
        )}

        <div
          ref={viewportRef}
          className="admin-system-log-viewport"
          tabIndex={0}
          role="region"
          aria-labelledby="system-logs-title"
          data-testid="system-log-viewport"
          onScroll={handleViewportScroll}
        >
          {logsLoading && visibleLogs.length === 0 ? (
            <p className="muted">Loading recent log lines…</p>
          ) : visibleLogs.length === 0 ? (
            <p className="muted">No log lines match the selected filters.</p>
          ) : (
            <ol className="admin-system-log-list" role="list">
              {visibleLogs.map((entry) => {
                const attrText = formatLogAttrs(entry.attrs);
                return (
                  <li key={entry.seq} className="admin-system-log-entry">
                    <time className="admin-system-log-time" dateTime={entry.time} title={entry.time}>
                      {formatLogTime(entry.time)}
                    </time>
                    <span className="admin-system-log-level" data-level={entry.level}>{entry.level}</span>
                    <span className="admin-system-log-subsystem">[{entry.subsystem}]</span>
                    <span className="admin-system-log-message">
                      {entry.message}
                      {attrText && <span className="admin-system-log-attrs"> {attrText}</span>}
                    </span>
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        <p role="status" className={logStatus ? 'muted' : 'sr-only'}>{logStatus}</p>
      </section>
    </div>
  );
}
