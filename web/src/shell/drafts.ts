/*
 * Cross-Pillar draft aggregation for the Workspace shell.
 *
 * - Feeds the Navigation Rail's subtle per-Pillar draft indicator dots
 *   (`usePillarDraftFlags`).
 * - Owns the shell-level `beforeunload` guard (`useCrossPillarUnloadGuard`) so
 *   refreshing or closing the browser tab warns even after switching away to
 *   another Pillar while holding an unsaved Calendar, Contact, or Email draft.
 * - Clears all in-session client draft stores on sign-out or user switch
 *   (`clearAllDraftsForUser`).
 */
import { useEffect } from 'react';
import { hasCalendarDraftForUser, useCalendarEventDraft } from '../calendar/event-draft-store';
import { hasContactDraftForUser, useContactDraft } from '../contacts/contact-draft-store';
import { useCompose } from '../mail/compose/store';
import { clearMailSessionViews } from '../mail/unified-nav';
import { hasNotesDraftForUser, useNotesDraft } from '../notes/note-draft-store';

export type DraftPillar = 'mail' | 'notes' | 'calendar' | 'contacts';

export function usePillarDraftFlags(userID: string): Record<DraftPillar, boolean> {
  const mail = useCompose((s) => s.hasDraft);
  const notes = useNotesDraft((s) => hasNotesDraftForUser(s.active, userID));
  const calendar = useCalendarEventDraft((s) => hasCalendarDraftForUser(s.session, userID));
  const contacts = useContactDraft((s) => hasContactDraftForUser(s.session, userID));
  return { mail, notes, calendar, contacts };
}

export function hasUnloadBlockingDraft(userID: string): boolean {
  if (hasCalendarDraftForUser(useCalendarEventDraft.getState().session, userID)) return true;
  if (hasContactDraftForUser(useContactDraft.getState().session, userID)) return true;
  if (useCompose.getState().hasUnsavedChanges) return true;
  return false;
}

let unloadGuardSuppressed = false;

export function setUnloadGuardSuppressed(suppressed: boolean) {
  unloadGuardSuppressed = suppressed;
}

export function useCrossPillarUnloadGuard(userID: string) {
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (unloadGuardSuppressed || !hasUnloadBlockingDraft(userID)) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [userID]);
}

export function clearAllDraftsForUser(userID: string) {
  useCalendarEventDraft.getState().clear(userID);
  useContactDraft.getState().clear(userID);
  useNotesDraft.getState().clear(userID);
  useCompose.getState().reset();
  clearMailSessionViews(userID);
}
