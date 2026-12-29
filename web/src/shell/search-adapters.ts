import { calendarSearchAdapter } from '../calendar/search-adapter';
import { contactsSearchAdapter } from '../contacts/search-adapter';
import { driveSearchAdapter } from '../drive/search-adapter';
import { mailSearchAdapter } from '../mail/search-adapter';
import { notesSearchAdapter } from '../notes/search-adapter';
import type { AnyPillarSearchAdapter, SearchCapabilities } from './search-adapter';
import type { SearchPillar } from './search-entries';
import { tasksSearchAdapter } from './tasks-search-adapter';

/**
 * The six Pillar search adapters in Workspace Header scope-chip order
 * (matching Navigation Rail order: Email, Calendar, Contacts, Tasks, Drive, Notes).
 */
export const pillarSearchAdapters: readonly AnyPillarSearchAdapter[] = [
  mailSearchAdapter,
  calendarSearchAdapter,
  contactsSearchAdapter,
  tasksSearchAdapter,
  driveSearchAdapter,
  notesSearchAdapter,
];

/**
 * Default dropdown result group order: Notes above Drive, and Tasks after the
 * other five Pillars unless Tasks is the active Pillar (or pinned by a T- ref).
 */
export const pillarResultGroupOrder: readonly SearchPillar[] = [
  'mail',
  'notes',
  'drive',
  'contacts',
  'calendar',
  'tasks',
];

export const pillarSearchAdaptersByPillar: Readonly<Record<SearchPillar, AnyPillarSearchAdapter>> =
  {
    mail: mailSearchAdapter,
    calendar: calendarSearchAdapter,
    contacts: contactsSearchAdapter,
    tasks: tasksSearchAdapter,
    drive: driveSearchAdapter,
    notes: notesSearchAdapter,
  };

export function getPillarSearchAdapter(pillar: SearchPillar): AnyPillarSearchAdapter {
  return pillarSearchAdaptersByPillar[pillar];
}

export function enabledSearchPillars(capabilities: SearchCapabilities | undefined): SearchPillar[] {
  return pillarSearchAdapters
    .filter((adapter) => adapter.isEnabled(capabilities))
    .map((adapter) => adapter.pillar);
}
