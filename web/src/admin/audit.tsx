import { useInfiniteQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { ActionError, Field, SelectField, submit, value } from '../account/controls';
import { DateTime } from '../account/pagination';
import './audit.css';

type AuditEntry = components['schemas']['AdminAuditLogEntry'];

interface AuditFilters {
  action: string;
  actor: string;
  from: string;
  to: string;
}

const EMPTY_FILTERS: AuditFilters = { action: '', actor: '', from: '', to: '' };

function buildExportURL(format: 'json' | 'csv', filters: AuditFilters, timezone: string, check = false): string {
  const params = new URLSearchParams({ format, timezone });
  if (filters.action) params.set('action', filters.action);
  if (filters.actor) params.set('actor', filters.actor);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (check) params.set('check', 'true');
  return `/api/v1/admin/audit-log/export?${params.toString()}`;
}

function formatTarget(entry: AuditEntry): string {
  if (entry.target_type && entry.target_id) {
    return `${entry.target_type}: ${entry.target_id}`;
  }
  return entry.target_type || entry.target_id || '—';
}

function formatClientAddress(entry: AuditEntry): string {
  if (entry.client_ip) return entry.client_ip;
  if (entry.actor_type === 'cli' || entry.actor_type === 'env') return 'local';
  return '—';
}

export function AdminAudit({ userID }: { userID: string }) {
  const timezone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', []);
  const [actionInput, setActionInput] = useState('');
  const [actorInput, setActorInput] = useState('');
  const [fromInput, setFromInput] = useState('');
  const [toInput, setToInput] = useState('');
  const [filters, setFilters] = useState<AuditFilters>(EMPTY_FILTERS);
  const [exportingFormat, setExportingFormat] = useState<'json' | 'csv' | null>(null);
  const [exportStatus, setExportStatus] = useState('');
  const [exportError, setExportError] = useState<Error | null>(null);
  const exportRequest = useRef<AbortController | null>(null);

  useEffect(() => () => exportRequest.current?.abort(), []);

  const dateRangeError = useMemo(
    () => (fromInput && toInput && fromInput > toInput ? new Error('From date must not be after To date.') : null),
    [fromInput, toInput],
  );

  const query = useInfiniteQuery({
    queryKey: ['admin', 'audit-log', userID, timezone, filters],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/admin/audit-log', {
      signal,
      params: {
        query: {
          cursor: pageParam,
          action: filters.action || undefined,
          actor: filters.actor || undefined,
          from: filters.from || undefined,
          to: filters.to || undefined,
          timezone,
        },
      },
    })),
    getNextPageParam: (page) => (page.has_more ? page.next_cursor ?? undefined : undefined),
  });
  const items = useMemo(() => query.data?.pages.flatMap((page) => page.items ?? []) ?? [], [query.data]);
  const list = { ...query, items };

  const retentionDays = list.data?.pages[0]?.retention_days ?? 90;

  const actions = useMemo(() => {
    const known = list.data?.pages[0]?.actions ?? [];
    if (actionInput && !known.includes(actionInput)) {
      return [...known, actionInput].sort();
    }
    return known;
  }, [list.data, actionInput]);

  function applyFilters(next: AuditFilters) {
    setFilters(next);
    setExportStatus('');
    setExportError(null);
  }

  async function exportEntries(format: 'json' | 'csv') {
    if (exportRequest.current || dateRangeError) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExportingFormat(format);
    setExportStatus('');
    setExportError(null);
    try {
      const response = await fetch(buildExportURL(format, filters, timezone, true), {
        credentials: 'same-origin',
        signal: controller.signal,
      });
      if (!response.ok) {
        checkResponse({ response, error: await response.json().catch(() => undefined) });
      }
      if (response.status !== 204) {
        await response.body?.cancel();
        throw new Error('Unexpected export check response');
      }
      controller.signal.throwIfAborted();

      // Hand the transfer to the browser so large exports stream straight to disk.
      const link = document.createElement('a');
      link.href = buildExportURL(format, filters, timezone);
      link.download = `outpost-audit-log.${format}`;
      link.click();
      setExportStatus(`Export started as ${format.toUpperCase()}.`);
    } catch (error) {
      if (!controller.signal.aborted) {
        setExportError(error instanceof APIError ? error : new Error('Could not start the audit log export. Try again.'));
      }
    } finally {
      exportRequest.current = null;
      setExportingFormat(null);
    }
  }

  return (
    <div className="admin-audit" data-testid="admin-audit">
      <section className="admin-audit-panel" aria-labelledby="audit-title">
        <div className="admin-audit-header">
          <div className="admin-audit-heading">
            <h2 id="audit-title">Audit log</h2>
          </div>
          <div className="admin-audit-export">
            <button
              type="button"
              className="secondary-button"
              disabled={exportingFormat !== null || dateRangeError !== null}
              onClick={() => void exportEntries('json')}
            >
              <Download size={14} aria-hidden="true" />
              {exportingFormat === 'json' ? 'Exporting JSON…' : 'Export JSON'}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={exportingFormat !== null || dateRangeError !== null}
              onClick={() => void exportEntries('csv')}
            >
              <Download size={14} aria-hidden="true" />
              {exportingFormat === 'csv' ? 'Exporting CSV…' : 'Export CSV'}
            </button>
          </div>
        </div>

        <p className="muted">
          Read-only record of security and administration events, newest first. Entries older than {retentionDays} days
          are pruned automatically.
        </p>

        <search aria-label="Filter audit log">
          <form
            className="admin-audit-filter-form"
            method="get"
            onSubmit={submit((form) => {
              const next: AuditFilters = {
                action: value(form, 'audit_action'),
                actor: value(form, 'audit_actor').trim(),
                from: value(form, 'audit_from'),
                to: value(form, 'audit_to'),
              };
              setActionInput(next.action);
              setActorInput(next.actor);
              setFromInput(next.from);
              setToInput(next.to);
              if (next.from && next.to && next.from > next.to) return;
              applyFilters(next);
            })}
          >
            <SelectField
              label="Action"
              name="audit_action"
              value={actionInput}
              onChange={(event) => {
                const nextAction = event.currentTarget.value;
                setActionInput(nextAction);
                if (!fromInput || !toInput || fromInput <= toInput) {
                  applyFilters({
                    action: nextAction,
                    actor: actorInput.trim(),
                    from: fromInput,
                    to: toInput,
                  });
                }
              }}
            >
              <option value="">All actions</option>
              {actions.map((action) => <option key={action} value={action}>{action}</option>)}
            </SelectField>
            <Field
              label="Actor"
              name="audit_actor"
              type="search"
              value={actorInput}
              onChange={(event) => setActorInput(event.currentTarget.value)}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              hint="User email, username, ID, or cli"
            />
            <Field
              label="From date"
              name="audit_from"
              type="date"
              value={fromInput}
              max={toInput || undefined}
              onChange={(event) => {
                const nextFrom = event.currentTarget.value;
                setFromInput(nextFrom);
                if (!nextFrom || !toInput || nextFrom <= toInput) {
                  applyFilters({
                    action: actionInput,
                    actor: actorInput.trim(),
                    from: nextFrom,
                    to: toInput,
                  });
                }
              }}
            />
            <Field
              label="To date"
              name="audit_to"
              type="date"
              value={toInput}
              min={fromInput || undefined}
              onChange={(event) => {
                const nextTo = event.currentTarget.value;
                setToInput(nextTo);
                if (!fromInput || !nextTo || fromInput <= nextTo) {
                  applyFilters({
                    action: actionInput,
                    actor: actorInput.trim(),
                    from: fromInput,
                    to: nextTo,
                  });
                }
              }}
            />
            <div className="admin-audit-filter-actions">
              <button type="submit" className="primary-button">Apply filters</button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  setActionInput('');
                  setActorInput('');
                  setFromInput('');
                  setToInput('');
                  applyFilters(EMPTY_FILTERS);
                }}
              >
                Clear
              </button>
            </div>
          </form>
        </search>

        <ActionError error={dateRangeError} />
        <ActionError error={list.error} />
        <ActionError error={exportError} />
        {list.error && !list.items.length && (
          <div>
            <button type="button" className="secondary-button" onClick={() => void list.refetch()}>
              Retry
            </button>
          </div>
        )}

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
              {list.isPending ? (
                <tr>
                  <td colSpan={5} className="muted">Loading audit entries…</td>
                </tr>
              ) : list.items.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted">No audit entries match the current filters.</td>
                </tr>
              ) : list.items.map((entry) => (
                <tr key={entry.id}>
                  <th scope="row"><DateTime value={entry.created_at} /></th>
                  <td data-label="Actor" className="admin-audit-actor">
                    {entry.actor_type === 'cli' || entry.actor_type === 'env' || entry.actor_type === 'system'
                      ? <span className="admin-audit-actor-cli">{entry.actor_id}</span>
                      : entry.actor_email
                        ? <span title={entry.actor_id}>{entry.actor_email}</span>
                        : entry.actor_id}
                  </td>
                  <td data-label="Action" className="admin-audit-action">{entry.action}</td>
                  <td data-label="Target" className="admin-audit-target">{formatTarget(entry)}</td>
                  <td data-label="Client address" className="admin-audit-ip">{formatClientAddress(entry)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="admin-audit-footer">
          <span>
            {list.isPending
              ? 'Loading…'
              : `Showing ${list.items.length} ${list.items.length === 1 ? 'entry' : 'entries'}`}
          </span>
          <button
            type="button"
            className="secondary-button"
            disabled={!list.hasNextPage || list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()}
          >
            {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </button>
        </div>

        <p role="status" className={exportStatus ? 'muted' : 'sr-only'}>{exportStatus}</p>
      </section>
    </div>
  );
}
