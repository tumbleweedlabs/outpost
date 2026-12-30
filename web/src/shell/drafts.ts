/*
 * Cross-Pillar draft aggregation for the Workspace shell.
 *
 * - Feeds the Navigation Rail's subtle per-Pillar draft indicator dots
 *   (`usePillarDraftFlags`).
 * - Registers Pillar draft blockers with the Shell unload-guard registry
 *   (`useCrossPillarUnloadGuard`) so refreshing or closing the browser tab
 *   warns even after switching away to another Pillar while holding an unsaved
 *   Calendar, Contact, or Email draft.
 * - Clears all in-session client draft stores on sign-out or user switch
 *   (`clearAllDraftsForUser`).
 */
import { useStore } from 'zustand';
import { calendarDraftSlot, hasCalendarDraftInSlot } from '../calendar/event-session/draft-slot';
import { hasContactDraftForUser, useContactDraft } from '../contacts/contact-draft-store';
import { useCompose } from '../mail/compose/store';
import { clearMailSessionViews } from '../mail/unified-nav';
import { hasNotesDraftForUser, useNotesDraft } from '../notes/note-draft-store';
import { useUnloadBlocker } from './unload-guard';

export type DraftPillar = 'mail' | 'notes' | 'calendar' | 'contacts';

export function isDraftPillar(slug: string): slug is DraftPillar {
  return slug === 'mail' || slug === 'notes' || slug === 'calendar' || slug === 'contacts';
}

export function usePillarDraftFlags(userID: string): Record<DraftPillar, boolean> {
  const mail = useCompose((s) => s.hasDraft);
  const notes = useNotesDraft((s) => hasNotesDraftForUser(s.active, userID));
  const calendar = useStore(calendarDraftSlot, (s) => hasCalendarDraftInSlot(s, userID));
  const contacts = useContactDraft((s) => hasContactDraftForUser(s.session, userID));
  return { mail, notes, calendar, contacts };
}

export function hasUnloadBlockingDraft(userID: string): boolean {
  if (hasCalendarDraftInSlot(calendarDraftSlot.getState(), userID)) return true;
  if (hasContactDraftForUser(useContactDraft.getState().session, userID)) return true;
  if (useCompose.getState().hasUnsavedChanges) return true;
  return false;
}

export function useCrossPillarUnloadGuard(userID: string) {
  useUnloadBlocker(() => hasUnloadBlockingDraft(userID));
}

export function clearAllDraftsForUser(userID: string) {
  calendarDraftSlot.getState().clear(userID);
  useContactDraft.getState().clear(userID);
  useNotesDraft.getState().clear(userID);
  useCompose.getState().reset();
  clearMailSessionViews(userID);
}
