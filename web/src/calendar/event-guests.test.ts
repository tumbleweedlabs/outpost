// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  eventHasExternalGuests,
  isReceivedInvitation,
  isSoloCalendarEvent,
  selfAttendeeKey,
  selfEmailSet,
  splitEditableAttendees,
} from './event-guests';

describe('Event vs Invitation classification and hidden self ATTENDEE handling', () => {
  it('classifies solo Events, Sent Invitations, Received Invitations (including 1-on-1), and older-server payloads', () => {
    // Solo synced event where provider lists the organizer as an accepted attendee
    // (server populates participation="accepted" alongside organizer=self, is_self=true, has_guests=false).
    const soloSynced = {
      has_guests: false,
      participation: 'accepted' as const,
      organizer: 'alice.sync@gmail.com',
      attendees: ['Alice.Sync@Gmail.COM'],
      attendee_statuses: [
        { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' as const },
      ],
    };
    expect(eventHasExternalGuests(soloSynced)).toBe(false);
    expect(isReceivedInvitation(soloSynced)).toBe(false);
    expect(isSoloCalendarEvent(soloSynced)).toBe(true);

    // Synced solo event whose organizer matches a Workspace Sending Identity alias passed via extraSelfEmails.
    const soloSyncedAlias = {
      has_guests: false,
      participation: 'accepted' as const,
      organizer: 'alice@example.test',
      attendees: ['alice.sync@gmail.com'],
      attendee_statuses: [
        { email: 'alice.sync@gmail.com', is_self: true, status: 'accepted' as const },
      ],
    };
    expect(isReceivedInvitation(soloSyncedAlias, ['Alice@Example.Test'])).toBe(false);
    expect(isSoloCalendarEvent(soloSyncedAlias, ['Alice@Example.Test'])).toBe(true);

    // 1-on-1 received invitation where organizer is not listed as an attendee:
    // has_guests is false while participation is non-empty and organizer is external -> NOT a solo Event.
    const oneOnOneReceived = {
      has_guests: false,
      participation: 'accepted' as const,
      organizer: 'ada@example.org',
      attendees: ['alice@example.test'],
      attendee_statuses: [
        { email: 'alice@example.test', is_self: true, status: 'accepted' as const },
      ],
    };
    expect(eventHasExternalGuests(oneOnOneReceived)).toBe(false);
    expect(isReceivedInvitation(oneOnOneReceived)).toBe(true);
    expect(isSoloCalendarEvent(oneOnOneReceived)).toBe(false);

    // Missing organizer falls back to Boolean(participation).
    expect(isReceivedInvitation({ has_guests: false, participation: 'needs_action' })).toBe(true);
    expect(isSoloCalendarEvent({ has_guests: false, participation: 'needs_action' })).toBe(false);

    // Synced Sent Invitation: organizer is self, provider still sets participation="accepted", has_guests=true.
    const sentInvite = {
      has_guests: true,
      participation: 'accepted' as const,
      organizer: 'alice@example.test',
      attendees: ['alice@example.test', 'bob@example.org'],
      attendee_statuses: [
        { email: 'alice@example.test', is_self: true, status: 'accepted' as const },
        { email: 'bob@example.org', is_self: false, status: 'needs_action' as const },
      ],
    };
    expect(eventHasExternalGuests(sentInvite)).toBe(true);
    expect(isReceivedInvitation(sentInvite)).toBe(false);
    expect(isSoloCalendarEvent(sentInvite)).toBe(false);

    // Older server fallback (has_guests undefined, no is_self): falls back to raw attendees.
    expect(eventHasExternalGuests({ attendees: [] })).toBe(false);
    expect(isSoloCalendarEvent({ attendees: [] })).toBe(true);
    expect(eventHasExternalGuests({ attendees: ['bob@example.org'] })).toBe(true);
    expect(isSoloCalendarEvent({ attendees: ['bob@example.org'] })).toBe(false);
    expect(isSoloCalendarEvent({ attendees: [], participation: 'tentative' })).toBe(false);

    // Partial older server with is_self on attendee_statuses but has_guests omitted.
    expect(
      eventHasExternalGuests({
        attendees: ['alice@example.test'],
        attendee_statuses: [{ email: 'alice@example.test', is_self: true, status: 'accepted' }],
      }),
    ).toBe(false);
    expect(
      eventHasExternalGuests({
        attendees: ['alice@example.test', 'bob@example.org'],
        attendee_statuses: [
          { email: 'alice@example.test', is_self: true, status: 'accepted' },
          { email: 'bob@example.org', is_self: false, status: 'needs_action' },
        ],
      }),
    ).toBe(true);
  });

  it('normalizes self email keys and splits editable guests from hidden self attendees', () => {
    expect(selfAttendeeKey('  Alice.Sync@Gmail.COM ')).toBe('alice.sync@gmail.com');
    expect([
      ...selfEmailSet(
        [
          { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' },
          { email: 'bob@example.org', is_self: false, status: 'needs_action' },
        ],
        ['  ALICE@example.test ', ''],
      ),
    ]).toEqual(['alice.sync@gmail.com', 'alice@example.test']);

    const statuses = [
      { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' as const },
      { email: 'bob@example.org', is_self: false, status: 'needs_action' as const },
    ];

    // Solo event: editable guests empty, hiddenSelf preserved.
    expect(splitEditableAttendees(['Alice.Sync@Gmail.COM'], [statuses[0]!])).toEqual({
      guests: [],
      hiddenSelf: ['Alice.Sync@Gmail.COM'],
    });

    // Sent Invitation: editable guests has Bob only, hiddenSelf has Alice.
    expect(splitEditableAttendees(['Alice.Sync@Gmail.COM', 'bob@example.org'], statuses)).toEqual({
      guests: ['bob@example.org'],
      hiddenSelf: ['Alice.Sync@Gmail.COM'],
    });

    // Older server without is_self keeps all attendees editable.
    expect(
      splitEditableAttendees(
        ['bob@example.org'],
        [{ email: 'bob@example.org', status: 'needs_action' }],
      ),
    ).toEqual({
      guests: ['bob@example.org'],
      hiddenSelf: [],
    });
  });
});
