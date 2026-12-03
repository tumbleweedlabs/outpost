import { CheckCircle2, Database, Info, XCircle } from 'lucide-react';
import { useState } from 'react';
import { DateTime } from '../account/pagination';
import './backups.css';

interface BackupRecord {
  id: string;
  archive: string;
  createdAt: string;
  kind: 'scheduled' | 'manual' | 'pre-migration';
  size: string;
  status: 'succeeded' | 'failed';
  detail?: string;
}

const INITIAL_BACKUPS: BackupRecord[] = [
  {
    id: 'bak_01j8k404',
    archive: 'outpost-backup-2026-12-02T030000Z.tar.gz',
    createdAt: '2026-12-02T03:00:00Z',
    kind: 'scheduled',
    size: '142 MiB',
    status: 'succeeded',
  },
  {
    id: 'bak_01j8k403',
    archive: 'outpost-backup-2026-12-01T191500Z.tar.gz',
    createdAt: '2026-12-01T19:15:00Z',
    kind: 'manual',
    size: '141 MiB',
    status: 'succeeded',
  },
  {
    id: 'bak_01j8k402',
    archive: 'scheduled-run-2026-12-01T030000Z',
    createdAt: '2026-12-01T03:00:00Z',
    kind: 'scheduled',
    size: '—',
    status: 'failed',
    detail: 'Temporary disk write check failed (sample error state)',
  },
  {
    id: 'bak_01j8k401',
    archive: 'pre-migration-00042-2026-11-28T102200Z.tar.gz',
    createdAt: '2026-11-28T10:22:00Z',
    kind: 'pre-migration',
    size: '136 MiB',
    status: 'succeeded',
  },
];

const KIND_LABELS: Record<BackupRecord['kind'], string> = {
  scheduled: 'Scheduled',
  manual: 'Manual',
  'pre-migration': 'Pre-migration',
};

export function AdminBackups({ userID: _userID }: { userID: string }) {
  const [backups, setBackups] = useState<BackupRecord[]>(INITIAL_BACKUPS);
  const [statusMessage, setStatusMessage] = useState('');

  function triggerBackup() {
    const now = new Date();
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const archive = `outpost-backup-${stamp}.tar.gz`;
    setBackups((current) => [
      {
        id: `bak_01j8k${410 + current.length}`,
        archive,
        createdAt: now.toISOString(),
        kind: 'manual',
        size: '142 MiB',
        status: 'succeeded',
      },
      ...current,
    ]);
    setStatusMessage(`Manual backup ${archive} written to server disk (placeholder action).`);
  }

  return (
    <div className="admin-backups" data-testid="admin-backups">
      <section className="admin-backups-panel" aria-labelledby="backups-schedule-title">
        <div className="admin-backups-header">
          <div className="admin-backups-heading">
            <h2 id="backups-schedule-title">Backups</h2>
            <span className="admin-backups-badge">Placeholder data</span>
          </div>
          <button type="button" className="primary-button" onClick={triggerBackup}>
            <Database size={15} aria-hidden="true" /> Back up now
          </button>
        </div>

        <p className="admin-backups-note" role="note">
          <Info size={16} aria-hidden="true" />
          <span>
            Archives contain a verified snapshot of the SQLite database and manifest on server disk. They leave out
            the Master Key and Storage Backend files, and cannot be downloaded through the browser. Restore from the
            command line with <code>outpost restore &lt;archive&gt;</code>.
          </span>
        </p>

        <dl className="profile-details" data-testid="backups-schedule-details">
          <div>
            <dt>Schedule</dt>
            <dd>
              Daily at 03:00 UTC
              <small className="config-lock">Managed by config</small>
            </dd>
          </div>
          <div>
            <dt>Retention</dt>
            <dd>
              Keep newest 7 scheduled · Keep newest 5 pre-migration
              <small className="config-lock">Managed by config</small>
            </dd>
          </div>
          <div>
            <dt>Backup folder</dt>
            <dd>
              <code>/var/lib/outpost/backups</code>
              <small className="config-lock">Managed by config</small>
            </dd>
          </div>
          <div>
            <dt>Last scheduled run</dt>
            <dd>Succeeded · Dec 2, 2026</dd>
          </div>
        </dl>

        <p role="status" className={statusMessage ? 'muted' : 'sr-only'}>{statusMessage}</p>
      </section>

      <section className="admin-backups-panel" aria-labelledby="backups-list-title" data-testid="backups-archive-list">
        <div className="admin-backups-header">
          <h2 id="backups-list-title">Backup archives</h2>
          <span className="muted">Stored on server disk only</span>
        </div>

        <div
          className="admin-backups-table-wrap"
          tabIndex={0}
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
              {backups.map((backup) => (
                <tr key={backup.id}>
                  <th scope="row">
                    <div>{backup.archive}</div>
                    {backup.detail && <div className="admin-backups-detail">{backup.detail}</div>}
                  </th>
                  <td data-label="Created"><DateTime value={backup.createdAt} /></td>
                  <td data-label="Kind">{KIND_LABELS[backup.kind]}</td>
                  <td data-label="Size">{backup.size}</td>
                  <td data-label="Status">
                    <span className="admin-backups-badge" data-status={backup.status}>
                      {backup.status === 'succeeded'
                        ? <><CheckCircle2 size={13} aria-hidden="true" /> Succeeded</>
                        : <><XCircle size={13} aria-hidden="true" /> Failed</>}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
