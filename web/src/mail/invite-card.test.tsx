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

describe('Mail InviteCard counter-proposals and declined proposals', () => {
  it('renders enabled Propose new time alongside Accept/Maybe/Decline when can_counter is true', () => {
    const invitation = makeInvitation({ can_reply: true, can_counter: true });
    const calendars = [{ id: 'cal-1', name: 'Personal' }];

    const state = getInviteCardState(invitation, calendars);
    expect(state.canCounter).toBe(true);
    expect(state.showCounterButton).toBe(true);
    expect(state.counterBlockedNote).toBeUndefined();

    const html = renderToStaticMarkup(
      <InviteCard invitation={invitation} timezone="UTC" calendars={calendars} calendarID="cal-1" />,
    );
    expect(html).toContain('>Propose new time</button>');
    expect(html).not.toContain('data-blocked="true"');
  });

  it('renders disabled Propose new time with inline counter_blocked_reason when blocked', () => {
    const invitation = makeInvitation({
      can_reply: true,
      can_counter: false,
      counter_blocked_reason: "Proposing a new time isn't available for events on synced calendars.",
      saved: { calendar_id: 'cal-sync', event_id: 'evt-1', synced: true },
      state: 'current',
    });

    const state = getInviteCardState(invitation);
    expect(state.canCounter).toBe(false);
    expect(state.showCounterButton).toBe(true);
    expect(state.counterBlockedNote).toBe("Proposing a new time isn't available for events on synced calendars.");

    const html = renderToStaticMarkup(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('>Propose new time</button>');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-blocked="true"');
    expect(html).toContain('data-testid="mail-invite-counter-blocked"');
    expect(html).toContain('Proposing a new time isn&#x27;t available for events on synced calendars.');
  });

  it('renders organizer incoming METHOD:COUNTER card with original vs proposed times, clashes, guest note, and actions', () => {
    const invitation = makeInvitation({
      method: 'counter',
      occurrence: true,
      start: '2030-01-15T15:00:00Z',
      end: '2030-01-15T16:00:00Z',
      all_day: false,
      proposed_start: '2030-01-15T18:00:00Z',
      proposed_end: '2030-01-15T19:00:00Z',
      proposed_all_day: false,
      comment: 'Could we meet after lunch instead?',
      replier: { name: 'Bob Guest', address: 'bob@example.com', status: 'tentative' },
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
      state: 'current',
      can_reply: false,
      can_counter: false,
      can_accept_counter: true,
      can_decline_counter: true,
      clashes: [
        {
          summary: 'Budget review',
          start: '2030-01-15T18:30:00Z',
          end: '2030-01-15T19:30:00Z',
          all_day: false,
        },
      ],
    });

    const state = getInviteCardState(invitation);
    expect(state.kind).toBe('New time proposed');
    expect(state.canAcceptCounter).toBe(true);
    expect(state.canDeclineCounter).toBe(true);
    expect(state.counterDecisionLabel).toBeUndefined();
    expect(state.counterOutdated).toBe(false);

    const html = renderToStaticMarkup(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('data-method="counter"');
    expect(html).toContain('New time proposed');
    expect(html).toContain('One occurrence');
    expect(html).toContain(
      'Bob Guest &lt;bob@example.com&gt; said maybe to the original time and proposed a new time for one occurrence of this event.',
    );
    expect(html).toContain('Original time');
    expect(html).toContain('Proposed time');
    expect(html).toContain('data-superseded="true"');
    expect(html).toContain('data-testid="mail-invite-original-time"');
    expect(html).toContain('data-testid="mail-invite-proposed-time"');
    expect(html).toContain('Guest note');
    expect(html).toContain('Could we meet after lunch instead?');
    expect(html).toContain('Proposed time clashes with Budget review');
    expect(html).toContain('>Accept new time</button>');
    expect(html).toContain('>Decline proposal</button>');
  });

  it('renders persisted handled status for accepted and declined counter-proposals', () => {
    const accepted = makeInvitation({
      method: 'counter',
      proposed_start: '2030-01-15T18:00:00Z',
      proposed_end: '2030-01-15T19:00:00Z',
      counter_decision: 'accepted',
      can_reply: false,
      can_accept_counter: false,
      can_decline_counter: false,
    });
    const acceptedHtml = renderToStaticMarkup(<InviteCard invitation={accepted} timezone="UTC" />);
    expect(acceptedHtml).toContain('data-decision="accepted"');
    expect(acceptedHtml).toContain('data-superseded="true"');
    expect(acceptedHtml).toContain('Accepted new time');
    expect(acceptedHtml).not.toContain('>Accept new time</button>');
    expect(acceptedHtml).not.toContain('>Decline proposal</button>');

    const declined = makeInvitation({
      method: 'counter',
      proposed_start: '2030-01-15T18:00:00Z',
      proposed_end: '2030-01-15T19:00:00Z',
      counter_decision: 'declined',
      can_reply: false,
      can_accept_counter: false,
      can_decline_counter: false,
    });
    const declinedHtml = renderToStaticMarkup(<InviteCard invitation={declined} timezone="UTC" />);
    expect(declinedHtml).toContain('data-decision="declined"');
    expect(declinedHtml).not.toContain('data-superseded="true"');
    expect(declinedHtml).toContain('Declined proposal');
    expect(declinedHtml).not.toContain('>Accept new time</button>');
  });

  it('shows outdated warning on an outdated counter-proposal and untrusted warning when sender mismatches', () => {
    const outdated = makeInvitation({
      method: 'counter',
      proposed_start: '2030-01-15T18:00:00Z',
      proposed_end: '2030-01-15T19:00:00Z',
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
      state: 'outdated',
      trusted: true,
      can_reply: false,
      can_accept_counter: false,
      can_decline_counter: false,
    });
    const outdatedHtml = renderToStaticMarkup(<InviteCard invitation={outdated} timezone="UTC" />);
    expect(outdatedHtml).toContain('data-testid="mail-invite-counter-outdated"');
    expect(outdatedHtml).toContain('This event has moved since this time was proposed');

    const untrusted = makeInvitation({
      method: 'counter',
      proposed_start: '2030-01-15T18:00:00Z',
      proposed_end: '2030-01-15T19:00:00Z',
      trusted: false,
      can_reply: false,
    });
    const untrustedHtml = renderToStaticMarkup(<InviteCard invitation={untrusted} timezone="UTC" />);
    expect(untrustedHtml).toContain('data-testid="mail-invite-untrusted-warning"');
    expect(untrustedHtml).toContain('guest who proposed the new time');
  });

  it('renders attendee incoming METHOD:DECLINECOUNTER card with organizer note, original time, and untrusted warning', () => {
    const declined = makeInvitation({
      method: 'declinecounter',
      start: '2030-01-15T15:00:00Z',
      end: '2030-01-15T16:00:00Z',
      comment: 'Room is only booked for the original slot.',
      trusted: false,
      can_reply: false,
      can_apply: false,
      can_counter: false,
    });

    const state = getInviteCardState(declined);
    expect(state.kind).toBe('Time proposal declined');
    expect(state.untrustedWarning).toContain('organizer');

    const html = renderToStaticMarkup(<InviteCard invitation={declined} timezone="UTC" />);
    expect(html).toContain('data-method="declinecounter"');
    expect(html).toContain('Time proposal declined');
    expect(html).toContain('Organizer note');
    expect(html).toContain('Room is only booked for the original slot.');
    expect(html).toContain('Original time');
    expect(html).toContain('data-testid="mail-invite-original-time"');
    expect(html).toContain('data-testid="mail-invite-untrusted-warning"');
    expect(html).toContain('event’s organizer');
    expect(html).not.toContain('>Accept</button>');
  });
});
