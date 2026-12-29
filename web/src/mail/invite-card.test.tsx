import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  buildMailInvitationResponseBody,
  getInviteCardState,
  InviteCard,
  MailInviteDeclinePanel,
  type InvitationView,
} from './invite-card';

function renderCard(node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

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

    const html = renderCard(
      <InviteCard
        invitation={invitation}
        timezone="UTC"
        calendars={calendars}
        calendarID="cal-1"
      />,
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
    expect(state.responseNote).toBe(
      'Your answer for this occurrence goes through your synced Calendar.',
    );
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

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('One occurrence');
    expect(html).toContain(
      'Bob Guest &lt;bob@example.com&gt; declined one occurrence of this event.',
    );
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

    const html = renderCard(
      <InviteCard
        invitation={invitation}
        timezone="UTC"
        calendars={calendars}
        calendarID="cal-1"
      />,
    );
    expect(html).toContain('>Propose new time</button>');
    expect(html).not.toContain('data-blocked="true"');
  });

  it('renders disabled Propose new time with inline counter_blocked_reason when blocked', () => {
    const invitation = makeInvitation({
      can_reply: true,
      can_counter: false,
      counter_blocked_reason:
        "Proposing a new time isn't available for events on synced calendars.",
      saved: { calendar_id: 'cal-sync', event_id: 'evt-1', synced: true },
      state: 'current',
    });

    const state = getInviteCardState(invitation);
    expect(state.canCounter).toBe(false);
    expect(state.showCounterButton).toBe(true);
    expect(state.counterBlockedNote).toBe(
      "Proposing a new time isn't available for events on synced calendars.",
    );

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('>Propose new time</button>');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-blocked="true"');
    expect(html).toContain('data-testid="mail-invite-counter-blocked"');
    expect(html).toContain(
      'Proposing a new time isn&#x27;t available for events on synced calendars.',
    );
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

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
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
    const acceptedHtml = renderCard(<InviteCard invitation={accepted} timezone="UTC" />);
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
    const declinedHtml = renderCard(<InviteCard invitation={declined} timezone="UTC" />);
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
    const outdatedHtml = renderCard(<InviteCard invitation={outdated} timezone="UTC" />);
    expect(outdatedHtml).toContain('data-testid="mail-invite-counter-outdated"');
    expect(outdatedHtml).toContain('This event has moved since this time was proposed');

    const untrusted = makeInvitation({
      method: 'counter',
      proposed_start: '2030-01-15T18:00:00Z',
      proposed_end: '2030-01-15T19:00:00Z',
      trusted: false,
      can_reply: false,
    });
    const untrustedHtml = renderCard(<InviteCard invitation={untrusted} timezone="UTC" />);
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

    const html = renderCard(<InviteCard invitation={declined} timezone="UTC" />);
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

describe('Mail InviteCard automatic apply status', () => {
  it('shows automatic confirmation copy for auto-applied REQUEST update while keeping RSVP buttons', () => {
    const invitation = makeInvitation({
      method: 'request',
      state: 'current',
      auto_applied: true,
      can_apply: false,
      can_reply: true,
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
    });

    const state = getInviteCardState(invitation);
    expect(state.autoAppliedLabel).toBe('Updated automatically on your Calendar');
    expect(state.canApply).toBe(false);
    expect(state.canAnswer).toBe(true);

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('data-testid="mail-invite-auto-applied"');
    expect(html).toContain('Updated automatically on your Calendar');
    expect(html).not.toContain('In your Calendar.');
    expect(html).not.toContain('>Update event</button>');
    expect(html).toContain('>Accept</button>');
    expect(html).toContain('>Maybe</button>');
    expect(html).toContain('>Decline</button>');
  });

  it('keeps newer-version notice alongside auto-applied confirmation on an outdated REQUEST', () => {
    const invitation = makeInvitation({
      method: 'request',
      state: 'outdated',
      auto_applied: true,
      can_apply: false,
      can_reply: false,
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
    });

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('Updated automatically on your Calendar');
    expect(html).toContain('Your Calendar has a newer version of this event.');
  });

  it('shows automatic confirmation copy for auto-applied CANCEL and hides manual Remove button', () => {
    const invitation = makeInvitation({
      method: 'cancel',
      state: 'new',
      auto_applied: true,
      can_apply: false,
      can_reply: false,
    });

    const state = getInviteCardState(invitation);
    expect(state.kind).toBe('Cancelled event');
    expect(state.autoAppliedLabel).toBe('Removed automatically from your Calendar');
    expect(state.canApply).toBe(false);

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('data-testid="mail-invite-auto-applied"');
    expect(html).toContain('Removed automatically from your Calendar');
    expect(html).not.toContain('>Remove from Calendar</button>');
  });

  it('shows automatic confirmation copy for auto-applied REPLY and hides manual Update guest list button', () => {
    const invitation = makeInvitation({
      method: 'reply',
      state: 'current',
      auto_applied: true,
      can_apply: false,
      can_reply: false,
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
      replier: { name: 'Bob Guest', address: 'bob@example.com', status: 'accepted' },
    });

    const state = getInviteCardState(invitation);
    expect(state.kind).toBe('Answer to your invitation');
    expect(state.autoAppliedLabel).toBe('Guest list updated automatically');
    expect(state.canApply).toBe(false);

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('data-testid="mail-invite-auto-applied"');
    expect(html).toContain('Guest list updated automatically');
    expect(html).not.toContain('>Update guest list</button>');
  });

  it('preserves manual Update event, Remove from Calendar, and Update guest list buttons when auto_applied is false', () => {
    const update = makeInvitation({
      method: 'request',
      state: 'newer',
      auto_applied: false,
      can_apply: true,
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
    });
    const cancel = makeInvitation({
      method: 'cancel',
      state: 'newer',
      auto_applied: false,
      can_apply: true,
      can_reply: false,
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
    });
    const reply = makeInvitation({
      method: 'reply',
      state: 'current',
      auto_applied: false,
      can_apply: true,
      can_reply: false,
      saved: { calendar_id: 'cal-1', event_id: 'evt-1', synced: false },
      replier: { name: 'Bob Guest', address: 'bob@example.com', status: 'accepted' },
    });

    const updateHtml = renderCard(<InviteCard invitation={update} timezone="UTC" />);
    expect(updateHtml).toContain('>Update event</button>');
    expect(updateHtml).not.toContain('data-testid="mail-invite-auto-applied"');

    const cancelHtml = renderCard(<InviteCard invitation={cancel} timezone="UTC" />);
    expect(cancelHtml).toContain('>Remove from Calendar</button>');
    expect(cancelHtml).not.toContain('data-testid="mail-invite-auto-applied"');

    const replyHtml = renderCard(<InviteCard invitation={reply} timezone="UTC" />);
    expect(replyHtml).toContain('>Update guest list</button>');
    expect(replyHtml).not.toContain('data-testid="mail-invite-auto-applied"');
  });

  it('never renders auto-applied confirmation on counter or declinecounter cards', () => {
    for (const method of ['counter', 'declinecounter'] as const) {
      const invitation = makeInvitation({
        method,
        auto_applied: true,
        can_reply: false,
        can_apply: false,
      });
      const state = getInviteCardState(invitation);
      expect(state.autoAppliedLabel).toBeUndefined();
      const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
      expect(html).not.toContain('data-testid="mail-invite-auto-applied"');
    }
  });
});

describe('Mail InviteCard RSVP v2: collapsed answered state, trashed decline, and Outlook-style decline choices', () => {
  it('collapses answered invites to compact status beside Edit RSVP (including trashed declined copies)', () => {
    const cases: Array<{
      status: 'accepted' | 'tentative' | 'declined';
      expectedLabel: string;
      trashed?: boolean;
      expectedSaved?: string;
    }> = [
      {
        status: 'accepted',
        expectedLabel: "You're going",
        trashed: false,
        expectedSaved: 'In your Calendar.',
      },
      {
        status: 'tentative',
        expectedLabel: 'Maybe',
        trashed: false,
        expectedSaved: 'In your Calendar.',
      },
      {
        status: 'declined',
        expectedLabel: 'You declined',
        trashed: true,
        expectedSaved: 'In Calendar Trash.',
      },
    ];

    for (const item of cases) {
      const invitation = makeInvitation({
        status: item.status,
        state: 'current',
        can_reply: true,
        saved: {
          calendar_id: 'cal-1',
          event_id: 'evt-1',
          synced: false,
          trashed: item.trashed,
        },
      });
      const state = getInviteCardState(invitation);
      expect(state.answered).toBe(true);
      expect(state.statusLabel).toBe(item.expectedLabel);
      expect(state.canEditRSVP).toBe(true);

      const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
      expect(html).toContain('data-testid="mail-invite-rsvp-status"');
      expect(html).toContain(`data-status="${item.status}"`);
      expect(html).toContain(item.expectedLabel.replace("'", '&#x27;'));
      expect(html).toContain('data-testid="mail-invite-edit-rsvp"');
      expect(html).toContain('>Edit RSVP</button>');
      expect(html).not.toContain('>Accept</button>');
      expect(html).not.toContain('>Maybe</button>');
      expect(html).not.toContain('>Decline</button>');
      if (item.expectedSaved) {
        expect(html).toContain(item.expectedSaved);
      }
      if (item.trashed) {
        expect(html).not.toContain('In your Calendar.');
      }
    }
  });

  it('hides Edit RSVP and In Calendar Trash copy when a trashed invite was cancelled by the organizer', () => {
    const invitation = makeInvitation({
      status: 'declined',
      state: 'outdated',
      can_reply: false,
      reply_blocked_reason: 'The organizer cancelled this event.',
      saved: {
        calendar_id: 'cal-1',
        event_id: 'evt-1',
        synced: false,
        trashed: true,
        cancelled: true,
      },
    });
    const state = getInviteCardState(invitation);
    expect(state.answered).toBe(true);
    expect(state.canAnswer).toBe(false);
    expect(state.canDeclineSilently).toBe(false);
    expect(state.canEditRSVP).toBe(false);

    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('You declined');
    expect(html).not.toContain('>Edit RSVP</button>');
    expect(html).not.toContain('In your Calendar.');
    expect(html).not.toContain('In Calendar Trash.');
    expect(html).toContain('The organizer cancelled this event.');
  });

  it('allows silent Decline while keeping Accept/Maybe disabled when local Mail Account has no SMTP', () => {
    const calendars = [{ id: 'cal-1', name: 'Personal' }];
    const invitation = makeInvitation({
      can_reply: false,
      reply_blocked_reason:
        'Set up sending for alice@example.test in Mail settings to answer invitations.',
      can_counter: false,
      counter_blocked_reason:
        'Set up sending for alice@example.test in Mail settings to propose a new time.',
    });

    const state = getInviteCardState(invitation, calendars);
    expect(state.choosing).toBe(true);
    expect(state.canAnswer).toBe(false);
    expect(state.canDeclineSilently).toBe(true);
    expect(state.canDecline).toBe(true);
    expect(state.canNotifyDecline).toBe(false);
    expect(state.declineNoSMTPNote).toBe(
      'Set up sending for alice@example.test in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash.',
    );

    const html = renderCard(
      <InviteCard
        invitation={invitation}
        timezone="UTC"
        calendars={calendars}
        calendarID="cal-1"
      />,
    );
    expect(html).toContain(
      'Set up sending for alice@example.test in Mail settings to answer invitations.',
    );
    // Accept and Maybe stay disabled; Decline is enabled for silent decline-to-Trash.
    expect(html).toMatch(/aria-disabled="true"[^>]*data-blocked="true"[^>]*>Accept<\/button>/);
    expect(html).toMatch(/aria-disabled="true"[^>]*data-blocked="true"[^>]*>Maybe<\/button>/);
    expect(html).not.toMatch(/data-blocked="true"[^>]*>Decline<\/button>/);

    // Also handles "Reconnect ..." blocked reasons identically to Calendar.
    const reconnectState = getInviteCardState(
      makeInvitation({
        can_reply: false,
        reply_blocked_reason:
          'Reconnect alice@example.test in Mail settings to answer invitations.',
      }),
      calendars,
    );
    expect(reconnectState.canDeclineSilently).toBe(true);
    expect(reconnectState.canNotifyDecline).toBe(false);
    expect(reconnectState.declineNoSMTPNote).toBe(
      'Reconnect alice@example.test in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash.',
    );
  });

  it('keeps In Calendar Trash visible on a newer update email when the saved copy is trashed', () => {
    const invitation = makeInvitation({
      status: 'declined',
      state: 'newer',
      can_reply: true,
      saved: {
        calendar_id: 'cal-1',
        event_id: 'evt-1',
        synced: false,
        trashed: true,
      },
    });
    const state = getInviteCardState(invitation);
    expect(state.savedLabel).toBe('In Calendar Trash.');
    expect(state.savedInTrash).toBe(true);
    const html = renderCard(<InviteCard invitation={invitation} timezone="UTC" />);
    expect(html).toContain('In Calendar Trash.');
  });

  it('renders MailInviteDeclinePanel with Outlook-style choices, no-SMTP guard, and CalDAV quiet-mode caveat', () => {
    const noSmtpHtml = renderCard(
      <MailInviteDeclinePanel
        id="decline-panel"
        headingID="decline-heading"
        noteID="decline-note"
        occurrence={false}
        canNotify={false}
        noSMTPNote="Set up sending for alice@example.test in Mail settings to notify the organizer. You can still decline without notifying to move this event to Trash."
        isCalDAVSynced={false}
        pending={false}
        showNote={false}
        note=""
        onToggleNote={() => {}}
        onNoteChange={() => {}}
        onDeclineSend={() => {}}
        onDeclineNoteSubmit={() => {}}
        onDeclineSilent={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(noSmtpHtml).toContain('data-testid="mail-invite-decline-no-smtp"');
    expect(noSmtpHtml).toContain(
      'You can still decline without notifying to move this event to Trash.',
    );
    expect(noSmtpHtml).toMatch(/data-testid="mail-invite-decline-send"[^>]*disabled=""/);
    expect(noSmtpHtml).toMatch(/data-testid="mail-invite-decline-with-note"[^>]*disabled=""/);
    expect(noSmtpHtml).toContain('data-testid="mail-invite-decline-silent"');
    expect(noSmtpHtml).not.toMatch(/data-testid="mail-invite-decline-silent"[^>]*disabled=""/);

    const caldavNoteHtml = renderCard(
      <MailInviteDeclinePanel
        id="decline-panel-2"
        headingID="decline-heading-2"
        noteID="decline-note-2"
        occurrence={true}
        canNotify={true}
        isCalDAVSynced={true}
        pending={false}
        showNote={true}
        note="Conflict"
        onToggleNote={() => {}}
        onNoteChange={() => {}}
        onDeclineSend={() => {}}
        onDeclineNoteSubmit={() => {}}
        onDeclineSilent={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(caldavNoteHtml).toContain(
      'Declining moves this occurrence to Calendar Trash for 30 days.',
    );
    expect(caldavNoteHtml).toContain('maxLength="2000"');
    expect(caldavNoteHtml).toContain('data-testid="mail-invite-decline-note-input"');
    expect(caldavNoteHtml).toContain('data-testid="mail-invite-decline-note-submit"');
    expect(caldavNoteHtml).toContain('data-testid="mail-invite-decline-caldav-note"');
    expect(caldavNoteHtml).toContain('some CalDAV servers still send notifications');
  });

  it('builds Mail invitation response bodies cleanly with notify, trimmed comment, and optional calendar_id', () => {
    expect(
      buildMailInvitationResponseBody({ status: 'accepted' }, { calendarID: 'cal-1' }),
    ).toEqual({
      status: 'accepted',
      calendar_id: 'cal-1',
    });
    expect(buildMailInvitationResponseBody({ status: 'tentative' })).toEqual({
      status: 'tentative',
    });
    expect(
      buildMailInvitationResponseBody(
        { status: 'declined', notify: true },
        { calendarID: 'cal-1' },
      ),
    ).toEqual({
      status: 'declined',
      notify: true,
      calendar_id: 'cal-1',
    });
    expect(
      buildMailInvitationResponseBody({
        status: 'declined',
        notify: true,
        comment: '  Double booked  ',
      }),
    ).toEqual({
      status: 'declined',
      notify: true,
      comment: 'Double booked',
    });
    expect(
      buildMailInvitationResponseBody({
        status: 'declined',
        notify: false,
        comment: 'Ignored when silent',
      }),
    ).toEqual({
      status: 'declined',
      notify: false,
    });
  });
});
