import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { getInviteCardState, InviteCard, type InvitationView } from './invite-card';

function makeInvitation(overrides: Partial<InvitationView> = {}): InvitationView {
  return {
    method: 'request',
    uid: 'weekly-sync@example.com',
    summary: 'Weekly sync',
    start: '2030-01-15T15:00:00Z',
    end: '2030-01-15T16:00:00Z',
    all_day: false,
    occurrence: false,
    organizer: { name: 'Ada Organizer', address: 'ada@example.com' },
    state: 'new',
    status: 'needs_action',
    trusted: true,
    can_reply: true,
    can_apply: false,
    can_counter: false,
    proposed_all_day: false,
    counter_decision: '',
    can_accept_counter: false,
    can_decline_counter: false,
    changes: [],
    clashes: [],
    ...overrides,
  };
}

describe('Mail InviteCard single-occurrence support', () => {
  it('enables Accept/Maybe/Decline and One occurrence indicator on standalone occurrence REQUEST', () => {
    const invitation = makeInvitation({ occurrence: true, can_reply: true });
    const calendars = [{ id: 'cal-1', name: 'Personal' }];

    const state = getInviteCardState(invitation, calendars);
    expect(state.occurrenceIndicator).toBe(true);
    expect(state.choosing).toBe(true);
    expect(state.canAnswer).toBe(true);
    expect(state.responseNote).toBe('Your answer applies to this occurrence only.');

    const html = renderToStaticMarkup(
      <InviteCard invitation={invitation} timezone="UTC" calendars={calendars} calendarID="cal-1" />,
    );
    expect(html).toContain('data-occurrence="true"');
    expect(html).toContain('data-testid="mail-invite-occurrence-badge"');
    expect(html).toContain('One occurrence');
    expect(html).toContain('Your answer applies to this occurrence only.');
    expect(html).toContain('>Accept</button>');
    expect(html).toContain('>Maybe</button>');
    expect(html).toContain('>Decline</button>');
    expect(html).not.toContain('aria-disabled="true"');
  });

  it('notes synced calendar routing when answering a saved synced single-occurrence REQUEST', () => {
    const invitation = makeInvitation({
      occurrence: true,
      can_reply: true,
      state: 'current',
      saved: { calendar_id: 'cal-sync', event_id: 'evt-1', synced: true },
    });

    const state = getInviteCardState(invitation);
    expect(state.choosing).toBe(false);
    expect(state.canAnswer).toBe(true);
    expect(state.responseNote).toBe('Your answer for this occurrence goes through your synced Calendar.');
  });

  it('enables Update guest list and occurrence copy on single-occurrence REPLY', () => {
    const invitation = makeInvitation({
      method: 'reply',
      occurrence: true,
      can_reply: false,
      can_apply: true,
      state: 'current',
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
      replier: { name: 'Bob Guest', address: 'bob@example.com', status: 'declined' },
    });

    const state = getInviteCardState(invitation);
    expect(state.kind).toBe('Answer to your invitation');
    expect(state.occurrenceIndicator).toBe(true);
    expect(state.canApply).toBe(true);
    expect(state.applyLabel).toBe('Update guest list');
    expect(state.canAnswer).toBe(false);

    const html = renderToStaticMarkup(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('One occurrence');
    expect(html).toContain('Bob Guest &lt;bob@example.com&gt; declined one occurrence of this event.');
    expect(html).toContain('>Update guest list</button>');
  });

  it('disables answering and shows blocked reason when backend blocks reply', () => {
    const invitation = makeInvitation({
      occurrence: true,
      can_reply: false,
      reply_blocked_reason: 'This occurrence is no longer in your Calendar.',
    });

    const state = getInviteCardState(invitation, [{ id: 'cal-1', name: 'Personal' }]);
    expect(state.canAnswer).toBe(false);
    expect(state.responseNote).toBe('This occurrence is no longer in your Calendar.');
  });
});
