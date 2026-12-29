import { cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '@/theme';

import {
  DeclineInvitationSheet,
  MAX_DECLINE_NOTE_LENGTH,
  RSVP_CHOICE_BUTTONS,
  formatRsvpStatusLabel,
  isAnsweredParticipation,
  isCalDavSyncConnection,
  isNoSmtpReplyBlockedReason,
} from './index';

const PHONE_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

async function renderSheet(
  ui: React.ReactElement,
  options?: { readonly width?: number; readonly height?: number },
) {
  const width = options?.width ?? 390;
  const height = options?.height ?? 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: PHONE_METRICS.insets,
      }}
    >
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Shared RSVP v2 helpers & DeclineInvitationSheet', () => {
  afterEach(async () => {
    await cleanup();
    jest.restoreAllMocks();
  });

  it('standardizes RSVP labels and answered status copy', () => {
    expect(RSVP_CHOICE_BUTTONS.map((b) => b.label)).toEqual(['Accept', 'Maybe', 'Decline']);
    expect(formatRsvpStatusLabel('accepted')).toBe("You're going");
    expect(formatRsvpStatusLabel('tentative')).toBe('Maybe');
    expect(formatRsvpStatusLabel('declined')).toBe('You declined');
    expect(formatRsvpStatusLabel('needs_action')).toBeNull();
    expect(isAnsweredParticipation('accepted')).toBe(true);
    expect(isAnsweredParticipation('tentative')).toBe(true);
    expect(isAnsweredParticipation('declined')).toBe(true);
    expect(isAnsweredParticipation('needs_action')).toBe(false);
    expect(isAnsweredParticipation(undefined)).toBe(false);
    expect(
      isNoSmtpReplyBlockedReason(
        'Set up sending for me@example.com in Mail settings to answer invitations.',
      ),
    ).toBe(true);
    expect(isNoSmtpReplyBlockedReason('The organizer cancelled this event.')).toBe(false);
    expect(isCalDavSyncConnection({ kind: 'caldav' })).toBe(true);
    expect(isCalDavSyncConnection({ kind: 'google' })).toBe(false);
  });

  it('offers Decline & send, Decline with a note…, and Decline without notifying and enforces the 2,000-character note cap', async () => {
    const onSubmit = jest.fn();
    const onDismiss = jest.fn();

    await renderSheet(
      <DeclineInvitationSheet
        visible
        eventTitle="Architecture Sync"
        onSubmit={onSubmit}
        onDismiss={onDismiss}
      />,
    );

    expect(screen.getByText('Decline & send')).toBeTruthy();
    expect(screen.getByText('Decline with a note…')).toBeTruthy();
    expect(screen.getByText('Decline without notifying')).toBeTruthy();

    // 1. Decline & send
    await fireEvent.press(screen.getByTestId('decline-option-send'));
    expect(onSubmit).toHaveBeenLastCalledWith({ notify: true });

    // 2. Decline without notifying
    await fireEvent.press(screen.getByTestId('decline-option-quiet'));
    expect(onSubmit).toHaveBeenLastCalledWith({ notify: false });

    // 3. Decline with a note… reveals inline input capped at 2,000 Unicode chars
    await fireEvent.press(screen.getByTestId('decline-option-note'));
    const input = screen.getByTestId('decline-note-input');
    expect(input).toBeTruthy();

    // Over-limit note shows validation error ("2,000 characters or fewer") and disables submit
    const tooLong = 'a'.repeat(MAX_DECLINE_NOTE_LENGTH + 1);
    await fireEvent.changeText(input, tooLong);
    expect(screen.getByText(/2,000 characters or fewer/i)).toBeTruthy();
    expect(screen.getByTestId('decline-note-submit').props.accessibilityState?.disabled).toBe(true);

    // Valid trimmed note submits notify: true + comment
    await fireEvent.changeText(input, '  Conflict with dentist  ');
    await fireEvent.press(screen.getByTestId('decline-note-submit'));
    expect(onSubmit).toHaveBeenLastCalledWith({
      notify: true,
      comment: 'Conflict with dentist',
    });
  });

  it('disables notify choices with an inline explanation when local SMTP is unavailable while keeping Decline without notifying enabled', async () => {
    const onSubmit = jest.fn();

    await renderSheet(
      <DeclineInvitationSheet
        visible
        eventTitle="Team Lunch"
        notifyDisabled
        notifyDisabledReason="Set up sending for me@example.com in Mail settings to notify the organizer. You can still decline without notifying."
        onSubmit={onSubmit}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId('decline-notify-disabled-notice')).toBeTruthy();
    expect(screen.getByTestId('decline-option-send').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByTestId('decline-option-note').props.accessibilityState?.disabled).toBe(true);
    expect(screen.getByTestId('decline-option-quiet').props.accessibilityState?.disabled).toBe(
      false,
    );

    await fireEvent.press(screen.getByTestId('decline-option-quiet'));
    expect(onSubmit).toHaveBeenCalledWith({ notify: false });
  });

  it('shows an honest CalDAV quiet-mode caveat when isCalDav is true', async () => {
    await renderSheet(
      <DeclineInvitationSheet
        visible
        eventTitle="iCloud Standup"
        isCalDav
        onSubmit={jest.fn()}
        onDismiss={jest.fn()}
      />,
      { width: 1024, height: 768 },
    );

    expect(screen.getByTestId('decline-caldav-caveat')).toBeTruthy();
    expect(screen.getByText(/Some CalDAV servers still notify/i)).toBeTruthy();
  });

  it('displays inline errorMessage inside the open sheet while preserving the user typed note', async () => {
    const onSubmit = jest.fn();
    const { rerender } = await renderSheet(
      <DeclineInvitationSheet
        visible
        eventTitle="Budget Sync"
        errorMessage={null}
        onSubmit={onSubmit}
        onDismiss={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('decline-option-note'));
    await fireEvent.changeText(screen.getByTestId('decline-note-input'), 'Flight delayed');

    await rerender(
      <SafeAreaProvider initialMetrics={PHONE_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <DeclineInvitationSheet
            visible
            eventTitle="Budget Sync"
            errorMessage="Could not send decline."
            onSubmit={onSubmit}
            onDismiss={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('decline-sheet-error')).toBeTruthy();
    expect(screen.getByText('Could not send decline.')).toBeTruthy();
    expect(screen.getByTestId('decline-note-input').props.value).toBe('Flight delayed');
  });
});
