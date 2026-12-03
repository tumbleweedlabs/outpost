import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AlertTriangle, CheckCircle2, Copy, Info, Pause, Play, RefreshCw, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SelectField } from '../account/controls';
import { DateTime } from '../account/pagination';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { formatSize } from '../drive/views';
import type { ConnectionStatus } from '../realtime/events';
import { startAdminEventStream, type AdminLogEntry } from './events';
import './system.css';

type SystemOverview = components['schemas']['SystemOverview'];
type SystemReading = components['schemas']['SystemReading'];

interface ChartSeries {
  id: string;
  title: string;
  current: string;
  summary: string;
  description: string;
  points: number[];
  secondaryPoints?: number[];
  secondaryTone?: 'ok' | 'err';
  scaleMax?: number;
  sharedSecondaryScale?: boolean;
}

const MAX_LOG_ENTRIES = 1000;
const DEFAULT_READINGS_CAPACITY = 1440;
const BASE_SUBSYSTEMS = ['auth', 'backup', 'db', 'drive', 'http', 'jobs', 'mail', 'sse', 'sync', 'system'] as const;

function buildSparklinePath(
  points: number[],
  width: number,
  height: number,
  pad: number,
  explicitMax?: number,
) {
  if (points.length === 0) return { line: '', area: '', end: null as readonly [number, number] | null };
  const rawMax = Math.max(...points, 0);
  const max = Math.max(explicitMax ?? rawMax, rawMax, 1);
  const min = 0;
  const span = Math.max(max - min, 1);
  const toY = (value: number) => height - pad - ((Math.max(value, 0) - min) / span) * (height - pad * 2);

  if (points.length === 1) {
    const y = toY(points[0]!);
    const x1 = pad;
    const x2 = width - pad;
    const line = `M${x1.toFixed(1)},${y.toFixed(1)} L${x2.toFixed(1)},${y.toFixed(1)}`;
    const area = `${line} L${x2.toFixed(1)},${(height - pad).toFixed(1)} L${x1.toFixed(1)},${(height - pad).toFixed(1)} Z`;
    return { line, area, end: [x2, y] as const };
  }

  const step = (width - pad * 2) / (points.length - 1);
  const coords = points.map((value, index) => {
    const x = pad + index * step;
    const y = toY(value);
    return [x, y] as const;
  });
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  const line = coords.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${last[0].toFixed(1)},${(height - pad).toFixed(1)} L${first[0].toFixed(1)},${(height - pad).toFixed(1)} Z`;
  return { line, area, end: last };
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0%';
  if (value < 0.1) return '<0.1%';
  if (value >= 10) return `${Math.round(value)}%`;
  return `${value.toFixed(1)}%`;
}

function formatRate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 100) return Math.round(value).toLocaleString();
  if (Number.isInteger(value)) return value.toLocaleString();
  return value.toFixed(1);
}

function formatWindowStart(oldestISO: string, newestISO: string): string {
  const oldest = new Date(oldestISO).getTime();
  const newest = new Date(newestISO).getTime();
  if (Number.isNaN(oldest) || Number.isNaN(newest)) return 'Start-up';
  const diffMin = Math.max(0, Math.round((newest - oldest) / 60_000));
  if (diffMin < 1) return 'Start-up';
  if (diffMin < 60) return `-${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (remMin === 0 || hours >= 24) return `-${Math.min(hours, 24)}h`;
  return `-${hours}h ${remMin}m`;
}

function mergeReadings(existing: SystemReading[], incoming: SystemReading[], capacity: number): SystemReading[] {
  if (incoming.length === 0) return existing;
  const limit = Math.max(1, capacity);
  if (incoming.length === 1) {
    const item = incoming[0]!;
    if (existing.length === 0) return [item];
    const last = existing[existing.length - 1]!;
    if (item.seq > last.seq) {
      const next = [...existing, item];
      return next.length > limit ? next.slice(next.length - limit) : next;
    }
  }
  const bySeq = new Map<number, SystemReading>();
  for (const item of existing) bySeq.set(item.seq, item);
  for (const item of incoming) bySeq.set(item.seq, item);
  const merged = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
  return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

function isSystemReading(value: unknown): value is SystemReading {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.seq === 'number'
    && typeof obj.recorded_at === 'string'
    && typeof obj.cpu_percent === 'number'
    && typeof obj.rss_bytes === 'number'
    && typeof obj.heap_alloc_bytes === 'number'
    && typeof obj.requests_per_min === 'number'
    && typeof obj.bytes_in_per_min === 'number'
    && typeof obj.bytes_out_per_min === 'number'
    && typeof obj.sync_items_per_min === 'number';
}

function buildCharts(readings: SystemReading[]): ChartSeries[] {
  if (readings.length === 0) {
    return [
      {
        id: 'cpu-memory',
        title: 'Processor & memory',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Processor and resident memory chart: no monitoring readings collected yet after restart.',
        points: [],
      },
      {
        id: 'requests-errors',
        title: 'Requests & errors',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'HTTP request and error rate chart: no monitoring readings collected yet after restart.',
        points: [],
      },
      {
        id: 'bandwidth',
        title: 'Bandwidth',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Network ingress and egress bandwidth chart: no monitoring readings collected yet after restart.',
        points: [],
      },
      {
        id: 'sync-throughput',
        title: 'Background sync activity',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Background sync throughput chart: no monitoring readings collected yet after restart.',
        points: [],
      },
    ];
  }

  const latest = readings[readings.length - 1]!;
  const sampleLabel = readings.length === 1 ? 'from start-up reading' : `across ${readings.length} readings`;

  const cpuPoints = readings.map((r) => r.cpu_percent);
  const rssPoints = readings.map((r) => r.rss_bytes);
  const peakCPU = Math.max(...cpuPoints, 0);
  const peakRSS = Math.max(...rssPoints, 0);

  const reqRatePoints = readings.map((r) => r.requests_per_min);
  const errRatePoints = readings.map((r) => (r.interval_seconds > 0 ? (r.requests_5xx * 60) / r.interval_seconds : 0));
  let sum2xx = 0;
  let sum3xx = 0;
  let sum4xx = 0;
  let sum5xx = 0;
  let sumOther = 0;
  let sumBytesIn = 0;
  let sumBytesOut = 0;
  let sumSyncMail = 0;
  let sumSyncCal = 0;
  let sumSyncContacts = 0;
  let sumSyncItems = 0;
  let sumSyncErrors = 0;
  for (const r of readings) {
    sum2xx += r.requests_2xx;
    sum3xx += r.requests_3xx;
    sum4xx += r.requests_4xx;
    sum5xx += r.requests_5xx;
    sumOther += r.requests_other;
    sumBytesIn += r.bytes_in;
    sumBytesOut += r.bytes_out;
    sumSyncMail += r.sync_mail_items;
    sumSyncCal += r.sync_calendar_items;
    sumSyncContacts += r.sync_contacts_items;
    sumSyncItems += r.sync_items;
    sumSyncErrors += r.sync_errors;
  }
  const totalReqs = sum2xx + sum3xx + sum4xx + sum5xx + sumOther;
  const latestTotalReqs = latest.requests_2xx + latest.requests_3xx + latest.requests_4xx + latest.requests_5xx + latest.requests_other;
  const latestErrPct = latestTotalReqs > 0 ? (latest.requests_5xx / latestTotalReqs) * 100 : 0;

  const bytesInRates = readings.map((r) => r.bytes_in_per_min);
  const bytesOutRates = readings.map((r) => r.bytes_out_per_min);
  const maxBandwidth = Math.max(...bytesInRates, ...bytesOutRates, 1);

  const syncRatePoints = readings.map((r) => r.sync_items_per_min);

  const cpuCurrent = `${formatPercent(latest.cpu_percent)} CPU · ${formatSize(latest.rss_bytes)} RSS`;
  const cpuSummary = `Peak ${formatPercent(peakCPU)} CPU · ${formatSize(peakRSS)} RSS · ${formatSize(latest.heap_alloc_bytes)} heap`;

  const reqCurrent = `${formatRate(latest.requests_per_min)} req/min · ${formatPercent(latestErrPct)} 5xx`;
  const reqSummary = `${totalReqs.toLocaleString()} req · 2xx ${sum2xx.toLocaleString()} · 4xx ${sum4xx.toLocaleString()} · 5xx ${sum5xx.toLocaleString()}`;

  const bwCurrent = `${formatSize(latest.bytes_in_per_min)}/min in · ${formatSize(latest.bytes_out_per_min)}/min out`;
  const bwSummary = `${formatSize(sumBytesIn)} in · ${formatSize(sumBytesOut)} out`;

  const syncCurrent = `${formatRate(latest.sync_items_per_min)} items/min${sumSyncErrors > 0 ? ` · ${sumSyncErrors.toLocaleString()} err` : ''}`;
  const syncSummary = sumSyncItems > 0
    ? `${sumSyncItems.toLocaleString()} items · Mail ${sumSyncMail.toLocaleString()} · Cal ${sumSyncCal.toLocaleString()} · Contacts ${sumSyncContacts.toLocaleString()}`
    : 'Mail, CalDAV & CardDAV workers · 0 items';

  return [
    {
      id: 'cpu-memory',
      title: 'Processor & memory',
      current: cpuCurrent,
      summary: cpuSummary,
      description: `Processor and memory trend ${sampleLabel}: currently ${cpuCurrent}, ${cpuSummary}, ${latest.goroutines} goroutines.`,
      points: cpuPoints,
      secondaryPoints: rssPoints,
      secondaryTone: 'ok',
      scaleMax: Math.max(peakCPU, 10),
    },
    {
      id: 'requests-errors',
      title: 'Requests & errors',
      current: reqCurrent,
      summary: reqSummary,
      description: `HTTP request and error rate ${sampleLabel}: currently ${reqCurrent}, totals ${reqSummary}.`,
      points: reqRatePoints,
      secondaryPoints: sum5xx > 0 ? errRatePoints : undefined,
      secondaryTone: 'err',
      sharedSecondaryScale: true,
    },
    {
      id: 'bandwidth',
      title: 'Bandwidth',
      current: bwCurrent,
      summary: bwSummary,
      description: `Network bandwidth ${sampleLabel}: currently ${bwCurrent}, window totals ${bwSummary}.`,
      points: bytesOutRates,
      secondaryPoints: bytesInRates,
      secondaryTone: 'ok',
      scaleMax: maxBandwidth,
      sharedSecondaryScale: true,
    },
    {
      id: 'sync-throughput',
      title: 'Background sync activity',
      current: syncCurrent,
      summary: syncSummary,
      description: `Background sync throughput ${sampleLabel}: currently ${syncCurrent}, ${syncSummary}.`,
      points: syncRatePoints,
    },
  ];
}

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function formatUptime(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(safe / 86_400);
  const hours = Math.floor((safe % 86_400) / 3_600);
  const minutes = Math.floor((safe % 3_600) / 60);
  const seconds = safe % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function healthPresentation(status?: SystemOverview['status']) {
  switch (status) {
    case 'healthy':
      return { tone: 'ok' as const, label: 'Healthy' };
    case 'degraded':
      return { tone: 'warn' as const, label: 'Degraded' };
    case 'unhealthy':
      return { tone: 'err' as const, label: 'Unhealthy' };
    default:
      return { tone: undefined, label: 'Checking…' };
  }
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

function isScheduledBackupStatus(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (obj.status === 'succeeded' || obj.status === 'failed')
    && typeof obj.started_at === 'string'
    && typeof obj.finished_at === 'string'
    && (obj.error === undefined || typeof obj.error === 'string');
}

function isSystemOverview(value: unknown): value is SystemOverview {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.status === 'string'
    && typeof obj.version === 'string'
    && typeof obj.uptime_seconds === 'number'
    && Array.isArray(obj.media_tools)
    && Array.isArray(obj.storage_backends)
    && Array.isArray(obj.user_storage)
    && (obj.last_scheduled_backup === undefined || isScheduledBackupStatus(obj.last_scheduled_backup));
}

export function AdminSystem({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const overviewQueryKey = useMemo(() => ['admin', 'system', 'overview', userID] as const, [userID]);
  const overviewQuery = useQuery({
    queryKey: overviewQueryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/admin/system/overview', { signal })),
  });
  const overview = overviewQuery.data;

  const [readings, setReadings] = useState<SystemReading[]>([]);
  const [readingsCapacity, setReadingsCapacity] = useState(DEFAULT_READINGS_CAPACITY);
  const [readingsStartedAt, setReadingsStartedAt] = useState('');
  const [readingsLoading, setReadingsLoading] = useState(true);
  const [readingsError, setReadingsError] = useState('');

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
  const liveReadingsSinceOpenRef = useRef<SystemReading[]>([]);
  const readingsCapacityRef = useRef(DEFAULT_READINGS_CAPACITY);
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

  const loadReadingsSnapshot = useCallback(async (signal: AbortSignal | undefined, replace: boolean, generation: number) => {
    try {
      const data = requireData(await apiClient.GET('/api/v1/admin/system/readings', { signal }));
      if (signal?.aborted || generation !== streamGenerationRef.current) return;
      setReadingsError('');
      const capacity = Math.max(1, data.capacity || DEFAULT_READINGS_CAPACITY);
      readingsCapacityRef.current = capacity;
      setReadingsCapacity(capacity);
      setReadingsStartedAt(data.started_at);
      const newerLive = liveReadingsSinceOpenRef.current.filter((item) => item.seq > data.latest_seq);
      const combined = mergeReadings(data.readings, newerLive, capacity);
      if (replace) {
        setReadings(combined);
      } else {
        setReadings((prev) => mergeReadings(prev, combined, capacity));
      }
    } catch (error) {
      if (signal?.aborted) return;
      setReadingsError(error instanceof Error ? error.message : 'Could not load monitoring readings.');
    } finally {
      if (!signal?.aborted) setReadingsLoading(false);
    }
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
          void loadReadingsSnapshot(controller.signal, false, streamGenerationRef.current);
        }
      },
      opened(reconnected) {
        loadedOnce = true;
        streamGenerationRef.current += 1;
        liveSinceOpenRef.current = [];
        liveReadingsSinceOpenRef.current = [];
        // Fetch after the stream is open so nothing emitted between snapshot
        // and subscription is missed; replace on reconnect so a server restart
        // resetting seq back to 1 never interleaves with pre-restart data.
        void loadLogSnapshot(controller.signal, reconnected, streamGenerationRef.current);
        void loadReadingsSnapshot(controller.signal, reconnected, streamGenerationRef.current);
        if (reconnected) {
          void queryClient.invalidateQueries({ queryKey: overviewQueryKey });
        }
      },
      event(event) {
        if (event.event === 'system.overview') {
          try {
            const parsed: unknown = JSON.parse(event.data);
            if (isSystemOverview(parsed)) {
              queryClient.setQueryData(overviewQueryKey, parsed);
            }
          } catch {
            // Ignore malformed overview frames.
          }
          return;
        }
        if (event.event === 'backup.updated') {
          void queryClient.invalidateQueries({ queryKey: overviewQueryKey });
          return;
        }
        if (event.event === 'system.reading') {
          try {
            const parsed: unknown = JSON.parse(event.data);
            if (isSystemReading(parsed)) {
              const cap = readingsCapacityRef.current;
              liveReadingsSinceOpenRef.current = mergeReadings(liveReadingsSinceOpenRef.current, [parsed], cap);
              setReadingsLoading(false);
              setReadingsError('');
              setReadings((prev) => mergeReadings(prev, [parsed], cap));
            }
          } catch {
            // Ignore malformed reading frames.
          }
          return;
        }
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
  }, [loadLogSnapshot, loadReadingsSnapshot, overviewQueryKey, queryClient]);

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

  const health = healthPresentation(overview?.status);
  const lastScheduledBackup = overview?.last_scheduled_backup;
  const latestReading = readings.length > 0 ? readings[readings.length - 1] : undefined;
  const charts = useMemo(() => buildCharts(readings), [readings]);
  const windowStartLabel = useMemo(() => {
    if (readings.length <= 1) return 'Start-up';
    return formatWindowStart(readings[0]!.recorded_at, readings[readings.length - 1]!.recorded_at);
  }, [readings]);

  const chartsBadge = useMemo(() => {
    if (readingsLoading && readings.length === 0) {
      return { tone: undefined as 'ok' | 'warn' | 'err' | undefined, label: 'Loading…' };
    }
    if (readings.length === 0) {
      return { tone: 'warn' as const, label: 'Empty after restart' };
    }
    if (readings.length === 1) {
      return {
        tone: streamStatus === 'connected' ? ('ok' as const) : undefined,
        label: 'Start-up reading',
      };
    }
    return {
      tone: streamStatus === 'connected' ? ('ok' as const) : undefined,
      label: `${readings.length.toLocaleString()} readings · live`,
    };
  }, [readings.length, readingsLoading, streamStatus]);

  function handleRefreshAll() {
    void overviewQuery.refetch();
    void loadReadingsSnapshot(undefined, true, streamGenerationRef.current);
  }

  return (
    <div className="admin-system" data-testid="admin-system">
      <section className="admin-system-panel" aria-labelledby="system-overview-title" data-testid="admin-system-overview">
        <div className="admin-system-header">
          <div className="admin-system-heading">
            <h2 id="system-overview-title">System overview</h2>
            <span className="admin-system-badge" data-tone={health.tone} data-testid="system-health-badge">
              {overview?.status === 'healthy' && <CheckCircle2 size={14} aria-hidden="true" />}
              {overview?.status === 'degraded' && <AlertTriangle size={14} aria-hidden="true" />}
              {overview?.status === 'unhealthy' && <XCircle size={14} aria-hidden="true" />}
              {health.label}
            </span>
            {overview && (
              <span className="admin-system-badge" data-testid="system-version-badge">
                {formatVersion(overview.version)}
              </span>
            )}
          </div>
          <button
            type="button"
            className="secondary-button admin-system-refresh"
            disabled={overviewQuery.isFetching}
            onClick={handleRefreshAll}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {overviewQuery.isFetching ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {lastScheduledBackup?.status === 'failed' && (
          <div className="admin-system-alert" role="alert" data-testid="system-backup-failure-alert">
            <div className="admin-system-alert-body">
              <AlertTriangle size={16} aria-hidden="true" />
              <div>
                <strong>Last scheduled backup failed</strong>{' '}
                (<DateTime value={lastScheduledBackup.finished_at} />).{' '}
                {lastScheduledBackup.error || 'Check the Outpost logs for details.'}
              </div>
            </div>
            <Link to="/admin/backups" className="admin-system-alert-link">
              View Backups
            </Link>
          </div>
        )}

        <p className="admin-system-notice" role="note">
          <Info size={16} aria-hidden="true" />
          <span>
            Overview readings report Instance health and storage totals only — never file names, email subjects,
            addresses, or note titles.
          </span>
        </p>

        {overviewQuery.error && (
          <p className="admin-system-log-error" role="alert">
            {overviewQuery.error instanceof Error ? overviewQuery.error.message : 'Could not load the system overview.'}
          </p>
        )}

        <div className="admin-system-cards">
          <article className="admin-system-card" aria-labelledby="system-runtime-title" data-testid="system-runtime-card">
            <h3 id="system-runtime-title">Instance runtime</h3>
            <dl className="admin-system-metrics">
              <div><dt>Status</dt><dd>{health.label}</dd></div>
              <div><dt>Version</dt><dd>{overview ? formatVersion(overview.version) : '—'}</dd></div>
              <div><dt>Uptime</dt><dd>{overview ? formatUptime(overview.uptime_seconds) : '—'}</dd></div>
              <div><dt>Processor</dt><dd>{latestReading ? formatPercent(latestReading.cpu_percent) : '—'}</dd></div>
              <div><dt>Resident memory</dt><dd>{latestReading ? formatSize(latestReading.rss_bytes) : '—'}</dd></div>
              <div><dt>Go heap</dt><dd>{overview ? formatSize(overview.heap_alloc_bytes) : '—'}</dd></div>
              <div><dt>Goroutines</dt><dd>{overview ? overview.goroutines.toLocaleString() : '—'}</dd></div>
            </dl>
          </article>

          <article className="admin-system-card" aria-labelledby="system-disk-title" data-testid="system-disk-card">
            <h3 id="system-disk-title">Database &amp; local disk</h3>
            <dl className="admin-system-metrics">
              <div>
                <dt>SQLite database</dt>
                <dd>{overview ? (overview.database_ok ? formatSize(overview.database_bytes) : 'Unreachable') : '—'}</dd>
              </div>
              <div>
                <dt>Backups folder</dt>
                <dd>{overview ? formatSize(overview.backups_bytes) : '—'}</dd>
              </div>
              <div>
                <dt>Local storage free</dt>
                <dd>
                  {overview
                    ? (overview.local_storage.available
                      ? `${formatSize(overview.local_storage.free_bytes)} of ${formatSize(overview.local_storage.total_bytes)}`
                      : 'Unavailable')
                    : '—'}
                </dd>
              </div>
            </dl>
          </article>

          <article className="admin-system-card" aria-labelledby="system-media-title" data-testid="system-media-card">
            <h3 id="system-media-title">Media tools</h3>
            {overview ? (
              <ul className="admin-system-status-list">
                {overview.media_tools.map((tool) => (
                  <li key={tool.name} className="admin-system-status-row" data-testid={`media-tool-${tool.name}`}>
                    <div className="admin-system-status-meta">
                      <strong>{tool.name}</strong>
                      <small>{tool.detail}</small>
                    </div>
                    <span
                      className="admin-system-badge"
                      data-tone={tool.found && tool.active ? 'ok' : 'warn'}
                    >
                      {tool.found && tool.active ? (
                        <><CheckCircle2 size={13} aria-hidden="true" /> Found</>
                      ) : tool.found ? (
                        <><AlertTriangle size={13} aria-hidden="true" /> Inactive</>
                      ) : (
                        <><AlertTriangle size={13} aria-hidden="true" /> Missing</>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">Checking optional media tools…</p>
            )}
          </article>

          <article className="admin-system-card" aria-labelledby="system-backends-title" data-testid="system-backends-card">
            <h3 id="system-backends-title">Storage Backends</h3>
            {overview ? (
              overview.storage_backends.length === 0 ? (
                <p className="muted">No Storage Backends configured.</p>
              ) : (
                <ul className="admin-system-status-list">
                  {overview.storage_backends.map((backend) => (
                    <li key={backend.id} className="admin-system-status-row" data-testid={`storage-backend-${backend.id}`}>
                      <div className="admin-system-status-meta">
                        <strong>{backend.name}</strong>
                        <small>{backend.target}</small>
                        <small>
                          {backend.detail}
                          {backend.reachable ? ` · ${backend.latency_ms} ms` : ''}
                        </small>
                      </div>
                      <span className="admin-system-badge" data-tone={backend.reachable ? 'ok' : 'err'}>
                        {backend.reachable
                          ? <><CheckCircle2 size={13} aria-hidden="true" /> Reachable</>
                          : <><XCircle size={13} aria-hidden="true" /> Unreachable</>}
                      </span>
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <p className="muted">Checking Storage Backends…</p>
            )}
          </article>
        </div>
      </section>

      <section className="admin-system-panel" aria-labelledby="system-charts-title" data-testid="admin-system-charts">
        <div className="admin-system-header">
          <div className="admin-system-heading">
            <h2 id="system-charts-title">Last 24 hours</h2>
            <span className="admin-system-badge" data-tone={chartsBadge.tone} data-testid="system-charts-badge">
              {chartsBadge.label}
            </span>
          </div>
          <span className="muted">1-minute samples · {readingsCapacity.toLocaleString()} max in memory</span>
        </div>

        <p className="admin-system-notice" role="note" data-testid="system-charts-notice">
          <Info size={16} aria-hidden="true" />
          <span>
            {readings.length === 0
              ? 'Monitoring history is empty after a restart — readings are kept in memory only (up to 24 hours) and never written to the database.'
              : readings.length === 1
                ? `Monitoring history lives in memory only and starts empty after a restart. Showing the start-up reading${readingsStartedAt ? ` from ${formatLogTime(readingsStartedAt)}` : ''}; a new reading arrives every minute.`
                : `Monitoring history lives in memory only (up to 24 hours, resets on restart). ${readings.length.toLocaleString()} samples collected${readingsStartedAt ? ` since ${formatLogTime(readingsStartedAt)}` : ''}.`}
          </span>
        </p>

        {readingsError && (
          <p className="admin-system-log-error" role="alert">
            {readingsError}
          </p>
        )}

        <div className="admin-system-charts">
          {charts.map((chart) => {
            const primary = buildSparklinePath(chart.points, 320, 88, 6, chart.scaleMax);
            const secondary = chart.secondaryPoints
              ? buildSparklinePath(
                  chart.secondaryPoints,
                  320,
                  88,
                  6,
                  chart.sharedSecondaryScale ? chart.scaleMax : undefined,
                )
              : null;
            const secondaryStroke = chart.secondaryTone === 'err' ? 'var(--status-err)' : 'var(--status-ok)';
            return (
              <figure key={chart.id} className="admin-system-chart-card" data-testid={`system-chart-${chart.id}`}>
                <div className="admin-system-chart-header">
                  <figcaption>{chart.title}</figcaption>
                  <span className="admin-system-chart-value" data-testid={`system-chart-value-${chart.id}`}>
                    {chart.current}
                  </span>
                </div>
                <svg
                  className="admin-system-chart-svg"
                  viewBox="0 0 320 88"
                  preserveAspectRatio="none"
                  role="img"
                  aria-label={chart.description}
                >
                  {primary.area && <path d={primary.area} fill="var(--accent-soft)" />}
                  {secondary?.line && (
                    <path
                      d={secondary.line}
                      fill="none"
                      stroke={secondaryStroke}
                      strokeWidth="1.5"
                      strokeDasharray="4 3"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {primary.line ? (
                    <path d={primary.line} fill="none" stroke="var(--accent)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
                  ) : (
                    <line
                      x1="6"
                      y1="82"
                      x2="314"
                      y2="82"
                      stroke="var(--border-hairline)"
                      strokeWidth="1.5"
                      strokeDasharray="4 4"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {primary.end && (
                    <circle
                      cx={primary.end[0]}
                      cy={primary.end[1]}
                      r="3"
                      fill="var(--accent)"
                    />
                  )}
                </svg>
                <div className="admin-system-chart-axis">
                  <span>{readings.length === 0 ? '—' : windowStartLabel}</span>
                  <span className="admin-system-chart-summary">{chart.summary}</span>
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
              {!overview ? (
                <tr>
                  <td colSpan={9} className="admin-system-table-empty muted">
                    {overviewQuery.isLoading ? 'Loading per-User storage totals…' : 'Storage totals unavailable.'}
                  </td>
                </tr>
              ) : overview.user_storage.length === 0 ? (
                <tr>
                  <td colSpan={9} className="admin-system-table-empty muted">
                    No Users found.
                  </td>
                </tr>
              ) : (
                overview.user_storage.map((row) => (
                  <tr key={row.user_id}>
                    <th scope="row"><bdi>{row.display_name || row.username}</bdi></th>
                    <td data-label="Total">
                      {formatSize(row.total_bytes)}
                      {row.status === 'warning' && (
                        <> <span className="admin-system-badge" data-tone="warn">Approaching limit</span></>
                      )}
                      {row.status === 'exceeded' && (
                        <> <span className="admin-system-badge" data-tone="err">Limit reached</span></>
                      )}
                    </td>
                    <td data-label="Files">{formatSize(row.files_bytes)}</td>
                    <td data-label="Photos">{formatSize(row.photos_bytes)}</td>
                    <td data-label="Music">{formatSize(row.music_bytes)}</td>
                    <td data-label="Videos">{formatSize(row.videos_bytes)}</td>
                    <td data-label="Notes">{formatSize(row.notes_bytes)}</td>
                    <td data-label="Other">{formatSize(row.other_bytes)}</td>
                    <td data-label="Trash">{formatSize(row.trash_bytes)}</td>
                  </tr>
                ))
              )}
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
