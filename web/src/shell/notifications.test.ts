import { describe, expect, it } from 'vitest';
import type { components } from '../api/schema';
import type { MailAccount } from '../mail/api';
import {
  buildAdminStorageNotifications,
  buildAdminSystemNotifications,
  buildCalendarReminderNotifications,
  buildMailSyncNotifications,
  buildSyncConnectionNotifications,
  buildWorkspaceStorageNotifications,
  filterDismissedNotifications,
  groupNotifications,
  highestNotificationTone,
  pruneDismissedForLoadedSources,
  type NotificationItem,
} from './notifications';

type StorageUsage = components['schemas']['StorageUsage'];
type InstanceStorageUsage = components['schemas']['InstanceStorageUsage'];
type SyncConnection = components['schemas']['SyncConnectionResource'];

function makeMailAccount(overrides: Partial<MailAccount> = {}): MailAccount {
  return {
    id: 'acc_1',
    name: 'Work',
    email: 'work@example.test',
    color: '#2563eb',
    provider: 'custom',
    auth_kind: 'password',
    imap_host: 'imap.example.test',
    imap_port: 993,
    imap_security: 'tls',
    imap_username: 'work@example.test',
    has_smtp: true,
    state: 'ready',
    include_in_all_inboxes: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  } as MailAccount;
}

function makeSyncConnection(overrides: Partial<SyncConnection> = {}): SyncConnection {
  return {
    id: 'conn_1',
    kind: 'caldav',
    calendar_id: '',
    name: 'Fastmail',
    origin: 'https://caldav.fastmail.com',
    state: 'ready',
    refreshable: true,
    ...overrides,
  };
}

describe('workspace notification builders', () => {
  it('builds workspace storage warnings for warning and exceeded statuses only', () => {
    const base: StorageUsage = {
      total_bytes: 900_000,
      threshold_bytes: 1_000_000,
      status: 'normal',
      categories: [],
    };
    expect(buildWorkspaceStorageNotifications(base)).toEqual([]);
    expect(buildWorkspaceStorageNotifications({ ...base, status: 'unlimited' })).toEqual([]);

    const warn = buildWorkspaceStorageNotifications({ ...base, status: 'warning' });
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatchObject({
      id: 'storage:workspace',
      revision: 'warning',
      group: 'storage',
      tone: 'warn',
      destination: { to: '/settings/storage' },
    });

    const exceeded = buildWorkspaceStorageNotifications({ ...base, status: 'exceeded' });
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]).toMatchObject({
      id: 'storage:workspace',
      revision: 'exceeded',
      tone: 'error',
    });
  });

  it('builds admin storage notifications with escalation-sensitive revisions', () => {
    const base: InstanceStorageUsage = {
      total_bytes: 2_000_000,
      warning_workspaces: 0,
      exceeded_workspaces: 0,
      categories: [],
    };
    expect(buildAdminStorageNotifications(base)).toEqual([]);

    const approaching = buildAdminStorageNotifications({ ...base, warning_workspaces: 1 });
    expect(approaching[0]).toMatchObject({
      id: 'storage:admin',
      revision: '1:0',
      tone: 'warn',
      detail: '1 approaching',
      destination: { to: '/admin/storage' },
    });

    const mixed = buildAdminStorageNotifications({ ...base, warning_workspaces: 1, exceeded_workspaces: 2 });
    expect(mixed[0]).toMatchObject({
      id: 'storage:admin',
      revision: '1:2',
      tone: 'error',
      detail: '1 approaching · 2 reached',
    });
  });

  it('builds routine admin insecure HTTP notices', () => {
    expect(buildAdminSystemNotifications({ insecure_http_warning: false })).toEqual([]);
    const items = buildAdminSystemNotifications({ insecure_http_warning: true });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'admin:insecure-http',
      group: 'admin',
      tone: 'warn',
      destination: { to: '/admin/system' },
    });
  });

  it('builds Mail reconnect and error alerts with direct reconnect hash links', () => {
    const accounts = [
      makeMailAccount({ id: 'acc_ok', state: 'ready' }),
      makeMailAccount({
        id: 'acc_reauth',
        name: 'Personal',
        email: 'me@example.test',
        state: 'reauthorization_required',
        last_error: 'Authentication failed',
      }),
      makeMailAccount({
        id: 'acc_err',
        name: 'work@example.test',
        email: 'work@example.test',
        state: 'error',
        last_error: 'IMAP server timed out',
      }),
    ];
    const items = buildMailSyncNotifications(accounts);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'mail:acc_reauth',
      group: 'sync',
      tone: 'error',
      title: 'Personal (me@example.test)',
      actionLabel: 'Reconnect',
      destination: {
        to: '/settings/mail/$accountId',
        params: { accountId: 'acc_reauth' },
        hash: 'reconnect-acc_reauth',
      },
    });
    expect(items[1]).toMatchObject({
      id: 'mail:acc_err',
      title: 'work@example.test',
      actionLabel: 'Fix',
      destination: {
        to: '/settings/mail/$accountId',
        params: { accountId: 'acc_err' },
        hash: undefined,
      },
    });
  });

  it('builds DAV/provider sync error alerts and skips actively syncing connections', () => {
    const connections = [
      makeSyncConnection({ id: 'c_ok', state: 'ready' }),
      makeSyncConnection({ id: 'c_running', state: 'error', job_status: 'running' }),
      makeSyncConnection({
        id: 'c_reauth',
        name: 'Google Calendar',
        state: 'reauthorization_required',
        detail: 'Token revoked',
      }),
      makeSyncConnection({
        id: 'c_fail',
        name: 'Team Feed',
        kind: 'ical_feed',
        state: 'error',
        job_status: 'failed',
        detail: 'HTTP 503',
      }),
    ];
    const items = buildSyncConnectionNotifications(connections);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'sync:c_reauth',
      group: 'sync',
      title: 'Google Calendar',
      actionLabel: 'Sign in again',
      detail: 'Reauthorize to resume sync · Token revoked',
      destination: { to: '/settings/calendar-contacts/$connectionId', params: { connectionId: 'c_reauth' } },
    });
    expect(items[1]).toMatchObject({
      id: 'sync:c_fail',
      title: 'Team Feed',
      actionLabel: 'Fix',
      detail: 'Sync failed · HTTP 503',
    });
  });

  it('builds unacknowledged Calendar reminder alerts linked to the due occurrence', () => {
    const items = buildCalendarReminderNotifications([
      {
        key: '["evt_1","2027-03-10T10:00:00Z","2027-03-10T09:45:00Z"]',
        due: Date.parse('2027-03-10T09:45:00Z'),
        reminder: {
          event_id: 'evt_1',
          recurrence_id: '2027-03-10T10:00:00Z',
          summary: 'Standup',
          date: '2027-03-10',
          due_at: ['2027-03-10T09:45:00Z'],
        } as components['schemas']['CalendarReminderResource'],
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      group: 'calendar',
      tone: 'info',
      title: 'Standup',
      calendarReminderKey: '["evt_1","2027-03-10T10:00:00Z","2027-03-10T09:45:00Z"]',
      destination: {
        to: '/calendar',
        search: { date: '2027-03-10', view: 'agenda', event: 'evt_1', occurrence: '2027-03-10T10:00:00Z' },
      },
    });
  });
});

describe('notification filtering, grouping, tone, and dismissal pruning', () => {
  const sampleItems: NotificationItem[] = [
    {
      id: 'admin:insecure-http',
      revision: 'insecure-http',
      group: 'admin',
      tone: 'warn',
      title: 'Insecure HTTP',
      detail: 'Use HTTPS',
      actionLabel: 'System overview',
      destination: { to: '/admin/system' },
    },
    {
      id: 'storage:workspace',
      revision: 'warning',
      group: 'storage',
      tone: 'warn',
      title: 'Approaching storage threshold',
      detail: 'Near limit',
      actionLabel: 'Review storage',
      destination: { to: '/settings/storage' },
    },
    {
      id: 'mail:acc_1',
      revision: 'reauthorization_required:Bad pass',
      group: 'sync',
      tone: 'error',
      title: 'Work',
      detail: 'Bad pass',
      actionLabel: 'Reconnect',
      destination: { to: '/settings/mail/$accountId', params: { accountId: 'acc_1' }, hash: 'reconnect-acc_1' },
    },
    {
      id: 'calendar:k1',
      revision: '123',
      group: 'calendar',
      tone: 'info',
      title: 'Design sync',
      detail: 'Calendar reminder',
      actionLabel: 'Open event',
      destination: { to: '/calendar', search: { date: '2027-03-10', view: 'agenda', event: 'e1' } },
      calendarReminderKey: 'k1',
    },
  ];

  it('orders groups cleanly: Calendar reminders, Sync errors, Storage, Admin', () => {
    const groups = groupNotifications(sampleItems);
    expect(groups.map((g) => [g.id, g.label])).toEqual([
      ['calendar', 'Calendar reminders'],
      ['sync', 'Sync errors'],
      ['storage', 'Storage'],
      ['admin', 'Admin'],
    ]);
  });

  it('filters dismissed items matching the same revision and resurfaces items whose revision escalated', () => {
    const dismissed = {
      'storage:workspace': 'warning',
      'mail:acc_1': 'error:old error',
    };
    const { active, dismissedCount } = filterDismissedNotifications(sampleItems, dismissed);
    expect(dismissedCount).toBe(1);
    expect(active.map((i) => i.id)).toEqual(['admin:insecure-http', 'mail:acc_1', 'calendar:k1']);
  });

  it('computes the highest attention tone across active alerts', () => {
    expect(highestNotificationTone([])).toBeNull();
    expect(highestNotificationTone([sampleItems[3]!])).toBe('info');
    expect(highestNotificationTone([sampleItems[3]!, sampleItems[1]!])).toBe('warn');
    expect(highestNotificationTone(sampleItems)).toBe('error');
  });

  it('prunes dismissed entries only for loaded sources whose alert cleared', () => {
    const dismissed = {
      'storage:workspace': 'warning',
      'mail:acc_old': 'error:offline',
      'admin:insecure-http': 'insecure-http',
    };
    // Only storage loaded (and cleared); mail/admin not loaded yet so their dismissals stay intact.
    const afterStorageLoaded = pruneDismissedForLoadedSources(dismissed, ['storage:workspace'], []);
    expect(afterStorageLoaded).toEqual({
      'mail:acc_old': 'error:offline',
      'admin:insecure-http': 'insecure-http',
    });

    // If the alert is still active with the same revision, nothing is pruned.
    expect(
      pruneDismissedForLoadedSources(
        { 'admin:insecure-http': 'insecure-http' },
        ['admin:insecure-http'],
        [sampleItems[0]!],
      ),
    ).toBeNull();
  });
});
