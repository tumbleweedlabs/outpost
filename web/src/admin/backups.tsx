import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Database, Info, XCircle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { DateTime, ListStatus } from '../account/pagination';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { formatSize } from '../drive/views';
import { startAdminEventStream } from './events';
import './backups.css';

type BackupItem = components['schemas']['AdminBackupItem'];
type BackupSchedule = components['schemas']['AdminBackupSchedule'];

interface BackupUpdatedPayload {
  run_id?: string;
  job_id?: string;
  kind?: BackupItem['kind'];
  status?: BackupItem['status'];
  archive_name?: string;
  error?: string;
}

const KIND_LABELS: Record<BackupItem['kind'], string> = {
  scheduled: 'Scheduled',
  manual: 'Manual',
  'pre-migration': 'Pre-migration',
};

function formatScheduleCadence(schedule: BackupSchedule): string {
  if (!schedule.enabled) return 'Disabled';
  if (schedule.interval_hours === 24) return 'Daily (every 24 hours)';
  if (schedule.interval_hours === 1) return 'Every hour';
  return `Every ${schedule.interval_hours} hours`;
}

export function AdminBackups({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const triggerAction = useAction();
  const retryKey = useRef<string | null>(null);
  const [pendingJobID, setPendingJobID] = useState<string | null>(null);
  const pendingJobIDRef = useRef<string | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [jobFailure, setJobFailure] = useState<Error | null>(null);

  pendingJobIDRef.current = pendingJobID;

  const queryKey = useMemo(() => ['admin', 'backups', userID] as const, [userID]);

  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      requireData(
        await apiClient.GET('/api/v1/admin/backups', {
          signal,
          params: { query: { cursor: pageParam } },
        }),
      ),
    getNextPageParam: (page) => (page.has_more ? (page.next_cursor ?? undefined) : undefined),
    refetchInterval: pendingJobID ? 3000 : false,
  });

  const items = useMemo(
    () => query.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [query.data],
  );
  const list = { ...query, items };
  const schedule = query.data?.pages[0]?.schedule;
  const lastScheduled = schedule?.last_scheduled_run;

  useEffect(() => {
    return startAdminEventStream({
      status() {},
      opened(reconnected) {
        if (reconnected) {
          void queryClient.invalidateQueries({ queryKey });
        }
      },
      event(ev) {
        if (ev.event !== 'backup.updated') return;
        let payload: BackupUpdatedPayload | undefined;
        try {
          payload = JSON.parse(ev.data) as BackupUpdatedPayload;
        } catch {
          payload = undefined;
        }
        if (payload?.job_id && payload.job_id === pendingJobIDRef.current) {
          setPendingJobID(null);
          if (payload.status === 'succeeded') {
            setJobFailure(null);
            setStatusMessage(
              payload.archive_name
                ? `Manual backup ${payload.archive_name} written to the Instance's disk.`
                : "Manual backup written to the Instance's disk.",
            );
          } else if (payload.status === 'failed') {
            setStatusMessage('');
            setJobFailure(
              new Error(payload.error || 'Manual backup failed. Check the Outpost logs.'),
            );
          }
        }
        void queryClient.invalidateQueries({ queryKey });
      },
      ended() {},
    });
  }, [queryClient, queryKey]);

  useEffect(() => {
    if (!pendingJobID) return;
    const finished = items.find((item) => item.job_id === pendingJobID);
    if (!finished) return;
    setPendingJobID(null);
    if (finished.status === 'succeeded') {
      setJobFailure(null);
      setStatusMessage(`Manual backup ${finished.archive} written to the Instance's disk.`);
    } else {
      setStatusMessage('');
      setJobFailure(new Error(finished.detail || 'Manual backup failed. Check the Outpost logs.'));
    }
  }, [items, pendingJobID]);

  function triggerBackup() {
    if (pendingJobID) return;
    setJobFailure(null);
    void triggerAction.run(async () => {
      const key = (retryKey.current ??= newIdempotencyKey());
      const accepted = requireData(
        await apiClient.POST('/api/v1/admin/backups', {
          params: { header: { 'Idempotency-Key': key } },
        }),
      );
      retryKey.current = null;
      setPendingJobID(accepted.job_id);
      setStatusMessage('Manual backup queued…');
      void queryClient.invalidateQueries({ queryKey });
    });
  }

  const busy = triggerAction.pending || pendingJobID !== null;

  return (
    <div className="admin-backups" data-testid="admin-backups">
      <section className="admin-backups-panel" aria-labelledby="backups-schedule-title">
        <div className="admin-backups-header">
          <div className="admin-backups-heading">
            <h2 id="backups-schedule-title">Backups</h2>
          </div>
          <button
            type="button"
            className="primary-button"
            onClick={triggerBackup}
            disabled={busy}
            aria-busy={busy || undefined}
          >
            <Database size={15} aria-hidden="true" /> {busy ? 'Backing up…' : 'Back up now'}
          </button>
        </div>

        {lastScheduled?.status === 'failed' && (
          <div className="admin-backups-alert" role="alert" data-testid="backups-failure-alert">
            <AlertTriangle size={16} aria-hidden="true" />
            <div>
              <strong>Last scheduled backup failed</strong> (
              <DateTime value={lastScheduled.finished_at} />
              ). {lastScheduled.error || 'Check the Outpost logs for details.'}
            </div>
          </div>
        )}

        <ActionError error={triggerAction.error ?? jobFailure} />

        <p className="admin-backups-note" role="note">
          <Info size={16} aria-hidden="true" />
          <span>
            Archives contain a verified snapshot of the SQLite database and manifest on the
            Instance's disk. They leave out the Master Key and Storage Backend files, and cannot be
            downloaded through the browser. Restore from the command line with{' '}
            <code>outpost restore &lt;archive&gt;</code>.
          </span>
        </p>

        {schedule && (
          <dl className="profile-details" data-testid="backups-schedule-details">
            <div>
              <dt>Schedule</dt>
              <dd>
                <span>
                  {formatScheduleCadence(schedule)}
                  {schedule.enabled && schedule.next_run_at && (
                    <>
                      {' '}
                      · Next run <DateTime value={schedule.next_run_at} />
                    </>
                  )}
                </span>
                <small className="config-lock">Managed by config</small>
              </dd>
            </div>
            <div>
              <dt>Retention</dt>
              <dd>
                Keep newest {schedule.keep_scheduled} scheduled · Keep newest{' '}
                {schedule.keep_pre_migration} pre-migration
                <small className="config-lock">Managed by config</small>
              </dd>
            </div>
            <div>
              <dt>Backup folder</dt>
              <dd>
                <code>{schedule.backup_dir}</code>
                <small className="config-lock">Managed by config</small>
              </dd>
            </div>
            <div>
              <dt>Last scheduled run</dt>
              <dd>
                {lastScheduled ? (
                  <div className="admin-backups-last-run">
                    <span className="admin-backups-badge" data-status={lastScheduled.status}>
                      {lastScheduled.status === 'succeeded' ? (
                        <>
                          <CheckCircle2 size={13} aria-hidden="true" /> Succeeded
                        </>
                      ) : (
                        <>
                          <XCircle size={13} aria-hidden="true" /> Failed
                        </>
                      )}
                    </span>
                    <DateTime value={lastScheduled.finished_at} />
                    {lastScheduled.status === 'failed' && lastScheduled.error && (
                      <div className="admin-backups-detail">{lastScheduled.error}</div>
                    )}
                  </div>
                ) : schedule.enabled ? (
                  'Not run yet'
                ) : (
                  'Disabled'
                )}
              </dd>
            </div>
          </dl>
        )}

        <p role="status" className={statusMessage ? 'muted' : 'sr-only'}>
          {statusMessage}
        </p>
      </section>

      <section
        className="admin-backups-panel"
        aria-labelledby="backups-list-title"
        data-testid="backups-archive-list"
      >
        <div className="admin-backups-header">
          <h2 id="backups-list-title">Backup archives</h2>
          <span className="muted">Stored on the Instance's disk only</span>
        </div>

        {items.length > 0 && (
          <div
            className="admin-backups-table-wrap"
            role="region"
            aria-labelledby="backups-list-title"
          >
            <table className="admin-backups-table">
              <caption>Database backup archives and scheduled run results</caption>
              <thead>
                <tr>
                  <th scope="col">Archive</th>
                  <th scope="col">Created</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Size</th>
                  <th scope="col">Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((backup) => (
                  <tr key={backup.id}>
                    <th scope="row">
                      <div>{backup.archive}</div>
                      {backup.detail && <div className="admin-backups-detail">{backup.detail}</div>}
                    </th>
                    <td data-label="Created">
                      <DateTime value={backup.created_at} />
                    </td>
                    <td data-label="Kind">{KIND_LABELS[backup.kind]}</td>
                    <td data-label="Size">
                      {backup.on_disk || backup.size_bytes > 0
                        ? formatSize(backup.size_bytes)
                        : '—'}
                    </td>
                    <td data-label="Status">
                      <span className="admin-backups-badge" data-status={backup.status}>
                        {backup.status === 'succeeded' ? (
                          <>
                            <CheckCircle2 size={13} aria-hidden="true" /> Succeeded
                          </>
                        ) : (
                          <>
                            <XCircle size={13} aria-hidden="true" /> Failed
                          </>
                        )}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <ListStatus
          list={list}
          empty="No backups on disk yet. Press Back up now to write a database archive to the Instance's disk."
          testID="admin-backups-list-end"
        />
      </section>
    </div>
  );
}
