import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActionError, SelectField } from '../account/controls';
import { DateTime } from '../account/pagination';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import type { ConnectionStatus } from '../realtime/events';
import { startAdminEventStream } from './events';
import './jobs.css';

type AdminJob = components['schemas']['AdminJob'];
type AdminJobQueueCounts = components['schemas']['AdminJobQueueCounts'];
type AdminJobsPage = components['schemas']['AdminJobsPage'];
type AdminJobUpdatedEvent = components['schemas']['AdminJobUpdatedEvent'];
type StateFilter = 'failed' | 'queued' | 'running' | 'cancelled' | 'succeeded' | 'all';
type QueueFilter = 'all' | 'io' | 'maintenance';
type ReindexPillar = 'all' | 'drive' | 'notes' | 'calendar' | 'contacts' | 'mail';

const REINDEX_PILLAR_OPTIONS: { value: ReindexPillar; label: string }[] = [
  { value: 'all', label: 'All pillars' },
  { value: 'drive', label: 'Drive' },
  { value: 'notes', label: 'Notes' },
  { value: 'calendar', label: 'Calendar' },
  { value: 'contacts', label: 'Contacts' },
  { value: 'mail', label: 'Email' },
];

function reindexPillarLabel(pillar: ReindexPillar): string {
  return REINDEX_PILLAR_OPTIONS.find((opt) => opt.value === pillar)?.label ?? pillar;
}

const DEFAULT_QUEUES: AdminJobQueueCounts[] = [
  { queue: 'io', queued: 0, running: 0, failed: 0, cancelled: 0, succeeded: 0 },
  { queue: 'maintenance', queued: 0, running: 0, failed: 0, cancelled: 0, succeeded: 0 },
];

function isAdminJob(value: unknown): value is AdminJob {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.id === 'string'
    && typeof obj.kind === 'string'
    && typeof obj.queue === 'string'
    && typeof obj.status === 'string'
    && typeof obj.attempts === 'number'
    && typeof obj.max_attempts === 'number'
    && typeof obj.updated_at === 'string';
}

function isAdminJobUpdatedEvent(value: unknown): value is AdminJobUpdatedEvent {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return isAdminJob(obj.job);
}

function jobMatchesFilters(job: AdminJob, stateFilter: StateFilter, queueFilter: QueueFilter): boolean {
  if (stateFilter !== 'all' && job.status !== stateFilter) return false;
  if (queueFilter !== 'all' && job.queue !== queueFilter) return false;
  return true;
}

function applyJobUpdateToPages(
  current: InfiniteData<AdminJobsPage> | undefined,
  job: AdminJob,
  queues: AdminJobQueueCounts[] | null | undefined,
  stateFilter: StateFilter,
  queueFilter: QueueFilter,
): InfiniteData<AdminJobsPage> | undefined {
  if (!current || current.pages.length === 0) return current;
  const matches = jobMatchesFilters(job, stateFilter, queueFilter);

  const pages = current.pages.map((page, index) => {
    const filtered = page.items.filter((item) => item.id !== job.id);
    const nextQueues = queues && queues.length > 0 ? queues : page.queues;
    if (index === 0 && matches) {
      const nextItems = [job, ...filtered].sort((a, b) => {
        if (a.updated_at !== b.updated_at) return a.updated_at > b.updated_at ? -1 : 1;
        return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
      });
      return { ...page, queues: nextQueues, items: nextItems };
    }
    if (filtered.length !== page.items.length || nextQueues !== page.queues) {
      return { ...page, queues: nextQueues, items: filtered };
    }
    return page;
  });

  return { ...current, pages };
}

function streamStatusLabel(status: ConnectionStatus): string {
  switch (status) {
    case 'connected':
      return 'Live updates active';
    case 'reconnecting':
      return 'Reconnecting to live updates…';
    case 'closed':
      return 'Live updates paused';
    default:
      return 'Connecting to live updates…';
  }
}

export function AdminJobs({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const [stateFilter, setStateFilter] = useState<StateFilter>('failed');
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [streamStatus, setStreamStatus] = useState<ConnectionStatus>('connecting');
  const [pendingJobs, setPendingJobs] = useState<Record<string, 'retry' | 'cancel'>>({});
  const [reindexPillar, setReindexPillar] = useState<ReindexPillar>('all');
  const [reindexing, setReindexing] = useState(false);
  const [reindexError, setReindexError] = useState<Error | null>(null);
  const reindexKeyRef = useRef<string | null>(null);
  const [actionError, setActionError] = useState<Error | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const lastStatusRef = useRef('');

  const announceStatus = useCallback((message: string) => {
    let next = message;
    if (next === lastStatusRef.current) next += '\u00A0';
    lastStatusRef.current = next;
    setStatusMessage(next);
  }, []);

  const query = useInfiniteQuery({
    queryKey: ['admin', 'jobs', userID, stateFilter, queueFilter],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/admin/jobs', {
      signal,
      params: {
        query: {
          status: stateFilter === 'all' ? undefined : stateFilter,
          queue: queueFilter === 'all' ? undefined : queueFilter,
          cursor: pageParam,
        },
      },
    })),
    getNextPageParam: (page) => (page.has_more ? page.next_cursor ?? undefined : undefined),
  });

  useEffect(() => {
    const stop = startAdminEventStream({
      status(next) {
        setStreamStatus(next);
      },
      opened(reconnected) {
        if (reconnected) {
          void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
        }
      },
      event(ev) {
        if (ev.event !== 'job.updated' || !ev.data) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (!isAdminJobUpdatedEvent(parsed)) return;
        for (const [key] of queryClient.getQueriesData<InfiniteData<AdminJobsPage>>({
          queryKey: ['admin', 'jobs', userID],
        })) {
          const keyState = key[3] as StateFilter | undefined;
          const keyQueue = key[4] as QueueFilter | undefined;
          if (!keyState || !keyQueue) continue;
          queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
            key,
            (current) => applyJobUpdateToPages(current, parsed.job, parsed.queues, keyState, keyQueue),
          );
        }
      },
      ended() {
        setStreamStatus('closed');
      },
    });
    return stop;
  }, [queryClient, userID]);

  const queues = useMemo<AdminJobQueueCounts[]>(() => {
    const fromQuery = query.data?.pages[0]?.queues;
    if (fromQuery && fromQuery.length > 0) return fromQuery;
    return DEFAULT_QUEUES;
  }, [query.data]);

  const items = useMemo<AdminJob[]>(() => {
    const pages = query.data?.pages ?? [];
    const seen = new Set<string>();
    const merged: AdminJob[] = [];
    for (const page of pages) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }, [query.data]);

  const queueOptions = useMemo(() => queues.map((q) => q.queue), [queues]);

  async function retryJob(job: AdminJob) {
    if (pendingJobs[job.id]) return;
    setActionError(null);
    setPendingJobs((prev) => ({ ...prev, [job.id]: 'retry' }));
    const idempotencyKey = crypto.randomUUID();
    try {
      const updated = requireData(await apiClient.POST('/api/v1/admin/jobs/{id}/retry', {
        params: {
          path: { id: job.id },
          header: { 'Idempotency-Key': idempotencyKey },
        },
      }));
      queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
        ['admin', 'jobs', userID, stateFilter, queueFilter],
        (current) => applyJobUpdateToPages(current, updated, undefined, stateFilter, queueFilter),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(`Queued ${job.kind} (${job.id}) for retry.`);
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error('Could not retry the job.'));
    } finally {
      setPendingJobs((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  }

  async function cancelJob(job: AdminJob) {
    if (pendingJobs[job.id]) return;
    setActionError(null);
    setPendingJobs((prev) => ({ ...prev, [job.id]: 'cancel' }));
    try {
      const updated = requireData(await apiClient.POST('/api/v1/admin/jobs/{id}/cancel', {
        params: {
          path: { id: job.id },
        },
      }));
      queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
        ['admin', 'jobs', userID, stateFilter, queueFilter],
        (current) => applyJobUpdateToPages(current, updated, undefined, stateFilter, queueFilter),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(
        updated.status === 'cancelled'
          ? `Cancelled ${job.kind} (${job.id}).`
          : `Requested cancellation for ${job.kind} (${job.id}).`,
      );
    } catch (error) {
      setActionError(error instanceof Error ? error : new Error('Could not cancel the job.'));
    } finally {
      setPendingJobs((prev) => {
        const next = { ...prev };
        delete next[job.id];
        return next;
      });
    }
  }

  async function rebuildSearchIndex(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reindexing) return;
    setReindexError(null);
    setReindexing(true);
    const chosenPillar = reindexPillar;
    const idempotencyKey = (reindexKeyRef.current ??= crypto.randomUUID());
    try {
      const queued = requireData(await apiClient.POST('/api/v1/admin/jobs/search-reindex', {
        params: {
          header: { 'Idempotency-Key': idempotencyKey },
        },
        body: {
          pillar: chosenPillar,
        },
      }));
      reindexKeyRef.current = null;
      const nextStateFilter: StateFilter =
        stateFilter === 'failed' || stateFilter === 'cancelled' ? 'all' : stateFilter;
      const nextQueueFilter: QueueFilter = queueFilter === 'io' ? 'all' : queueFilter;
      if (nextStateFilter !== stateFilter) setStateFilter(nextStateFilter);
      if (nextQueueFilter !== queueFilter) setQueueFilter(nextQueueFilter);
      queryClient.setQueryData<InfiniteData<AdminJobsPage>>(
        ['admin', 'jobs', userID, nextStateFilter, nextQueueFilter],
        (current) => applyJobUpdateToPages(current, queued, undefined, nextStateFilter, nextQueueFilter),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin', 'jobs', userID] });
      announceStatus(`Queued search index rebuild (${reindexPillarLabel(chosenPillar)}, ${queued.id}).`);
    } catch (error) {
      if (error instanceof APIError && error.status >= 400 && error.status < 500) {
        reindexKeyRef.current = null;
      }
      setReindexError(error instanceof Error ? error : new Error('Could not queue search index rebuild.'));
    } finally {
      setReindexing(false);
    }
  }

  return (
    <div className="admin-jobs" data-testid="admin-jobs">
      <section className="admin-jobs-panel" aria-labelledby="jobs-queues-title">
        <div className="admin-jobs-header">
          <div className="admin-jobs-heading">
            <h2 id="jobs-queues-title">Background jobs</h2>
          </div>
          <span className="admin-jobs-stream-status" data-status={streamStatus}>
            {streamStatusLabel(streamStatus)}
          </span>
        </div>

        <p className="muted">
          Per-queue depth across background workers. Job payloads and Workspace contents are never shown.
        </p>

        <div className="admin-jobs-queues" data-testid="admin-jobs-queues">
          {queues.map((summary) => {
            const queueValue = summary.queue as QueueFilter;
            const selected = queueFilter === queueValue;
            return (
              <button
                key={summary.queue}
                type="button"
                className="admin-jobs-queue-card"
                aria-pressed={selected}
                onClick={() => setQueueFilter(selected ? 'all' : queueValue)}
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

      <section className="admin-jobs-panel" aria-labelledby="jobs-reindex-title" data-testid="admin-jobs-reindex">
        <div className="admin-jobs-header">
          <h2 id="jobs-reindex-title">Search index</h2>
        </div>

        <p className="muted">
          Rebuild search indexes from stored data without touching Workspace files or messages.
        </p>

        <form
          className="admin-jobs-reindex-form"
          aria-labelledby="jobs-reindex-title"
          onSubmit={(event) => void rebuildSearchIndex(event)}
        >
          <SelectField
            label="Pillar"
            name="reindex_pillar"
            value={reindexPillar}
            disabled={reindexing}
            onChange={(event) => {
              reindexKeyRef.current = null;
              setReindexPillar(event.currentTarget.value as ReindexPillar);
            }}
          >
            {REINDEX_PILLAR_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </SelectField>
          <button
            type="submit"
            className="secondary-button admin-jobs-reindex-button"
            disabled={reindexing}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {reindexing ? 'Queuing…' : 'Rebuild search index'}
          </button>
        </form>

        <ActionError error={reindexError} />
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
              onChange={(event) => setStateFilter(event.currentTarget.value as StateFilter)}
            >
              <option value="failed">Failed</option>
              <option value="queued">Queued</option>
              <option value="running">Running</option>
              <option value="cancelled">Cancelled</option>
              <option value="succeeded">Succeeded</option>
              <option value="all">All states</option>
            </SelectField>
            <SelectField
              label="Queue"
              name="job_queue"
              value={queueFilter}
              onChange={(event) => setQueueFilter(event.currentTarget.value as QueueFilter)}
            >
              <option value="all">All queues</option>
              {queueOptions.map((queue) => <option key={queue} value={queue}>{queue}</option>)}
            </SelectField>
          </div>
        </search>

        <ActionError error={query.error} />
        <ActionError error={actionError} />
        {query.error && items.length === 0 && (
          <div>
            <button type="button" className="secondary-button" onClick={() => void query.refetch()}>
              Retry loading
            </button>
          </div>
        )}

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
              {query.isPending ? (
                <tr>
                  <td colSpan={7} className="muted">Loading jobs…</td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">No jobs match the selected filters.</td>
                </tr>
              ) : items.map((job) => {
                const pending = pendingJobs[job.id];
                const cancelling = job.status === 'running' && job.cancel_requested;
                return (
                  <tr key={job.id}>
                    <th scope="row">{job.kind}</th>
                    <td data-label="Queue">{job.queue}</td>
                    <td data-label="State">
                      <span className="admin-jobs-badge" data-state={cancelling ? 'cancelling' : job.status}>
                        {cancelling ? 'cancelling' : job.status}
                      </span>
                    </td>
                    <td data-label="Attempts">{job.attempts} / {job.max_attempts}</td>
                    <td data-label="Updated" className="admin-jobs-times">
                      <DateTime value={job.updated_at} />
                      {job.status === 'queued' && (
                        <span className="admin-jobs-run-at">
                          Runs <DateTime value={job.run_at} />
                        </span>
                      )}
                    </td>
                    <td data-label="Error summary" className="admin-jobs-summary">
                      {job.error_summary || '—'}
                    </td>
                    <td data-label="Actions">
                      <div className="admin-jobs-row-actions">
                        {job.status === 'failed' && (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={pending !== undefined}
                            aria-label={`Retry ${job.kind} ${job.id}`}
                            onClick={() => void retryJob(job)}
                          >
                            {pending === 'retry' ? 'Retrying…' : 'Retry'}
                          </button>
                        )}
                        {(job.status === 'queued' || job.status === 'running') && (
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={pending !== undefined || cancelling}
                            aria-label={`Cancel ${job.kind} ${job.id}`}
                            onClick={() => void cancelJob(job)}
                          >
                            {cancelling || pending === 'cancel' ? 'Cancelling…' : 'Cancel'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="admin-jobs-footer">
          <span>
            {query.isPending
              ? 'Loading…'
              : `Showing ${items.length} ${items.length === 1 ? 'job' : 'jobs'}`}
          </span>
          <button
            type="button"
            className="secondary-button"
            disabled={!query.hasNextPage || query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {query.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        </div>

        <p role="status" className={statusMessage ? 'muted' : 'sr-only'}>{statusMessage}</p>
      </section>
    </div>
  );
}
