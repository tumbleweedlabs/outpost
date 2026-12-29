import { describe, expect, it } from 'vitest';
import type { components } from '../api/schema';
import {
  subscriptionsAttentionTarget,
  syncAttentionReason,
  syncConnectionNeedsAttention,
} from './sidebar-sync';

type Connection = components['schemas']['SyncConnectionResource'];

function connection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'syn_1',
    calendar_id: '',
    kind: 'caldav',
    name: 'Fastmail · jane@example.test',
    origin: 'https://caldav.fastmail.com',
    state: 'ready',
    refreshable: true,
    ...overrides,
  };
}

describe('syncConnectionNeedsAttention', () => {
  it('returns false for healthy and actively syncing connections without conflicts', () => {
    expect(syncConnectionNeedsAttention(connection())).toBe(false);
    expect(syncConnectionNeedsAttention(connection({ state: 'pending' }))).toBe(false);
    expect(
      syncConnectionNeedsAttention(connection({ state: 'error', job_status: 'running' })),
    ).toBe(false);
    expect(syncConnectionNeedsAttention(connection({ state: 'error', job_status: 'queued' }))).toBe(
      false,
    );
  });

  it('flags reauthorization, error, empty_guard, and failed sync jobs', () => {
    expect(syncConnectionNeedsAttention(connection({ state: 'reauthorization_required' }))).toBe(
      true,
    );
    expect(syncConnectionNeedsAttention(connection({ state: 'error' }))).toBe(true);
    expect(syncConnectionNeedsAttention(connection({ state: 'empty_guard' }))).toBe(true);
    expect(syncConnectionNeedsAttention(connection({ state: 'ready', job_status: 'failed' }))).toBe(
      true,
    );
  });

  it('flags unresolved sync conflicts even when the connection state is ready or syncing', () => {
    expect(syncConnectionNeedsAttention(connection({ state: 'ready', conflicts: 1 }))).toBe(true);
    expect(
      syncConnectionNeedsAttention(
        connection({ state: 'ready', job_status: 'running', conflicts: 2 }),
      ),
    ).toBe(true);
  });

  it('flags followed collections in error or empty_guard state, ignoring unfollowed ones', () => {
    const baseCollection = {
      id: 'col_1',
      pillar: 'calendar' as const,
      name: 'Work',
      followed: true,
      available: true,
      remote_writable: true,
      read_only: false,
      writable: true,
      dav_exposed: false,
    };
    expect(
      syncConnectionNeedsAttention(
        connection({
          collections: [{ ...baseCollection, state: 'error' }],
        }),
      ),
    ).toBe(true);
    expect(
      syncConnectionNeedsAttention(
        connection({
          collections: [{ ...baseCollection, state: 'empty_guard' }],
        }),
      ),
    ).toBe(true);
    expect(
      syncConnectionNeedsAttention(
        connection({
          collections: [{ ...baseCollection, followed: false, state: 'error' }],
        }),
      ),
    ).toBe(false);
  });
});

describe('syncAttentionReason', () => {
  it('describes the specific reason sync needs attention', () => {
    expect(syncAttentionReason(connection({ state: 'reauthorization_required' }))).toBe(
      'Reauthorize to resume sync',
    );
    expect(syncAttentionReason(connection({ state: 'empty_guard' }))).toBe(
      'Empty feed · events kept',
    );
    expect(syncAttentionReason(connection({ state: 'error' }))).toBe('Sync failed');
    expect(syncAttentionReason(connection({ state: 'ready', job_status: 'failed' }))).toBe(
      'Sync failed',
    );
    expect(syncAttentionReason(connection({ state: 'ready', conflicts: 1 }))).toBe(
      '1 conflict to review',
    );
    expect(syncAttentionReason(connection({ state: 'ready', conflicts: 3 }))).toBe(
      '3 conflicts to review',
    );
  });
});

describe('subscriptionsAttentionTarget', () => {
  it('returns null when every subscription is healthy', () => {
    expect(
      subscriptionsAttentionTarget([connection({ kind: 'ical_feed', name: 'Holidays' })]),
    ).toBeNull();
  });

  it('links directly to the failing subscription when exactly one needs attention', () => {
    const failing = connection({
      id: 'syn_holidays',
      kind: 'ical_feed',
      name: 'Holidays',
      state: 'error',
    });
    const healthy = connection({
      id: 'syn_sports',
      kind: 'ical_feed',
      name: 'Sports',
      state: 'ready',
    });
    expect(subscriptionsAttentionTarget([healthy, failing])).toEqual({
      connectionID: 'syn_holidays',
      label: 'Sync needs attention for Holidays',
      tooltip: 'Sync failed',
    });
  });

  it('links to the Calendar & Contacts overview when multiple subscriptions need attention', () => {
    const first = connection({ id: 'syn_1', kind: 'ical_feed', name: 'Holidays', state: 'error' });
    const second = connection({
      id: 'syn_2',
      kind: 'ical_feed',
      name: 'Sports',
      state: 'empty_guard',
    });
    expect(subscriptionsAttentionTarget([first, second])).toEqual({
      label: 'Sync needs attention for Subscriptions',
      tooltip: '2 subscriptions need attention',
    });
  });
});
