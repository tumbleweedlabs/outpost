import { Download } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Field, SelectField, submit, value } from '../account/controls';
import { DateTime } from '../account/pagination';
import './audit.css';

interface AuditEntry {
  id: string;
  createdAt: string;
  actor: string;
  actorKind: 'user' | 'cli';
  action: string;
  target: string;
  clientIP: string;
}

const SAMPLE_ENTRIES: AuditEntry[] = [
  {
    id: 'aud_01j8k307',
    createdAt: '2026-12-02T22:10:00Z',
    actor: 'admin@example.test',
    actorKind: 'user',
    action: 'admin.backup.created',
    target: 'outpost-backup-2026-12-02T221000Z.tar.gz',
    clientIP: '192.0.2.14',
  },
  {
    id: 'aud_01j8k306',
    createdAt: '2026-12-02T21:42:00Z',
    actor: 'admin@example.test',
    actorKind: 'user',
    action: 'admin.job.retried',
    target: 'job_01j8k201 (mail.sync)',
    clientIP: '192.0.2.14',
  },
  {
    id: 'aud_01j8k305',
    createdAt: '2026-12-02T20:15:00Z',
    actor: 'admin@example.test',
    actorKind: 'user',
    action: 'admin.smtp.updated',
    target: 'instance.smtp',
    clientIP: '192.0.2.14',
  },
  {
    id: 'aud_01j8k304',
    createdAt: '2026-12-02T18:30:00Z',
    actor: 'cli',
    actorKind: 'cli',
    action: 'cli.keys.rotated',
    target: 'instance.master_key',
    clientIP: 'local',
  },
  {
    id: 'aud_01j8k303',
    createdAt: '2026-12-01T16:05:00Z',
    actor: 'admin@example.test',
    actorKind: 'user',
    action: 'admin.invite.created',
    target: 'inv_01j8k190',
    clientIP: '198.51.100.8',
  },
  {
    id: 'aud_01j8k302',
    createdAt: '2026-11-30T11:20:00Z',
    actor: 'admin@example.test',
    actorKind: 'user',
    action: 'admin.user.created',
    target: 'usr_01j8k144',
    clientIP: '198.51.100.8',
  },
  {
    id: 'aud_01j8k301',
    createdAt: '2026-11-29T09:12:00Z',
    actor: 'cli',
    actorKind: 'cli',
    action: 'cli.restore.completed',
    target: 'outpost-backup-2026-11-29T030000Z.tar.gz',
    clientIP: 'local',
  },
];

const ACTIONS = [
  'admin.backup.created',
  'admin.invite.created',
  'admin.job.retried',
  'admin.smtp.updated',
  'admin.user.created',
  'cli.keys.rotated',
  'cli.restore.completed',
] as const;

function csvEscape(cell: string) {
  if (/[",\n\r]/.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

export function AdminAudit({ userID: _userID }: { userID: string }) {
  const [actionFilter, setActionFilter] = useState('all');
  const [actorFilter, setActorFilter] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [exportStatus, setExportStatus] = useState('');

  const filtered = useMemo(() => SAMPLE_ENTRIES.filter((entry) => {
    if (actionFilter !== 'all' && entry.action !== actionFilter) return false;
    if (actorFilter && !entry.actor.toLowerCase().includes(actorFilter.toLowerCase())) return false;
    const entryDate = entry.createdAt.slice(0, 10);
    if (fromDate && entryDate < fromDate) return false;
    if (toDate && entryDate > toDate) return false;
    return true;
  }), [actionFilter, actorFilter, fromDate, toDate]);

  function exportEntries(format: 'json' | 'csv') {
    const content = format === 'json'
      ? JSON.stringify(filtered, null, 2)
      : [
          'id,created_at,actor,action,target,client_ip',
          ...filtered.map((entry) => [
            entry.id, entry.createdAt, entry.actor, entry.action, entry.target, entry.clientIP,
          ].map(csvEscape).join(',')),
        ].join('\n');
    const blob = new Blob([content], { type: format === 'json' ? 'application/json' : 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `outpost-audit-placeholder.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
    setExportStatus(`Exported ${filtered.length} placeholder audit ${filtered.length === 1 ? 'entry' : 'entries'} as ${format.toUpperCase()}.`);
  }

  return (
    <div className="admin-audit" data-testid="admin-audit">
      <section className="admin-audit-panel" aria-labelledby="audit-title">
        <div className="admin-audit-header">
          <div className="admin-audit-heading">
            <h2 id="audit-title">Audit log</h2>
            <span className="admin-audit-badge">Placeholder data</span>
          </div>
          <div className="admin-audit-export">
            <button type="button" className="secondary-button" onClick={() => exportEntries('json')}>
              <Download size={14} aria-hidden="true" /> Export JSON
            </button>
            <button type="button" className="secondary-button" onClick={() => exportEntries('csv')}>
              <Download size={14} aria-hidden="true" /> Export CSV
            </button>
          </div>
        </div>

        <p className="muted">
          Read-only record of security and administration events, newest first. Entries older than 90 days are pruned
          automatically.
        </p>

        <search aria-label="Filter audit log">
          <form
            className="admin-audit-filter-form"
            method="get"
            onSubmit={submit((form) => {
              setActionFilter(value(form, 'audit_action') || 'all');
              setActorFilter(value(form, 'audit_actor').trim());
              setFromDate(value(form, 'audit_from'));
              setToDate(value(form, 'audit_to'));
              setExportStatus('');
            })}
          >
            <SelectField
              label="Action"
              name="audit_action"
              value={actionFilter}
              onChange={(event) => setActionFilter(event.currentTarget.value)}
            >
              <option value="all">All actions</option>
              {ACTIONS.map((action) => <option key={action} value={action}>{action}</option>)}
            </SelectField>
            <Field
              label="Actor"
              name="audit_actor"
              type="search"
              value={actorFilter}
              onChange={(event) => setActorFilter(event.currentTarget.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              hint="User email or cli"
            />
            <Field
              label="From date"
              name="audit_from"
              type="date"
              value={fromDate}
              onChange={(event) => setFromDate(event.currentTarget.value)}
            />
            <Field
              label="To date"
              name="audit_to"
              type="date"
              value={toDate}
              onChange={(event) => setToDate(event.currentTarget.value)}
            />
            <div className="admin-audit-filter-actions">
              <button type="submit" className="primary-button">Apply filters</button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  setActionFilter('all');
                  setActorFilter('');
                  setFromDate('');
                  setToDate('');
                  setExportStatus('');
                }}
              >
                Clear
              </button>
            </div>
          </form>
        </search>

        <div
          className="admin-audit-table-wrap"
          tabIndex={0}
          role="region"
          aria-labelledby="audit-title"
        >
          <table className="admin-audit-table">
            <caption>Instance security and administration audit log</caption>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Actor</th>
                <th scope="col">Action</th>
                <th scope="col">Target</th>
                <th scope="col">Client address</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted">No audit entries match the current filters.</td>
                </tr>
              ) : filtered.map((entry) => (
                <tr key={entry.id}>
                  <th scope="row"><DateTime value={entry.createdAt} /></th>
                  <td data-label="Actor">
                    {entry.actorKind === 'cli'
                      ? <span className="admin-audit-actor-cli">cli</span>
                      : entry.actor}
                  </td>
                  <td data-label="Action" className="admin-audit-action">{entry.action}</td>
                  <td data-label="Target">{entry.target}</td>
                  <td data-label="Client address" className="admin-audit-ip">{entry.clientIP}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="admin-audit-footer">
          <span>Showing {filtered.length} of {SAMPLE_ENTRIES.length} sample entries</span>
          <button type="button" className="secondary-button" disabled>Load more</button>
        </div>

        <p role="status" className={exportStatus ? 'muted' : 'sr-only'}>{exportStatus}</p>
      </section>
    </div>
  );
}
