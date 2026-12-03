import { AlertTriangle, CheckCircle2, Copy, Info, Pause, Play, XCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import { SelectField } from '../account/controls';
import './system.css';

interface ChartSeries {
  id: string;
  title: string;
  current: string;
  summary: string;
  description: string;
  points: number[];
}

interface LogLine {
  id: string;
  time: string;
  level: 'error' | 'warn' | 'info' | 'debug';
  subsystem: 'auth' | 'backup' | 'drive' | 'http' | 'mail' | 'sync';
  message: string;
}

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

const SAMPLE_LOGS: LogLine[] = [
  { id: 'log-1', time: '22:14:02', level: 'info', subsystem: 'http', message: 'request completed method=GET route=/api/v1/drive/items status=200 duration_ms=14' },
  { id: 'log-2', time: '22:14:11', level: 'info', subsystem: 'sync', message: 'imap sync completed account=acct_01j8k2 fetched=4 elapsed_ms=312' },
  { id: 'log-3', time: '22:14:29', level: 'warn', subsystem: 'mail', message: 'smtp auth rejected account=acct_01j8k2 credential=[REDACTED] retrying_in=60s' },
  { id: 'log-4', time: '22:15:00', level: 'info', subsystem: 'backup', message: 'scheduled backup verified archive=outpost-backup-2026-12-02T030000Z.tar.gz size_bytes=148912128' },
  { id: 'log-5', time: '22:15:18', level: 'error', subsystem: 'drive', message: 'storage probe failed backend=s3-archive error="dial tcp: i/o timeout"' },
  { id: 'log-6', time: '22:15:44', level: 'info', subsystem: 'auth', message: 'step-up verification succeeded actor=usr_01j8k1 method=password' },
  { id: 'log-7', time: '22:16:05', level: 'debug', subsystem: 'sync', message: 'caldav etag check unchanged calendar=cal_01j8k9' },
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

export function AdminSystem({ userID: _userID }: { userID: string }) {
  const [levelFilter, setLevelFilter] = useState<'all' | LogLine['level']>('all');
  const [subsystemFilter, setSubsystemFilter] = useState<'all' | LogLine['subsystem']>('all');
  const [paused, setPaused] = useState(false);
  const [logStatus, setLogStatus] = useState('');

  const visibleLogs = useMemo(
    () => SAMPLE_LOGS.filter((entry) =>
      (levelFilter === 'all' || entry.level === levelFilter)
      && (subsystemFilter === 'all' || entry.subsystem === subsystemFilter)),
    [levelFilter, subsystemFilter],
  );

  async function copyLogs() {
    const text = visibleLogs.map((entry) => `${entry.time} ${entry.level.toUpperCase()} [${entry.subsystem}] ${entry.message}`).join('\n');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      setLogStatus(`Copied ${visibleLogs.length} log ${visibleLogs.length === 1 ? 'line' : 'lines'}.`);
    } catch {
      setLogStatus('Could not copy to the clipboard.');
    }
  }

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
            <span className="admin-system-badge" data-tone={paused ? 'warn' : 'ok'}>
              {paused ? 'Paused' : 'Streaming'}
            </span>
          </div>
          <span className="muted">Last 1,000 redacted entries in memory</span>
        </div>

        <div className="admin-system-log-controls">
          <SelectField
            label="Level"
            name="log_level"
            value={levelFilter}
            onChange={(event) => setLevelFilter(event.currentTarget.value as 'all' | LogLine['level'])}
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
            onChange={(event) => setSubsystemFilter(event.currentTarget.value as 'all' | LogLine['subsystem'])}
          >
            <option value="all">All subsystems</option>
            <option value="auth">auth</option>
            <option value="backup">backup</option>
            <option value="drive">drive</option>
            <option value="http">http</option>
            <option value="mail">mail</option>
            <option value="sync">sync</option>
          </SelectField>
          <div className="admin-system-log-actions">
            <button
              type="button"
              className="secondary-button"
              aria-pressed={paused}
              onClick={() => {
                setPaused((current) => !current);
                setLogStatus(paused ? 'Log tail resumed.' : 'Log tail paused.');
              }}
            >
              {paused ? <><Play size={14} aria-hidden="true" /> Resume</> : <><Pause size={14} aria-hidden="true" /> Pause</>}
            </button>
            <button type="button" className="secondary-button" onClick={() => void copyLogs()}>
              <Copy size={14} aria-hidden="true" /> Copy lines
            </button>
          </div>
        </div>

        <div
          className="admin-system-log-viewport"
          tabIndex={0}
          role="region"
          aria-labelledby="system-logs-title"
          data-testid="system-log-viewport"
        >
          {visibleLogs.length === 0 ? (
            <p className="muted">No log lines match the selected filters.</p>
          ) : (
            <ol className="admin-system-log-list">
              {visibleLogs.map((entry) => (
                <li key={entry.id} className="admin-system-log-entry">
                  <time className="admin-system-log-time">{entry.time}</time>
                  <span className="admin-system-log-level" data-level={entry.level}>{entry.level}</span>
                  <span className="admin-system-log-subsystem">[{entry.subsystem}]</span>
                  <span className="admin-system-log-message">{entry.message}</span>
                </li>
              ))}
            </ol>
          )}
        </div>

        <p role="status" className={logStatus ? 'muted' : 'sr-only'}>{logStatus}</p>
      </section>
    </div>
  );
}
