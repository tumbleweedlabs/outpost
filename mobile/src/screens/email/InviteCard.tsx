import { newIdempotencyKey, requireData, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import {
  CalendarCheck,
  CalendarClock,
  CalendarDays,
  CalendarX2,
  Check,
  MapPin,
  ShieldAlert,
  TriangleAlert,
  User,
  X,
} from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import {
  hasCapability,
  MOBILE_CAPABILITIES,
  supportsCalendarRsvpV2,
  type CapabilitySource,
} from '@/auth/capabilities';
import {
  DeclineInvitationSheet,
  RSVP_CHOICE_BUTTONS,
  dismissCalendarRestoreRsvpToast,
  filterWritableLocalCalendars,
  formatEventRange,
  formatRsvpStatusLabel,
  getDeviceTimeZone,
  handleCalendarTrashRestoreResult,
  instantToWallClock,
  isAnsweredParticipation,
  isCalDavSyncConnection,
  isNoSmtpReplyBlockedReason,
  resolveDefaultInviteCalendarId,
  splitWallDateTime,
  TimeZonePicker,
  WritableCalendarPicker,
  type CalendarDateTimePreferences,
  type CalendarResource,
  type DeclineChoicePayload,
} from '@/calendar-primitives';
import { CapabilityGateNotice } from '@/core';
import {
  enqueueSingleEventInvitationReply,
  type MailInvitationResponseStatus,
  type PendingChangesEngine,
} from '@/queue';
import { showToast, showTrashToast } from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import type { MailInvitation } from './mail-queries';

export type InviteAnswer = MailInvitationResponseStatus;

export interface InviteCardState {
  readonly kind: string;
  readonly choosingCalendar: boolean;
  readonly noCalendar: boolean;
  readonly canAnswer: boolean;
  readonly noSmtpBlocked: boolean;
  readonly canDeclineQuietlyOnly: boolean;
  readonly canCounter: boolean;
  readonly showCounterButton: boolean;
  readonly counterBlockedNote?: string;
  readonly canApply: boolean;
  readonly applyLabel: string;
  readonly autoAppliedLabel?: string;
  readonly canAcceptCounter: boolean;
  readonly canDeclineCounter: boolean;
  readonly counterDecisionLabel?: string;
  readonly counterOutdated: boolean;
  readonly isRecurring: boolean;
  readonly responseNote?: string;
  readonly untrustedWarning?: string;
}

export type InviteSyncConnectionLike = {
  readonly id: string;
  readonly kind?: string | null;
};

const REPLY_VERBS: Readonly<Record<string, string>> = {
  accepted: 'accepted',
  tentative: 'said maybe to',
  declined: 'declined',
  needs_action: 'has not answered',
};

function partyLabel(party: { readonly name?: string; readonly address: string }): string {
  return party.name ? `${party.name} <${party.address}>` : party.address;
}

function initialCounterFields(invitation: MailInvitation, zone: string): {
  readonly allDay: boolean;
  readonly startDate: string;
  readonly startTime: string;
  readonly endDate: string;
  readonly endTime: string;
} {
  if (invitation.all_day) {
    const startDay = invitation.start.slice(0, 10);
    const endDay = (invitation.end || invitation.start).slice(0, 10);
    return {
      allDay: true,
      startDate: startDay,
      startTime: '09:00',
      endDate: endDay,
      endTime: '10:00',
    };
  }
  const parsedStart = new Date(invitation.start);
  const startWallStr = Number.isNaN(parsedStart.getTime())
    ? invitation.start
    : instantToWallClock(parsedStart, zone);
  const startParts = splitWallDateTime(startWallStr);

  const parsedEnd = invitation.end ? new Date(invitation.end) : null;
  const endWallStr =
    parsedEnd && !Number.isNaN(parsedEnd.getTime())
      ? instantToWallClock(parsedEnd, zone)
      : invitation.end;
  const endParts = endWallStr ? splitWallDateTime(endWallStr) : null;

  if (startParts.date) {
    return {
      allDay: false,
      startDate: startParts.date,
      startTime: startParts.time || '09:00',
      endDate: endParts?.date || startParts.date,
      endTime: endParts?.time || '10:00',
    };
  }
  return {
    allDay: false,
    startDate: invitation.start.slice(0, 10) || '2026-12-21',
    startTime: '09:00',
    endDate: (invitation.end || invitation.start).slice(0, 10) || '2026-12-21',
    endTime: '10:00',
  };
}

/**
 * Pure derivation of UI state, action availability, and warnings for an
 * incoming `.ics` Calendar Invite Card (identical across grouped and flat modes).
 */
export function deriveInviteCardState(
  invitation: MailInvitation,
  writableCalendars: readonly CalendarResource[] = [],
  hasPreloadedCalendars = true,
): InviteCardState {
  const { method } = invitation;
  const cancelled = method === 'cancel';
  const noSmtpBlocked =
    method === 'request' &&
    !invitation.can_reply &&
    !invitation.saved?.synced &&
    isNoSmtpReplyBlockedReason(invitation.reply_blocked_reason);
  const choosingCalendar =
    method === 'request' &&
    !invitation.saved &&
    (invitation.can_reply || invitation.can_counter || noSmtpBlocked);
  const noCalendar = choosingCalendar && hasPreloadedCalendars && writableCalendars.length === 0;
  const canAnswer = method === 'request' && invitation.can_reply && !noCalendar;
  const canDeclineQuietlyOnly = noSmtpBlocked && !noCalendar;
  const canCounter = method === 'request' && invitation.can_counter && !noCalendar;
  const showCounterButton =
    method === 'request' &&
    (canCounter ||
      Boolean(invitation.counter_blocked_reason) ||
      (noCalendar && invitation.can_counter));
  const isRecurring = Boolean(invitation.recurrence_summary) || Boolean(invitation.occurrence);

  const kind = cancelled
    ? 'Cancelled event'
    : method === 'reply'
      ? 'Answer to your invitation'
      : method === 'counter'
        ? 'New time proposed'
        : method === 'declinecounter'
          ? 'Time proposal declined'
          : invitation.state === 'newer' && invitation.saved
            ? 'Updated invitation'
            : 'Invitation';

  const applyLabel = cancelled
    ? 'Remove from Calendar'
    : method === 'reply'
      ? 'Update guest list'
      : 'Update event';

  const autoAppliedLabel = invitation.auto_applied
    ? cancelled
      ? 'Removed automatically from your Calendar'
      : method === 'reply'
        ? 'Guest list updated automatically'
        : method === 'request'
          ? 'Updated automatically on your Calendar'
          : undefined
    : undefined;

  let responseNote: string | undefined;
  if (method === 'request') {
    if (!invitation.can_reply && invitation.reply_blocked_reason) {
      responseNote = invitation.reply_blocked_reason;
    } else if (noCalendar) {
      responseNote =
        'Add a local writable Calendar to save email invitations and answer them.';
    } else if (invitation.saved?.synced && invitation.can_reply) {
      responseNote = invitation.occurrence
        ? 'Your answer for this occurrence goes through your synced Calendar.'
        : 'Your answer goes through your synced Calendar.';
    } else if (invitation.occurrence && canAnswer) {
      responseNote = 'Your answer applies to this occurrence only.';
    }
  }

  const counterBlockedNote =
    method === 'request' &&
    !canCounter &&
    !noCalendar &&
    invitation.counter_blocked_reason &&
    invitation.counter_blocked_reason !== responseNote
      ? invitation.counter_blocked_reason
      : undefined;

  const counterDecisionLabel =
    method === 'counter' && invitation.counter_decision === 'accepted'
      ? 'Accepted new time'
      : method === 'counter' && invitation.counter_decision === 'declined'
        ? 'Declined proposal'
        : undefined;

  const canAcceptCounter =
    method === 'counter' && !invitation.counter_decision && invitation.can_accept_counter;
  const canDeclineCounter =
    method === 'counter' && !invitation.counter_decision && invitation.can_decline_counter;
  const counterOutdated =
    method === 'counter' &&
    !invitation.counter_decision &&
    invitation.trusted &&
    Boolean(invitation.saved) &&
    !canAcceptCounter &&
    !canDeclineCounter &&
    invitation.state === 'outdated';

  let untrustedWarning: string | undefined;
  if (!invitation.trusted) {
    if (method === 'request') {
      if (invitation.state === 'newer' && invitation.saved) {
        untrustedWarning =
          'This update isn’t from the event’s organizer. Answering keeps the event as it is in your Calendar.';
      }
    } else if (method === 'counter') {
      untrustedWarning =
        'This message isn’t from the guest who proposed the new time, so it can’t change your Calendar.';
    } else if (method === 'declinecounter') {
      untrustedWarning =
        'This message isn’t from the event’s organizer, so it may not be genuine.';
    } else {
      untrustedWarning =
        'This message isn’t from the event’s organizer, so it can’t change your Calendar.';
    }
  }

  return {
    kind,
    choosingCalendar,
    noCalendar,
    canAnswer,
    noSmtpBlocked,
    canDeclineQuietlyOnly,
    canCounter,
    showCounterButton,
    counterBlockedNote,
    canApply: invitation.can_apply,
    applyLabel,
    autoAppliedLabel,
    canAcceptCounter,
    canDeclineCounter,
    counterDecisionLabel,
    counterOutdated,
    isRecurring,
    responseNote,
    untrustedWarning,
  };
}

export interface InviteCardProps {
  readonly messageId: string;
  readonly invitation: MailInvitation;
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly calendars?: readonly CalendarResource[];
  /** Optional Sync Connections list used to detect CalDAV calendars for quiet-decline caveat copy. */
  readonly syncConnections?: readonly InviteSyncConnectionLike[];
  readonly mailInviteCalendarId?: string | null;
  readonly calendarDefaultId?: string | null;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly capabilities?: CapabilitySource;
  readonly isOffline?: boolean;
  readonly onInvitationUpdated?: (next: MailInvitation) => void;
  readonly testID?: string;
}

/**
 * Incoming `.ics` Calendar Invite Card mounted identically in grouped and flat
 * Email reader modes using `#1086` Calendar primitives and `#1088` offline
 * single-event invitation queueing (capability-gated on `mail_invitation_idempotency`).
 */
export function InviteCard({
  messageId,
  invitation: initialInvitation,
  apiClient,
  queueEngine,
  calendars,
  syncConnections: providedSyncConnections,
  mailInviteCalendarId,
  calendarDefaultId,
  dateTimePrefs,
  capabilities,
  isOffline = false,
  onInvitationUpdated,
  testID = 'invite-card',
}: InviteCardProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const queryClient = useContext(QueryClientContext);

  const [scopedOverride, setScopedOverride] = useState<{
    readonly messageId: string;
    readonly invitation: MailInvitation;
  } | null>(null);
  const invitation =
    scopedOverride && scopedOverride.messageId === messageId
      ? scopedOverride.invitation
      : initialInvitation;

  const writableCalendars = useMemo(
    () => (calendars ? filterWritableLocalCalendars(calendars) : []),
    [calendars],
  );
  const defaultCalendarId = useMemo(
    () =>
      resolveDefaultInviteCalendarId(writableCalendars, {
        mailInviteCalendarId,
        calendarDefaultId,
      }),
    [calendarDefaultId, mailInviteCalendarId, writableCalendars],
  );
  const [selectedCalendarId, setSelectedCalendarId] = useState<string | null>(
    () => defaultCalendarId,
  );
  const effectiveCalendarId = selectedCalendarId ?? defaultCalendarId;

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [queuedStatus, setQueuedStatus] = useState<InviteAnswer | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [editingRsvpMessageId, setEditingRsvpMessageId] = useState<string | null>(null);
  const isEditingRsvp = editingRsvpMessageId === messageId;
  const [declinePromptOpen, setDeclinePromptOpen] = useState(false);
  const [fetchedSyncConnections, setFetchedSyncConnections] = useState<
    readonly InviteSyncConnectionLike[]
  >([]);
  const retryIdempotencyRef = useRef<{
    readonly signature: string;
    readonly key: string;
  } | null>(null);
  const resolveRetryIdempotencyKey = useCallback((signature: string): string => {
    if (retryIdempotencyRef.current?.signature === signature) {
      return retryIdempotencyRef.current.key;
    }
    const key = newIdempotencyKey();
    retryIdempotencyRef.current = { signature, key };
    return key;
  }, []);
  const liveConnectionRef = useRef<{
    readonly apiClient: OutpostApiClient | null;
    readonly isOffline: boolean;
  }>({
    apiClient: apiClient ?? null,
    isOffline,
  });
  useLayoutEffect(() => {
    liveConnectionRef.current = {
      apiClient: apiClient ?? null,
      isOffline,
    };
  }, [apiClient, isOffline]);
  const getLiveConnection = useCallback(() => liveConnectionRef.current, []);

  // Counter-proposal form state (METHOD:COUNTER, online-only)
  const resolvedZone = dateTimePrefs?.timezone || getDeviceTimeZone();
  const [counterOpen, setCounterOpen] = useState(false);
  const initFields = useMemo(
    () => initialCounterFields(invitation, resolvedZone),
    [invitation, resolvedZone],
  );
  const [counterAllDay, setCounterAllDay] = useState(initFields.allDay);
  const [counterStartDate, setCounterStartDate] = useState(initFields.startDate);
  const [counterStartTime, setCounterStartTime] = useState(initFields.startTime);
  const [counterEndDate, setCounterEndDate] = useState(initFields.endDate);
  const [counterEndTime, setCounterEndTime] = useState(initFields.endTime);
  const [counterTimezone, setCounterTimezone] = useState(resolvedZone);
  const [counterAvailability, setCounterAvailability] = useState<'tentative' | 'declined'>(
    'tentative',
  );
  const [counterComment, setCounterComment] = useState('');

  // Organizer decline counter note
  const [declineNoteOpen, setDeclineNoteOpen] = useState(false);
  const [declineComment, setDeclineComment] = useState('');

  const state = useMemo(
    () => deriveInviteCardState(invitation, writableCalendars, calendars !== undefined),
    [calendars, invitation, writableCalendars],
  );

  const hasIdempotencyCapability = hasCapability(
    capabilities,
    MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
  );
  const supportsRsvpV2 = supportsCalendarRsvpV2(capabilities);

  useEffect(() => {
    if (
      !declinePromptOpen ||
      !invitation.saved?.synced ||
      providedSyncConnections !== undefined ||
      isOffline ||
      !apiClient ||
      typeof apiClient.GET !== 'function'
    ) {
      return;
    }
    let cancelled = false;
    void apiClient
      .GET('/api/v1/sync/connections', { params: { query: { limit: 100 } } })
      .then((res) => {
        if (cancelled || !res?.response?.ok || !Array.isArray(res.data?.items)) {
          return;
        }
        setFetchedSyncConnections(
          res.data.items.map((item) => ({ id: item.id, kind: item.kind })),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [apiClient, declinePromptOpen, invitation.saved?.synced, isOffline, providedSyncConnections]);

  const effectiveSyncConnections = providedSyncConnections ?? fetchedSyncConnections;
  const savedCalendar = useMemo(
    () =>
      invitation.saved?.calendar_id
        ? (calendars?.find((c) => c.id === invitation.saved?.calendar_id) ?? null)
        : null,
    [calendars, invitation.saved?.calendar_id],
  );
  const isCalDavSynced = useMemo(() => {
    const syncConnId = savedCalendar?.sync_connection_id;
    if (!invitation.saved?.synced || !syncConnId) {
      return false;
    }
    const conn = effectiveSyncConnections.find((c) => c.id === syncConnId);
    return isCalDavSyncConnection(conn);
  }, [effectiveSyncConnections, invitation.saved?.synced, savedCalendar]);

  const eventRange = useMemo(
    () =>
      formatEventRange(invitation.start, invitation.end, {
        allDay: invitation.all_day,
        timezone: resolvedZone,
        prefs: dateTimePrefs,
      }),
    [dateTimePrefs, invitation.all_day, invitation.end, invitation.start, resolvedZone],
  );

  const proposedRange = useMemo(() => {
    if (!invitation.proposed_start) {
      return null;
    }
    return formatEventRange(
      invitation.proposed_start,
      invitation.proposed_end ?? invitation.proposed_start,
      {
        allDay: invitation.proposed_all_day,
        timezone: resolvedZone,
        prefs: dateTimePrefs,
      },
    );
  }, [
    dateTimePrefs,
    invitation.proposed_all_day,
    invitation.proposed_end,
    invitation.proposed_start,
    resolvedZone,
  ]);

  const applyNextInvitation = useCallback(
    (next: MailInvitation | undefined, feedback?: string) => {
      if (next) {
        setScopedOverride({ messageId, invitation: next });
        onInvitationUpdated?.(next);
      }
      if (feedback) {
        setStatusMessage(feedback);
      }
    },
    [messageId, onInvitationUpdated],
  );

  const handleRsvp = useCallback(
    async (status: InviteAnswer, declineChoice?: DeclineChoicePayload) => {
      if (busyAction) {
        return;
      }
      setErrorMessage(null);
      setStatusMessage(null);

      const isV2Decline = status === 'declined' && supportsRsvpV2;
      const quietDecline = isV2Decline && declineChoice?.notify === false;
      const trimmedComment =
        isV2Decline && !quietDecline && declineChoice?.comment?.trim()
          ? declineChoice.comment.trim()
          : undefined;
      const targetCalendarId = !invitation.saved ? (effectiveCalendarId ?? undefined) : undefined;

      // Offline handling: queue single events when mail_invitation_idempotency is supported.
      if (isOffline) {
        if (state.isRecurring) {
          setErrorMessage('Connect to respond to recurring invitations.');
          return;
        }
        if (!hasIdempotencyCapability) {
          return;
        }
        if (!queueEngine) {
          setErrorMessage('Pending Changes unavailable.');
          return;
        }
        setBusyAction(`rsvp:${status}`);
        try {
          await enqueueSingleEventInvitationReply(queueEngine, {
            messageId,
            status,
            calendarId: targetCalendarId,
            ...(quietDecline ? { notify: false } : {}),
            ...(trimmedComment ? { comment: trimmedComment } : {}),
            isRecurring: false,
            capabilities,
            displayLabel: `${status === 'accepted' ? 'Accept' : status === 'tentative' ? 'Maybe' : 'Decline'} ${invitation.summary}`,
          });
          setDeclinePromptOpen(false);
          setEditingRsvpMessageId(null);
          setQueuedStatus(status);
          setStatusMessage('Response queued — will send when online.');
        } catch (err) {
          setErrorMessage(
            err instanceof Error ? err.message : 'Could not queue invitation response.',
          );
        } finally {
          setBusyAction(null);
        }
        return;
      }

      if (!apiClient) {
        setErrorMessage('Invitation service unavailable.');
        return;
      }
      setBusyAction(`rsvp:${status}`);
      const wasAlreadyTrashed = Boolean(invitation.saved?.trashed);
      try {
        const requestSignature = JSON.stringify({
          messageId,
          status,
          calendarId: targetCalendarId ?? null,
          notify: quietDecline ? false : true,
          comment: trimmedComment ?? '',
        });
        const idempotencyKey =
          hasIdempotencyCapability || isV2Decline
            ? resolveRetryIdempotencyKey(requestSignature)
            : undefined;
        const res = await apiClient.POST('/api/v1/mail/messages/{id}/invitation/response', {
          params: {
            path: { id: messageId },
            ...(idempotencyKey ? { header: { 'Idempotency-Key': idempotencyKey } } : {}),
          },
          body: {
            status,
            ...(targetCalendarId ? { calendar_id: targetCalendarId } : {}),
            ...(quietDecline ? { notify: false } : {}),
            ...(trimmedComment ? { comment: trimmedComment } : {}),
          },
        });
        if (!res.response.ok) {
          setErrorMessage('Could not send invitation response.');
          return;
        }
        retryIdempotencyRef.current = null;
        if (invitation.saved?.event_id) {
          dismissCalendarRestoreRsvpToast(invitation.saved.event_id);
        }
        setDeclinePromptOpen(false);
        setEditingRsvpMessageId(null);
        setQueuedStatus(null);
        const trashId = res.response.headers?.get?.('X-Outpost-Trash-Id')?.trim() || null;
        const movedNewlyToTrash = isV2Decline && !wasAlreadyTrashed && Boolean(trashId);
        const feedback =
          status === 'accepted'
            ? 'Accepted invitation.'
            : status === 'tentative'
              ? 'Responded Maybe.'
              : isV2Decline
                ? movedNewlyToTrash
                  ? 'Declined and moved to Calendar Trash.'
                  : quietDecline
                    ? 'Declined.'
                    : 'Decline sent.'
                : 'Declined invitation.';
        applyNextInvitation(res.data?.invitation ?? { ...invitation, status }, feedback);
        if (movedNewlyToTrash && trashId) {
          showTrashToast({
            id: `calendar-delete-${trashId}`,
            title: invitation.summary,
            singularLabel: 'event',
            onUndo: async () => {
              const live = getLiveConnection();
              if (!live.apiClient || live.isOffline) {
                showToast({ message: 'Connect to restore this event.' });
                return;
              }
              const restoreRes = await live.apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
                params: { path: { id: trashId } },
              });
              const restored = requireData(restoreRes);
              handleCalendarTrashRestoreResult(restored, {
                capabilities,
                getLiveConnection,
                onInvalidate: async () => {
                  await Promise.all([
                    queryClient?.invalidateQueries({ queryKey: ['calendar'] }),
                    queryClient?.invalidateQueries({ queryKey: ['mail'] }),
                  ]);
                },
              });
              await Promise.all([
                queryClient?.invalidateQueries({ queryKey: ['calendar'] }),
                queryClient?.invalidateQueries({ queryKey: ['mail'] }),
              ]);
            },
            onUndoError: (err) => {
              showToast({
                message: err instanceof Error && err.message.trim()
                  ? err.message.trim()
                  : 'Could not restore event.',
                tone: 'error',
              });
            },
          });
        }
        if (isV2Decline && queryClient) {
          void queryClient.invalidateQueries({ queryKey: ['calendar'] });
        }
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : 'Could not send response.');
      } finally {
        setBusyAction(null);
      }
    },
    [
      apiClient,
      applyNextInvitation,
      busyAction,
      capabilities,
      effectiveCalendarId,
      getLiveConnection,
      hasIdempotencyCapability,
      invitation,
      isOffline,
      messageId,
      queryClient,
      queueEngine,
      resolveRetryIdempotencyKey,
      state.isRecurring,
      supportsRsvpV2,
    ],
  );

  const handlePressRsvp = useCallback(
    (status: InviteAnswer) => {
      if (busyAction) {
        return;
      }
      if (status === 'declined' && supportsRsvpV2) {
        if (isOffline && (state.isRecurring || !hasIdempotencyCapability)) {
          void handleRsvp(status);
          return;
        }
        setErrorMessage(null);
        setDeclinePromptOpen(true);
        return;
      }
      void handleRsvp(status);
    },
    [busyAction, handleRsvp, hasIdempotencyCapability, isOffline, state.isRecurring, supportsRsvpV2],
  );

  const handleApply = useCallback(async () => {
    if (isOffline || busyAction || !apiClient) {
      return;
    }
    setBusyAction('apply');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await apiClient.POST('/api/v1/mail/messages/{id}/invitation/apply', {
        params: { path: { id: messageId } },
      });
      if (!res.response.ok) {
        setErrorMessage('Could not update Calendar event.');
        return;
      }
      applyNextInvitation(
        res.data?.invitation ?? { ...invitation, can_apply: false },
        invitation.method === 'cancel' ? 'Removed from Calendar.' : 'Calendar updated.',
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not apply update.');
    } finally {
      setBusyAction(null);
    }
  }, [apiClient, applyNextInvitation, busyAction, invitation, isOffline, messageId]);

  const handleSubmitCounter = useCallback(async () => {
    if (isOffline || busyAction || !apiClient) {
      return;
    }
    setBusyAction('counter');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const start = counterAllDay
        ? counterStartDate.trim()
        : `${counterStartDate.trim()}T${counterStartTime.trim()}:00`;
      const end = counterAllDay
        ? counterEndDate.trim()
        : `${counterEndDate.trim()}T${counterEndTime.trim()}:00`;

      const res = await apiClient.POST('/api/v1/mail/messages/{id}/invitation/counter', {
        params: { path: { id: messageId } },
        body: {
          start,
          end,
          all_day: counterAllDay,
          status: counterAvailability,
          ...(!counterAllDay ? { timezone: counterTimezone } : {}),
          ...(effectiveCalendarId ? { calendar_id: effectiveCalendarId } : {}),
          ...(counterComment.trim() ? { comment: counterComment.trim() } : {}),
          ...(invitation.recurrence_id ? { recurrence_id: invitation.recurrence_id } : {}),
        },
      });
      if (!res.response.ok) {
        setErrorMessage('Could not send time proposal.');
        return;
      }
      setCounterOpen(false);
      applyNextInvitation(
        res.data?.invitation,
        'New time proposal sent to the organizer.',
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not send time proposal.');
    } finally {
      setBusyAction(null);
    }
  }, [
    apiClient,
    applyNextInvitation,
    busyAction,
    counterAllDay,
    counterAvailability,
    counterComment,
    counterEndDate,
    counterEndTime,
    counterStartDate,
    counterStartTime,
    counterTimezone,
    effectiveCalendarId,
    invitation.recurrence_id,
    isOffline,
    messageId,
  ]);

  const handleAcceptCounter = useCallback(async () => {
    if (isOffline || busyAction || !apiClient) {
      return;
    }
    setBusyAction('accept_counter');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await apiClient.POST(
        '/api/v1/mail/messages/{id}/invitation/counter/accept',
        { params: { path: { id: messageId } } },
      );
      if (!res.response.ok) {
        setErrorMessage('Could not accept proposed time.');
        return;
      }
      applyNextInvitation(
        res.data?.invitation ?? {
          ...invitation,
          counter_decision: 'accepted',
          can_accept_counter: false,
          can_decline_counter: false,
        },
        'Accepted proposed time and updated guests.',
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not accept proposed time.');
    } finally {
      setBusyAction(null);
    }
  }, [apiClient, applyNextInvitation, busyAction, invitation, isOffline, messageId]);

  const handleDeclineCounter = useCallback(async () => {
    if (isOffline || busyAction || !apiClient) {
      return;
    }
    setBusyAction('decline_counter');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await apiClient.POST(
        '/api/v1/mail/messages/{id}/invitation/counter/decline',
        {
          params: { path: { id: messageId } },
          body: declineComment.trim() ? { comment: declineComment.trim() } : {},
        },
      );
      if (!res.response.ok) {
        setErrorMessage('Could not decline proposed time.');
        return;
      }
      setDeclineNoteOpen(false);
      applyNextInvitation(
        res.data?.invitation ?? {
          ...invitation,
          counter_decision: 'declined',
          can_accept_counter: false,
          can_decline_counter: false,
        },
        'Declined proposed time.',
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not decline proposed time.');
    } finally {
      setBusyAction(null);
    }
  }, [
    apiClient,
    applyNextInvitation,
    busyAction,
    declineComment,
    invitation,
    isOffline,
    messageId,
  ]);

  const cardRadius = effectiveSurface === 'flat' ? radii.none : radii.md;
  const HeaderIcon =
    invitation.method === 'cancel'
      ? CalendarX2
      : invitation.method === 'counter'
        ? CalendarClock
        : invitation.status === 'accepted'
          ? CalendarCheck
          : CalendarDays;

  const clashes = invitation.clashes ?? [];
  const activeStatus = queuedStatus ?? invitation.status;
  const isAnsweredRsvp = isAnsweredParticipation(activeStatus);
  const rsvpStatusLabel = formatRsvpStatusLabel(activeStatus);
  const showRsvpSection = state.canAnswer || (supportsRsvpV2 && state.canDeclineQuietlyOnly);
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  return (
    <View
      testID={testID}
      style={[
        styles.card,
        {
          backgroundColor: colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderRadius: cardRadius,
          padding: spacing.md,
        },
      ]}
    >
      <View style={styles.topRow}>
        <HeaderIcon
          size={16}
          color={invitation.method === 'cancel' ? colors.statusErr : colors.accentText}
          strokeWidth={1.9}
        />
        <Text
          testID="invite-card-kind"
          style={[
            typography.caption,
            {
              color: invitation.method === 'cancel' ? colors.statusErr : colors.accentText,
              fontWeight: '600',
            },
          ]}
        >
          {state.kind}
        </Text>
        {state.counterDecisionLabel ? (
          <View
            style={[
              styles.badge,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.pill,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {state.counterDecisionLabel}
            </Text>
          </View>
        ) : null}
      </View>

      <Text
        testID="invite-card-summary"
        style={[typography.bodyMedium, { color: colors.textPrimary }]}
      >
        {invitation.summary || '(Untitled event)'}
      </Text>

      <Text testID="invite-card-time" style={[typography.secondary, { color: colors.textSecondary }]}>
        {eventRange.summary}
      </Text>

      {invitation.recurrence_summary ? (
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          Repeats: {invitation.recurrence_summary}
        </Text>
      ) : null}

      {invitation.location ? (
        <View style={styles.metaRow}>
          <MapPin size={13} color={colors.textMuted} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            {invitation.location}
          </Text>
        </View>
      ) : null}

      <View style={styles.metaRow}>
        <User size={13} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
          Organizer: {partyLabel(invitation.organizer)}
        </Text>
      </View>

      {invitation.method === 'reply' && invitation.replier ? (
        <Text style={[typography.secondary, { color: colors.textPrimary }]}>
          {partyLabel(invitation.replier)}{' '}
          {REPLY_VERBS[invitation.replier.status ?? 'needs_action'] ?? 'answered'} this event.
        </Text>
      ) : null}

      {invitation.method === 'counter' && proposedRange ? (
        <View
          testID="invite-proposed-time-box"
          style={[
            styles.proposalBox,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
            Proposed time
            {invitation.replier ? ` · ${partyLabel(invitation.replier)}` : ''}
          </Text>
          <Text style={[typography.secondary, { color: colors.textPrimary }]}>
            {proposedRange.summary}
          </Text>
          {invitation.comment ? (
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {invitation.comment}
            </Text>
          ) : null}
        </View>
      ) : null}

      {invitation.method === 'declinecounter' && invitation.comment ? (
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          Note: {invitation.comment}
        </Text>
      ) : null}

      {/* Schedule conflict hints */}
      {clashes.length > 0 ? (
        <View
          testID="invite-clashes"
          style={[
            styles.clashBox,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.statusWarn,
              borderRadius: radii.sm,
            },
          ]}
        >
          {clashes.map((clash, idx) => {
            const clashRange = formatEventRange(clash.start, clash.end, {
              allDay: clash.all_day,
              timezone: resolvedZone,
              prefs: dateTimePrefs,
            });
            return (
              <View key={`${clash.summary}:${idx}`} style={styles.metaRow}>
                <TriangleAlert size={14} color={colors.statusWarn} strokeWidth={1.85} />
                <Text style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}>
                  Conflicts with {clash.summary} ({clashRange.summary})
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {state.untrustedWarning ? (
        <View style={styles.metaRow}>
          <ShieldAlert size={14} color={colors.statusWarn} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            {state.untrustedWarning}
          </Text>
        </View>
      ) : null}

      {state.autoAppliedLabel ? (
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          {state.autoAppliedLabel}
        </Text>
      ) : null}

      {/* Writable Calendar picker (shared #1086 primitive) */}
      {state.choosingCalendar && !state.noCalendar ? (
        <WritableCalendarPicker
          value={effectiveCalendarId}
          onChange={(id) => setSelectedCalendarId(id)}
          apiClient={apiClient}
          calendars={calendars}
          mailInviteCalendarId={mailInviteCalendarId}
          calendarDefaultId={calendarDefaultId}
          label="Save to calendar"
          disabled={busyAction !== null}
        />
      ) : null}

      {/* Request RSVP actions (Accept / Maybe / Decline, collapsed behind Edit RSVP when answered) */}
      {showRsvpSection ? (
        isOffline && !state.isRecurring && !hasIdempotencyCapability ? (
          <CapabilityGateNotice
            capability={MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY}
            capabilities={capabilities}
            featureLabel="Offline invitation replies"
            description="Connect to your Instance to reply, or upgrade your Outpost server to queue single-event replies offline."
            variant="inline"
          />
        ) : isAnsweredRsvp && !isEditingRsvp && rsvpStatusLabel ? (
          <View testID="invite-rsvp-collapsed" style={styles.collapsedRsvpRow}>
            <View style={styles.collapsedRsvpStatus}>
              {activeStatus === 'accepted' ? (
                <Check size={14} color={colors.accentText} strokeWidth={2.2} />
              ) : null}
              <Text
                testID="invite-rsvp-status-label"
                style={[
                  typography.bodyMedium,
                  {
                    color:
                      activeStatus === 'declined' ? colors.textSecondary : colors.textPrimary,
                  },
                ]}
              >
                {rsvpStatusLabel}
              </Text>
            </View>
            <Pressable
              testID="invite-edit-rsvp"
              disabled={busyAction !== null}
              onPress={() => setEditingRsvpMessageId(messageId)}
              accessibilityRole="button"
              accessibilityLabel="Edit RSVP"
              accessibilityState={{ disabled: busyAction !== null }}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                  borderRadius: controlRadius,
                  opacity: busyAction !== null ? 0.45 : 1,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                Edit RSVP
              </Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.buttonRow}>
            {RSVP_CHOICE_BUTTONS.map((opt) => {
              const selected = activeStatus === opt.status;
              const disabledByNoSmtp =
                state.canDeclineQuietlyOnly && opt.status !== 'declined';
              const disabled =
                busyAction !== null ||
                disabledByNoSmtp ||
                (isOffline && state.isRecurring);
              return (
                <Pressable
                  key={opt.status}
                  testID={`invite-rsvp-${opt.status}`}
                  disabled={disabled}
                  onPress={() => handlePressRsvp(opt.status)}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled }}
                  accessibilityLabel={opt.label}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderColor: selected ? colors.accent : colors.borderHairline,
                      backgroundColor: selected
                        ? colors.accentSoft
                        : pressed && !disabled
                          ? colors.bgHover
                          : colors.bgElevated,
                      borderRadius: controlRadius,
                      opacity: disabled ? 0.45 : 1,
                    },
                  ]}
                >
                  {selected ? (
                    <Check size={14} color={colors.accentText} strokeWidth={2.2} />
                  ) : null}
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: selected ? colors.accentText : colors.textPrimary,
                        fontWeight: selected ? '600' : '500',
                      },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
            {isEditingRsvp ? (
              <Pressable
                testID="invite-edit-rsvp-cancel"
                onPress={() => setEditingRsvpMessageId(null)}
                accessibilityRole="button"
                style={[styles.cancelRsvpBtn]}
              >
                <Text style={[typography.caption, { color: colors.textMuted }]}>Cancel</Text>
              </Pressable>
            ) : null}
          </View>
        )
      ) : null}

      <DeclineInvitationSheet
        visible={declinePromptOpen}
        eventTitle={invitation.summary}
        subtitle={
          isOffline
            ? 'Offline — your decline will be queued and sent when connected.'
            : invitation.occurrence
              ? 'This event only'
              : undefined
        }
        notifyDisabled={state.noSmtpBlocked}
        notifyDisabledReason={invitation.reply_blocked_reason}
        isCalDav={isCalDavSynced}
        busy={busyAction === 'rsvp:declined'}
        errorMessage={errorMessage}
        onSubmit={(choice) => void handleRsvp('declined', choice)}
        onDismiss={() => {
          setErrorMessage(null);
          setDeclinePromptOpen(false);
        }}
        testID="invite-decline-sheet"
        sheetTestID="invite-decline-modal"
      />

      {isOffline && state.canAnswer && state.isRecurring ? (
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          Connect to respond to recurring invitations.
        </Text>
      ) : null}

      {/* Propose new time button (METHOD:COUNTER, online-only) */}
      {state.showCounterButton ? (
        <View style={styles.counterSection}>
          <Pressable
            testID="invite-propose-time-toggle"
            disabled={!state.canCounter || isOffline || busyAction !== null}
            onPress={() => setCounterOpen((prev) => !prev)}
            accessibilityRole="button"
            accessibilityState={{
              disabled: !state.canCounter || isOffline || busyAction !== null,
              expanded: counterOpen,
            }}
            style={({ pressed }) => [
              styles.secondaryBtn,
              {
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: !state.canCounter || isOffline ? 0.45 : 1,
              },
            ]}
          >
            <CalendarClock size={14} color={colors.textPrimary} strokeWidth={1.85} />
            <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '500' }]}>
              Propose new time
            </Text>
          </Pressable>
          {isOffline && state.canCounter ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              Connect to propose a new time.
            </Text>
          ) : null}
          {state.counterBlockedNote ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              {state.counterBlockedNote}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Inline METHOD:COUNTER form */}
      {counterOpen && !isOffline ? (
        <View
          testID="invite-counter-form"
          style={[
            styles.counterForm,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              padding: spacing.sm,
            },
          ]}
        >
          <View style={styles.switchRow}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>All day</Text>
            <Switch
              testID="invite-counter-allday"
              value={counterAllDay}
              onValueChange={setCounterAllDay}
            />
          </View>

          <View style={styles.fieldRow}>
            <View style={styles.fieldCol}>
              <Text style={[typography.caption, { color: colors.textMuted }]}>Start date</Text>
              <TextInput
                testID="invite-counter-start-date"
                value={counterStartDate}
                onChangeText={setCounterStartDate}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={colors.textMuted}
                style={[
                  styles.input,
                  typography.secondary,
                  {
                    color: colors.textPrimary,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                  },
                ]}
              />
            </View>
            {!counterAllDay ? (
              <View style={styles.fieldCol}>
                <Text style={[typography.caption, { color: colors.textMuted }]}>Start time</Text>
                <TextInput
                  testID="invite-counter-start-time"
                  value={counterStartTime}
                  onChangeText={setCounterStartTime}
                  placeholder="HH:MM"
                  placeholderTextColor={colors.textMuted}
                  style={[
                    styles.input,
                    typography.secondary,
                    {
                      color: colors.textPrimary,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
              </View>
            ) : null}
          </View>

          <View style={styles.fieldRow}>
            <View style={styles.fieldCol}>
              <Text style={[typography.caption, { color: colors.textMuted }]}>End date</Text>
              <TextInput
                testID="invite-counter-end-date"
                value={counterEndDate}
                onChangeText={setCounterEndDate}
                placeholder="YYYY-MM-DD"
                placeholderTextColor={colors.textMuted}
                style={[
                  styles.input,
                  typography.secondary,
                  {
                    color: colors.textPrimary,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                  },
                ]}
              />
            </View>
            {!counterAllDay ? (
              <View style={styles.fieldCol}>
                <Text style={[typography.caption, { color: colors.textMuted }]}>End time</Text>
                <TextInput
                  testID="invite-counter-end-time"
                  value={counterEndTime}
                  onChangeText={setCounterEndTime}
                  placeholder="HH:MM"
                  placeholderTextColor={colors.textMuted}
                  style={[
                    styles.input,
                    typography.secondary,
                    {
                      color: colors.textPrimary,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
              </View>
            ) : null}
          </View>

          {!counterAllDay ? (
            <TimeZonePicker
              value={counterTimezone}
              onChange={setCounterTimezone}
              label="Time zone"
              testID="invite-counter-timezone"
            />
          ) : null}

          <View style={styles.buttonRow}>
            <Pressable
              testID="invite-counter-avail-tentative"
              onPress={() => setCounterAvailability('tentative')}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderColor:
                    counterAvailability === 'tentative' ? colors.accent : colors.borderHairline,
                  backgroundColor:
                    counterAvailability === 'tentative' ? colors.accentSoft : colors.bgCanvas,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                Original time: Maybe
              </Text>
            </Pressable>
            <Pressable
              testID="invite-counter-avail-declined"
              onPress={() => setCounterAvailability('declined')}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderColor:
                    counterAvailability === 'declined' ? colors.accent : colors.borderHairline,
                  backgroundColor:
                    counterAvailability === 'declined' ? colors.accentSoft : colors.bgCanvas,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                Original time: Decline
              </Text>
            </Pressable>
          </View>

          <TextInput
            testID="invite-counter-comment"
            value={counterComment}
            onChangeText={setCounterComment}
            placeholder="Optional note to organizer"
            placeholderTextColor={colors.textMuted}
            style={[
              styles.input,
              typography.secondary,
              {
                color: colors.textPrimary,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          />

          <View style={styles.buttonRow}>
            <Pressable
              testID="invite-counter-submit"
              disabled={busyAction !== null}
              onPress={() => void handleSubmitCounter()}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderColor: colors.accent,
                  backgroundColor: colors.accent,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                Send proposal
              </Text>
            </Pressable>
            <Pressable
              testID="invite-counter-cancel"
              onPress={() => setCounterOpen(false)}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgCanvas,
                  borderRadius: radii.sm,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>Cancel</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Update / Remove (CANCEL / REPLY / newer REQUEST, online-only) */}
      {state.canApply ? (
        <View style={styles.buttonRow}>
          <Pressable
            testID="invite-apply-button"
            disabled={isOffline || busyAction !== null}
            onPress={() => void handleApply()}
            accessibilityRole="button"
            accessibilityState={{ disabled: isOffline || busyAction !== null }}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                borderColor:
                  invitation.method === 'cancel' ? colors.statusErr : colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                borderRadius: radii.sm,
                opacity: isOffline ? 0.45 : 1,
              },
            ]}
          >
            <Text
              style={[
                typography.caption,
                {
                  color: invitation.method === 'cancel' ? colors.statusErr : colors.textPrimary,
                  fontWeight: '600',
                },
              ]}
            >
              {state.applyLabel}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Organizer Accept new time / Decline proposal (online-only) */}
      {state.canAcceptCounter || state.canDeclineCounter ? (
        <View style={styles.counterSection}>
          <View style={styles.buttonRow}>
            {state.canAcceptCounter ? (
              <Pressable
                testID="invite-accept-counter"
                disabled={isOffline || busyAction !== null}
                onPress={() => void handleAcceptCounter()}
                accessibilityRole="button"
                accessibilityState={{ disabled: isOffline || busyAction !== null }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderColor: colors.accent,
                    backgroundColor: pressed ? colors.bgHover : colors.accentSoft,
                    borderRadius: radii.sm,
                    opacity: isOffline ? 0.45 : 1,
                  },
                ]}
              >
                <Check size={14} color={colors.accentText} strokeWidth={2} />
                <Text
                  style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}
                >
                  Accept new time
                </Text>
              </Pressable>
            ) : null}

            {state.canDeclineCounter ? (
              <Pressable
                testID="invite-decline-counter"
                disabled={isOffline || busyAction !== null}
                onPress={() => setDeclineNoteOpen((prev) => !prev)}
                accessibilityRole="button"
                accessibilityState={{ disabled: isOffline || busyAction !== null }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    borderRadius: radii.sm,
                    opacity: isOffline ? 0.45 : 1,
                  },
                ]}
              >
                <X size={14} color={colors.statusErr} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.statusErr, fontWeight: '600' }]}>
                  Decline proposal
                </Text>
              </Pressable>
            ) : null}
          </View>

          {isOffline ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              Connect to respond to time proposals.
            </Text>
          ) : null}

          {declineNoteOpen && !isOffline ? (
            <View style={styles.declineRow}>
              <TextInput
                testID="invite-decline-comment"
                value={declineComment}
                onChangeText={setDeclineComment}
                placeholder="Optional note to guest"
                placeholderTextColor={colors.textMuted}
                style={[
                  styles.input,
                  typography.secondary,
                  {
                    flex: 1,
                    color: colors.textPrimary,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                  },
                ]}
              />
              <Pressable
                testID="invite-decline-confirm"
                disabled={busyAction !== null}
                onPress={() => void handleDeclineCounter()}
                accessibilityRole="button"
                style={[
                  styles.actionBtn,
                  {
                    borderColor: colors.statusErr,
                    backgroundColor: colors.bgElevated,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.statusErr, fontWeight: '600' }]}>
                  Confirm
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {state.counterOutdated ? (
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          This proposal is for an older version of the event.
        </Text>
      ) : null}

      {state.responseNote ? (
        <Text style={[typography.caption, { color: colors.textMuted }]}>{state.responseNote}</Text>
      ) : null}

      {queuedStatus ? (
        <Text
          testID="invite-queued-notice"
          style={[typography.caption, { color: colors.accentText }]}
        >
          Response queued — will send when online.
        </Text>
      ) : statusMessage ? (
        <Text
          testID="invite-status-message"
          style={[typography.caption, { color: colors.textSecondary }]}
        >
          {statusMessage}
        </Text>
      ) : null}

      {errorMessage ? (
        <Text testID="invite-error-message" style={[typography.caption, { color: colors.statusErr }]}>
          {errorMessage}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    gap: 8,
    marginVertical: 8,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexWrap: 'wrap',
  },
  badge: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  proposalBox: {
    borderWidth: 1,
    padding: 8,
    gap: 3,
  },
  clashBox: {
    borderWidth: 1,
    padding: 8,
    gap: 4,
  },
  buttonRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
    marginTop: 2,
  },
  collapsedRsvpRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginTop: 2,
  },
  collapsedRsvpStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  cancelRsvpBtn: {
    paddingHorizontal: 6,
    paddingVertical: 6,
  },
  actionBtn: {
    minHeight: Math.min(38, designChromeMetrics.touchTargetMin),
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  secondaryBtn: {
    alignSelf: 'flex-start',
    minHeight: Math.min(36, designChromeMetrics.touchTargetMin),
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  counterSection: {
    gap: 6,
  },
  counterForm: {
    borderWidth: 1,
    gap: 8,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  fieldRow: {
    flexDirection: 'row',
    gap: 8,
  },
  fieldCol: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  input: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    minHeight: 36,
  },
  declineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
