import { RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { SelectField } from '../account/controls';
import { DateTime } from '../account/pagination';
import './jobs.css';

type JobState = 'failed' | 'queued' | 'running' | 'cancelled';

interface QueueSummary {
  queue: string;
  queued: number;
  running: number;
  failed: number;
}

interface PlaceholderJob {
  id: string;
  kind: string;
  queue: string;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  updatedAt: string;
  errorSummary: string;
}

const INITIAL_JOBS: PlaceholderJob[] = [
  {
    id: 'job_01j8k201',
    kind: 'mail.sync',
    queue: 'mail-sync',
    state: 'failed',
    attempts: 3,
    maxAttempts: 5,
    updatedAt: '2026-12-02T22:08:00Z',
    errorSummary: 'IMAP connection reset by peer while syncing folder [REDACTED]',
  },
  {
    id: 'job_01j8k202',
    kind: 'media.preview',
    queue: 'media-preview',
    state: 'failed',
    attempts: 2,
    maxAttempts: 3,
    updatedAt: '2026-12-02T21:44:00Z',
    errorSummary: 'poppler binary not found on PATH for PDF preview',
  },
  {
    id: 'job_01j8k203',
    kind: 'drive.scan',
    queue: 'drive-index',
    state: 'queued',
    attempts: 0,
    maxAttempts: 3,
    updatedAt: '2026-12-02T22:15:00Z',
    errorSummary: '—',
  },
  {
    id: 'job_01j8k204',
    kind: 'caldav.sync',
    queue: 'mail-sync',
    state: 'running',
    attempts: 1,
    maxAttempts: 5,
    updatedAt: '2026-12-02T22:16:00Z',
    errorSummary: '—',
  },
  {
    id: 'job_01j8k205',
    kind: 'backup.prune',
    queue: 'maintenance',
    state: 'queued',
    attempts: 0,
    maxAttempts: 3,
    updatedAt: '2026-12-02T22:12:00Z',
    errorSummary: '—',
  },
];

const QUEUE_NAMES = ['mail-sync', 'drive-index', 'media-preview', 'maintenance', 'search-reindex'] as const;

export function AdminJobs({ userID: _userID }: { userID: string }) {
  const [jobs, setJobs] = useState<PlaceholderJob[]>(INITIAL_JOBS);
  const [stateFilter, setStateFilter] = useState<'all' | 'failed' | 'queued' | 'running'>('failed');
  const [queueFilter, setQueueFilter] = useState<string>('all');
  const [statusMessage, setStatusMessage] = useState('');

  const queues = useMemo<QueueSummary[]>(() => QUEUE_NAMES.map((queue) => {
    let queued = 0;
    let running = 0;
    let failed = 0;
    for (const job of jobs) {
      if (job.queue !== queue) continue;
      if (job.state === 'queued') queued += 1;
      if (job.state === 'running') running += 1;
      if (job.state === 'failed') failed += 1;
    }
    return { queue, queued, running, failed };
  }), [jobs]);

  const visibleJobs = useMemo(
    () => jobs.filter((job) =>
      (stateFilter === 'all' || job.state === stateFilter)
      && (queueFilter === 'all' || job.queue === queueFilter)),
    [jobs, stateFilter, queueFilter],
  );

  function retryJob(id: string, kind: string) {
    setJobs((current) => current.map((job) => (
      job.id === id ? { ...job, state: 'queued', errorSummary: '—' } : job
    )));
    setStatusMessage(`Queued ${kind} (${id}) for retry (placeholder action).`);
  }

  function cancelJob(id: string, kind: string) {
    setJobs((current) => current.map((job) => (
      job.id === id ? { ...job, state: 'cancelled' } : job
    )));
    setStatusMessage(`Cancelled ${kind} (${id}) (placeholder action).`);
  }

  function enqueueReindex() {
    const id = `job_01j8k${210 + jobs.length}`;
    setJobs((current) => [
      {
        id,
        kind: 'search.reindex',
        queue: 'search-reindex',
        state: 'queued',
        attempts: 0,
        maxAttempts: 1,
        updatedAt: new Date().toISOString(),
        errorSummary: '—',
      },
      ...current,
    ]);
    setStatusMessage(`Queued search index rebuild (${id}) (placeholder action).`);
  }

  return (
    <div className="admin-jobs" data-testid="admin-jobs">
      <section className="admin-jobs-panel" aria-labelledby="jobs-queues-title">
        <div className="admin-jobs-header">
          <div className="admin-jobs-heading">
            <h2 id="jobs-queues-title">Background jobs</h2>
            <span className="admin-jobs-badge">Placeholder data</span>
          </div>
          <button type="button" className="secondary-button" onClick={enqueueReindex}>
            <RefreshCw size={14} aria-hidden="true" /> Rebuild search index
          </button>
        </div>

        <p className="muted">
          Per-queue depth across background workers. Job payloads and Workspace contents are never shown.
        </p>

        <div className="admin-jobs-queues" data-testid="admin-jobs-queues">
          {queues.map((summary) => {
            const selected = queueFilter === summary.queue;
            return (
              <button
                key={summary.queue}
                type="button"
                className="admin-jobs-queue-card"
                aria-pressed={selected}
                onClick={() => setQueueFilter(selected ? 'all' : summary.queue)}
              >
                <span className="admin-jobs-queue-name">{summary.queue}</span>
                <dl className="admin-jobs-queue-counts">
                  <div>
                    <dt>Queued</dt>
                    <dd>{summary.queued}</dd>
                  </div>
                  <div>
                    <dt>Running</dt>
                    <dd>{summary.running}</dd>
                  </div>
                  <div>
                    <dt>Failed</dt>
                    <dd className={summary.failed > 0 ? 'admin-jobs-queue-failed' : undefined}>{summary.failed}</dd>
                  </div>
                </dl>
              </button>
            );
          })}
        </div>
      </section>

      <section className="admin-jobs-panel" aria-labelledby="jobs-list-title" data-testid="admin-jobs-list">
        <div className="admin-jobs-header">
          <h2 id="jobs-list-title">Failed &amp; queued jobs</h2>
          <span className="muted">Updates automatically over Admin stream</span>
        </div>

        <search aria-label="Filter jobs">
          <div className="admin-jobs-filters">
            <SelectField
              label="State"
              name="job_state"
              value={stateFilter}
              onChange={(event) => setStateFilter(event.currentTarget.value as 'all' | 'failed' | 'queued' | 'running')}
            >
              <option value="failed">Failed</option>
              <option value="queued">Queued</option>
              <option value="running">Running</option>
              <option value="all">All states</option>
            </SelectField>
            <SelectField
              label="Queue"
              name="job_queue"
              value={queueFilter}
              onChange={(event) => setQueueFilter(event.currentTarget.value)}
            >
              <option value="all">All queues</option>
              {QUEUE_NAMES.map((queue) => <option key={queue} value={queue}>{queue}</option>)}
            </SelectField>
          </div>
        </search>

        <div
          className="admin-jobs-table-wrap"
          tabIndex={0}
          role="region"
          aria-labelledby="jobs-list-title"
        >
          <table className="admin-jobs-table">
            <caption>Background jobs matching the selected state and queue</caption>
            <thead>
              <tr>
                <th scope="col">Kind</th>
                <th scope="col">Queue</th>
                <th scope="col">State</th>
                <th scope="col">Attempts</th>
                <th scope="col">Updated</th>
                <th scope="col">Error summary</th>
                <th scope="col">Actions</th>
              </tr>
            </thead>
            <tbody>
              {visibleJobs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">No jobs match the selected filters.</td>
                </tr>
              ) : visibleJobs.map((job) => (
                <tr key={job.id}>
                  <th scope="row">{job.kind}</th>
                  <td data-label="Queue">{job.queue}</td>
                  <td data-label="State">
                    <span className="admin-jobs-badge" data-state={job.state}>{job.state}</span>
                  </td>
                  <td data-label="Attempts">{job.attempts} / {job.maxAttempts}</td>
                  <td data-label="Updated"><DateTime value={job.updatedAt} /></td>
                  <td data-label="Error summary" className="admin-jobs-summary">{job.errorSummary}</td>
                  <td data-label="Actions">
                    <div className="admin-jobs-row-actions">
                      {job.state === 'failed' && (
                        <button
                          type="button"
                          className="secondary-button"
                          aria-label={`Retry ${job.kind} ${job.id}`}
                          onClick={() => retryJob(job.id, job.kind)}
                        >
                          Retry
                        </button>
                      )}
                      {(job.state === 'queued' || job.state === 'running' || job.state === 'failed') && (
                        <button
                          type="button"
                          className="secondary-button"
                          aria-label={`Cancel ${job.kind} ${job.id}`}
                          onClick={() => cancelJob(job.id, job.kind)}
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <p role="status" className={statusMessage ? 'muted' : 'sr-only'}>{statusMessage}</p>
      </section>
    </div>
  );
}
