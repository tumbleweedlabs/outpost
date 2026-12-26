import { MessageSquare, Send, VolumeX } from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { SwipeDismissSheet } from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import { MAX_DECLINE_NOTE_LENGTH, countUnicodeChars } from './rsvp-ui';

export interface DeclineChoicePayload {
  readonly notify: boolean;
  readonly comment?: string;
}

export interface DeclineInvitationSheetProps {
  readonly visible: boolean;
  /** Event title shown in sheet context copy. */
  readonly eventTitle?: string | null;
  /** Optional scope/context subtitle (e.g. "This event only" or offline notice). */
  readonly subtitle?: string | null;
  /** True when a local emailed invite has no outbound SMTP Mail Account configured. */
  readonly notifyDisabled?: boolean;
  /** Clear inline explanation shown when `notifyDisabled` is true. */
  readonly notifyDisabledReason?: string | null;
  /** True when the target event lives on a synced CalDAV Calendar (shows quiet-mode caveat). */
  readonly isCalDav?: boolean;
  /** True while a decline submission is in flight. */
  readonly busy?: boolean;
  /** Optional submission error shown inline inside the open sheet without discarding the typed note. */
  readonly errorMessage?: string | null;
  readonly onSubmit: (choice: DeclineChoicePayload) => void | Promise<void>;
  readonly onDismiss: () => void;
  readonly testID?: string;
  readonly sheetTestID?: string;
}

const DEFAULT_NO_SMTP_REASON =
  'No outbound SMTP Mail Account is configured to notify the organizer. You can still decline without notifying.';

const CALDAV_QUIET_CAVEAT =
  'Some CalDAV servers still notify organizers when you decline without notifying.';

/**
 * Shared Outlook-style Decline prompt sheet for Received Invitations across
 * Calendar Event Detail (Delete & RSVP Decline) and Email `InviteCard`
 * (Spec #1426 / ADR-0038).
 *
 * Honors `effectiveSurface` (`'phone' | 'flat'`) on native tablets per ADR-0035.
 */
export function DeclineInvitationSheet({
  visible,
  eventTitle,
  subtitle,
  notifyDisabled = false,
  notifyDisabledReason,
  isCalDav = false,
  busy = false,
  errorMessage = null,
  onSubmit,
  onDismiss,
  testID = 'decline-invitation-sheet',
  sheetTestID = 'decline-invitation-modal',
}: DeclineInvitationSheetProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [prevVisible, setPrevVisible] = useState(visible);
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState('');

  if (visible !== prevVisible) {
    setPrevVisible(visible);
    if (visible) {
      setNoteOpen(false);
      setNoteText('');
    }
  }

  const trimmedNote = noteText.trim();
  const noteLength = countUnicodeChars(trimmedNote);
  const noteTooLong = noteLength > MAX_DECLINE_NOTE_LENGTH;
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const notifyActionDisabled = busy || notifyDisabled;
  const quietActionDisabled = busy;
  const noteSubmitDisabled = busy || notifyDisabled || noteTooLong;

  const cleanTitle = eventTitle?.trim() || 'this invitation';
  const resolvedNoSmtpReason = notifyDisabledReason?.trim() || DEFAULT_NO_SMTP_REASON;

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      tabletMaxWidth={440}
      backdropAccessibilityLabel="Close decline options"
      testID={testID}
      sheetTestID={sheetTestID}
    >
      <View
        style={{
          paddingHorizontal: spacing.lg,
          paddingTop: spacing.xs,
          paddingBottom: spacing.md,
          gap: spacing.md,
        }}
      >
        <View style={styles.headerBlock}>
          <Text style={[typography.heading, { color: colors.textPrimary }]}>
            Decline invitation?
          </Text>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            {subtitle?.trim()
              ? `${cleanTitle} · ${subtitle.trim()}`
              : `Choose whether to notify the organizer that you declined "${cleanTitle}".`}
          </Text>
        </View>

        {notifyDisabled ? (
          <View
            testID="decline-notify-disabled-notice"
            style={[
              styles.noticeBox,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: controlRadius,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {resolvedNoSmtpReason}
            </Text>
          </View>
        ) : null}

        {errorMessage ? (
          <Text
            testID="decline-sheet-error"
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.statusErr }]}
          >
            {errorMessage}
          </Text>
        ) : null}

        {noteOpen && !notifyDisabled ? (
          <View testID="decline-note-composer" style={styles.noteComposer}>
            <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
              Note to organizer (plain text)
            </Text>
            <TextInput
              testID="decline-note-input"
              value={noteText}
              onChangeText={setNoteText}
              placeholder="Add an optional reason (e.g. schedule conflict)"
              placeholderTextColor={colors.textMuted}
              multiline
              textAlignVertical="top"
              editable={!busy}
              style={[
                typography.body,
                styles.noteInput,
                {
                  color: colors.textPrimary,
                  backgroundColor: colors.bgCanvas,
                  borderColor: noteTooLong ? colors.statusErr : colors.borderStrong,
                  borderRadius: controlRadius,
                },
              ]}
            />
            <View style={styles.noteMetaRow}>
              {noteTooLong ? (
                <Text
                  testID="decline-note-error"
                  accessibilityRole="alert"
                  style={[typography.caption, { color: colors.statusErr, flex: 1 }]}
                >
                  Keep your decline note to 2,000 characters or fewer.
                </Text>
              ) : (
                <Text style={[typography.caption, { color: colors.textMuted, flex: 1 }]}>
                  {`${noteLength.toLocaleString()} / ${MAX_DECLINE_NOTE_LENGTH.toLocaleString()}`}
                </Text>
              )}
            </View>
            <View style={styles.actionsColumn}>
              <Pressable
                testID="decline-note-submit"
                disabled={noteSubmitDisabled}
                accessibilityRole="button"
                accessibilityState={{ disabled: noteSubmitDisabled }}
                onPress={() =>
                  void onSubmit(
                    trimmedNote.length > 0
                      ? { notify: true, comment: trimmedNote }
                      : { notify: true },
                  )
                }
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    backgroundColor: colors.statusErr,
                    borderColor: colors.statusErr,
                    borderRadius: controlRadius,
                    opacity: noteSubmitDisabled ? 0.45 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Send size={15} color={colors.accentFg} strokeWidth={2} />
                <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                  Decline &amp; send
                </Text>
              </Pressable>
              <Pressable
                testID="decline-note-back"
                disabled={busy}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy }}
                onPress={() => setNoteOpen(false)}
                style={[
                  styles.actionBtn,
                  {
                    backgroundColor: 'transparent',
                    borderColor: colors.borderHairline,
                    borderRadius: controlRadius,
                  },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                  Back
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={styles.actionsColumn}>
            <Pressable
              testID="decline-option-send"
              disabled={notifyActionDisabled}
              accessibilityRole="button"
              accessibilityLabel="Decline & send"
              accessibilityState={{ disabled: notifyActionDisabled }}
              onPress={() => void onSubmit({ notify: true })}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  backgroundColor: colors.statusErr,
                  borderColor: colors.statusErr,
                  borderRadius: controlRadius,
                  opacity: notifyActionDisabled ? 0.45 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Send size={15} color="#FFFFFF" strokeWidth={2} />
              <Text style={[typography.bodySemibold, { color: '#FFFFFF' }]}>
                Decline &amp; send
              </Text>
            </Pressable>

            <Pressable
              testID="decline-option-note"
              disabled={notifyActionDisabled}
              accessibilityRole="button"
              accessibilityLabel="Decline with a note…"
              accessibilityState={{ disabled: notifyActionDisabled }}
              onPress={() => setNoteOpen(true)}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  backgroundColor: pressed && !notifyActionDisabled ? colors.bgHover : colors.bgCanvas,
                  borderColor: colors.borderStrong,
                  borderRadius: controlRadius,
                  opacity: notifyActionDisabled ? 0.45 : 1,
                },
              ]}
            >
              <MessageSquare size={15} color={colors.textPrimary} strokeWidth={1.9} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Decline with a note…
              </Text>
            </Pressable>

            <View style={styles.quietOptionBlock}>
              <Pressable
                testID="decline-option-quiet"
                disabled={quietActionDisabled}
                accessibilityRole="button"
                accessibilityLabel="Decline without notifying"
                accessibilityState={{ disabled: quietActionDisabled }}
                onPress={() => void onSubmit({ notify: false })}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    backgroundColor:
                      pressed && !quietActionDisabled ? colors.bgHover : colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: controlRadius,
                    opacity: quietActionDisabled ? 0.45 : 1,
                  },
                ]}
              >
                <VolumeX size={15} color={colors.textPrimary} strokeWidth={1.9} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Decline without notifying
                </Text>
              </Pressable>
              {isCalDav ? (
                <Text
                  testID="decline-caldav-caveat"
                  style={[typography.caption, styles.caldavCaveat, { color: colors.textMuted }]}
                >
                  {CALDAV_QUIET_CAVEAT}
                </Text>
              ) : null}
            </View>

            <Pressable
              testID="decline-option-cancel"
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              accessibilityState={{ disabled: busy }}
              onPress={onDismiss}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: 'transparent',
                  borderColor: colors.borderHairline,
                  borderRadius: controlRadius,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>Cancel</Text>
            </Pressable>
          </View>
        )}
      </View>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  headerBlock: {
    gap: 4,
  },
  noticeBox: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  actionsColumn: {
    gap: 10,
  },
  quietOptionBlock: {
    gap: 4,
  },
  caldavCaveat: {
    paddingHorizontal: 4,
  },
  actionBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  noteComposer: {
    gap: 8,
  },
  noteInput: {
    minHeight: 96,
    maxHeight: 160,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  noteMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});
