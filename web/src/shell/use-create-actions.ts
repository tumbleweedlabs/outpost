/*
 * Shared Universal Create live availability, icons, and execution hook.
 *
 * Used by both HeaderNew (Split + New button & chevron menu) and HeaderSearch
 * (position-0 `create:` operator) so labels, ordering, availability, and
 * execution stay identical across both surfaces.
 */
import { useNavigate } from '@tanstack/react-router';
import {
  BookUser,
  CalendarClock,
  CalendarDays,
  CalendarPlus,
  FilePlus2,
  FolderPlus,
  FolderUp,
  LayoutTemplate,
  SquareCheckBig,
  SquarePen,
  Upload,
  UserPlus,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useContext, useMemo } from 'react';
import { useDriveUploads } from '../drive/uploads';
import { openCompose } from '../mail/compose/store';
import { requestWorkbenchQuickAdd } from '../workbench/workbench-store';
import {
  createPillarForPath,
  mergeCreateAvailability,
  runRegisteredCreateHandler,
  useCreateRegistry,
  type CreateActionAvailability,
  type CreateActionDefinition,
  type CreateActionId,
  type CreateActionSeed,
} from './create-actions';
import { ShellToday } from './shortcut-actions';

export const createActionIcons: Record<CreateActionId, LucideIcon> = {
  'mail.compose': SquarePen,
  'mail.meetingInvite': CalendarClock,
  'drive.upload': Upload,
  'drive.uploadFolder': FolderUp,
  'drive.newFolder': FolderPlus,
  'notes.newNote': FilePlus2,
  'notes.newFolder': FolderPlus,
  'notes.today': CalendarDays,
  'notes.fromTemplate': LayoutTemplate,
  'calendar.newEvent': CalendarPlus,
  'calendar.newCalendar': CalendarDays,
  'contacts.newContact': UserPlus,
  'contacts.newAddressBook': BookUser,
  'tasks.newTask': SquareCheckBig,
};

export function useCreateActions(path: string) {
  const navigate = useNavigate();
  const todayAction = useContext(ShellToday);
  const { canWrite, limit, readOnly } = useDriveUploads();
  const activePillar = createPillarForPath(path);
  const availabilityByPillar = useCreateRegistry((s) => s.availabilityByPillar);
  const queuePendingCreate = useCreateRegistry((s) => s.queuePendingCreate);

  const availability = useMemo<Partial<Record<CreateActionId, CreateActionAvailability>>>(() => {
    const pillarOverrides = mergeCreateAvailability(availabilityByPillar);
    const driveUploadUnavailable = readOnly || !canWrite || !limit;
    const driveWriteUnavailable = readOnly || !canWrite;
    return {
      'drive.upload': { disabled: driveUploadUnavailable },
      'drive.uploadFolder': { disabled: driveUploadUnavailable },
      'drive.newFolder': { disabled: driveWriteUnavailable },
      'notes.newNote': { disabled: driveWriteUnavailable },
      'notes.newFolder': { disabled: driveWriteUnavailable },
      'notes.fromTemplate': { hidden: true, disabled: driveWriteUnavailable },
      ...pillarOverrides,
    };
  }, [availabilityByPillar, canWrite, limit, readOnly]);

  const triggerAction = useCallback((action: CreateActionDefinition, seed?: CreateActionSeed) => {
    const state = availability[action.id];
    if (state?.disabled || state?.hidden) return;
    const trimmedTitle = seed?.title?.trim();
    const trimmedDescription = seed?.description?.trim();
    const normalizedSeed: CreateActionSeed | undefined =
      trimmedTitle || trimmedDescription
        ? {
            ...(trimmedTitle ? { title: trimmedTitle } : {}),
            ...(trimmedDescription ? { description: trimmedDescription } : {}),
          }
        : undefined;
    if (runRegisteredCreateHandler(action.id, normalizedSeed)) return;
    if (action.id === 'mail.compose') {
      if (activePillar !== 'mail') void navigate({ to: '/mail' });
      void openCompose(normalizedSeed ? { subject: normalizedSeed.title } : undefined);
      return;
    }
    if (action.id === 'mail.meetingInvite') {
      if (activePillar !== 'mail') void navigate({ to: '/mail' });
      void openCompose({
        ...(normalizedSeed?.title ? { subject: normalizedSeed.title } : {}),
        startWithInvite: true,
      });
      return;
    }
    if (action.id === 'notes.today') {
      todayAction?.open();
      return;
    }
    if (action.id === 'tasks.newTask') {
      requestWorkbenchQuickAdd(normalizedSeed);
      return;
    }
    queuePendingCreate(action.id, normalizedSeed);
    void navigate({ to: action.path });
  }, [activePillar, availability, navigate, queuePendingCreate, todayAction]);

  return { activePillar, availability, triggerAction };
}
