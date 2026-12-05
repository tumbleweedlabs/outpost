import { calendarSearchAdapter } from '../calendar/search-adapter';
import { contactsSearchAdapter } from '../contacts/search-adapter';
import { driveSearchAdapter } from '../drive/search-adapter';
import { mailSearchAdapter } from '../mail/search-adapter';
import { notesSearchAdapter } from '../notes/search-adapter';
import type { AnyPillarSearchAdapter, SearchCapabilities } from './search-adapter';
import type { SearchPillar } from './search-entries';

/**
 * The five Pillar search adapters in Workspace Header scope-chip order
 * (matching Navigation Rail order: Email, Drive, Notes, Contacts, Calendar).
 */
export const pillarSearchAdapters: readonly AnyPillarSearchAdapter[] = [
  mailSearchAdapter,
  driveSearchAdapter,
  notesSearchAdapter,
  contactsSearchAdapter,
  calendarSearchAdapter,
];

/**
 * Default dropdown result group order (Notes above Drive when neither is the
 * active Pillar, preserving existing Unified Search visual ordering).
 */
export const pillarResultGroupOrder: readonly SearchPillar[] = [
  'mail',
  'notes',
  'drive',
  'contacts',
  'calendar',
];

export const pillarSearchAdaptersByPillar: Readonly<Record<SearchPillar, AnyPillarSearchAdapter>> = {
  mail: mailSearchAdapter,
  drive: driveSearchAdapter,
  notes: notesSearchAdapter,
  calendar: calendarSearchAdapter,
  contacts: contactsSearchAdapter,
};

export function getPillarSearchAdapter(pillar: SearchPillar): AnyPillarSearchAdapter {
  return pillarSearchAdaptersByPillar[pillar];
}

export function enabledSearchPillars(capabilities: SearchCapabilities | undefined): SearchPillar[] {
  return pillarSearchAdapters
    .filter((adapter) => adapter.isEnabled(capabilities))
    .map((adapter) => adapter.pillar);
}
