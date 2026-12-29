import { lazy, type ComponentType } from 'react';
import { ChunkLoadError, wrapChunkLoadError } from '../routing/chunk-reload';
import type { CoreAppId } from './app-activity-context';

function loadNamedExport<TModule extends Record<string, unknown>, TKey extends keyof TModule>(
  importer: () => Promise<TModule>,
  exportName: TKey,
): Promise<{ default: TModule[TKey] }> {
  return importer()
    .then((mod) => {
      if (!mod) {
        throw new ChunkLoadError('Reloading after stale chunk');
      }
      return { default: mod[exportName] };
    })
    .catch((error) => {
      throw wrapChunkLoadError(error);
    });
}

function lazyApp<
  TModule extends Record<string, unknown>,
  TKey extends keyof TModule,
  TComponent extends ComponentType<any> = TModule[TKey] extends ComponentType<any>
    ? TModule[TKey]
    : never,
>(importer: () => Promise<TModule>, exportName: TKey): TComponent {
  return lazy(
    () => loadNamedExport(importer, exportName) as Promise<{ default: TComponent }>,
  ) as unknown as TComponent;
}

const rawAppImporters = {
  mail: () => import('../mail/mail-page'),
  calendar: () => import('../calendar/agenda'),
  contacts: () => import('../contacts/contacts-page'),
  tasks: () => import('../tasks/tasks-page'),
  notes: () => import('../notes/notes-page'),
  drive: () => import('../drive/browser'),
} as const;

const loadedApps = new Set<CoreAppId>();

export function preloadAppChunk(app: CoreAppId): Promise<void> {
  if (loadedApps.has(app)) return Promise.resolve();
  return rawAppImporters[app]()
    .then(() => {
      loadedApps.add(app);
    })
    .catch(() => {
      // Background speculative preload must never crash or trigger a reload loop.
    });
}

export const LazyMailApp = lazyApp(rawAppImporters.mail, 'MailPage');
export const LazyCalendarApp = lazyApp(rawAppImporters.calendar, 'CalendarPage');
export const LazyContactsApp = lazyApp(rawAppImporters.contacts, 'ContactsPage');
export const LazyTasksApp = lazyApp(rawAppImporters.tasks, 'TasksPage');
export const LazyNotesApp = lazyApp(rawAppImporters.notes, 'NotesPage');
export const LazyDriveApp = lazyApp(rawAppImporters.drive, 'DriveBrowser');
