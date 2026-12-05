import type { LucideIcon } from 'lucide-react';
import type { HighlightedText } from '../drive/search';

export type SearchPillar = 'mail' | 'drive' | 'notes' | 'calendar' | 'contacts';

export const SEARCH_PILLARS: readonly SearchPillar[] = ['mail', 'drive', 'notes', 'calendar', 'contacts'];

export const SEARCH_PILLAR_LABELS: Record<SearchPillar, string> = {
  mail: 'Email',
  drive: 'Drive',
  notes: 'Notes',
  calendar: 'Calendar',
  contacts: 'Contacts',
};

export interface SearchEntry {
  id: string;
  label: string;
  kind: 'command' | 'navigation' | 'result' | 'recent';
  icon: LucideIcon;
  highlight?: HighlightedText;
  path?: string;
  snippet?: HighlightedText;
  /** Lowercased text matched besides the label, such as a setting's keywords. */
  keywords?: string;
  /** Shown only once the User types, as settings are. */
  searchOnly?: boolean;
  /** Pillar that owns this result or navigation target, when applicable. */
  pillar?: SearchPillar;
  /** Raw query string to restore when picking a recent search entry. */
  recentQuery?: string;
  /** Optional scope to restore when picking a recent search entry. */
  recentScope?: SearchPillar;
  run: () => void;
}

export interface SearchGroup {
  id: string;
  title: string;
  pillar?: SearchPillar;
  entries: SearchEntry[];
}

export interface ParsedSearchQuery {
  term: string;
  commandsOnly: boolean;
  typedPillar: SearchPillar | undefined;
  effectiveScope: SearchPillar | undefined;
  q: string;
}

export function isSearchPillar(value: unknown): value is SearchPillar {
  return typeof value === 'string' && (SEARCH_PILLARS as readonly string[]).includes(value);
}

export function activePillarForPath(path: string): SearchPillar | undefined {
  if (path === '/mail' || path.startsWith('/mail/')) return 'mail';
  if (path === '/drive' || path.startsWith('/drive/')) return 'drive';
  if (path === '/notes' || path.startsWith('/notes/')) return 'notes';
  if (path === '/calendar' || path.startsWith('/calendar/')) return 'calendar';
  if (path === '/contacts' || path.startsWith('/contacts/')) return 'contacts';
  return undefined;
}

export function parseSearchQuery(
  raw: string,
  searchablePillars: readonly SearchPillar[],
  scope?: SearchPillar,
): ParsedSearchQuery {
  const term = raw.trimStart();
  const commandsOnly = term.startsWith('>');
  const candidate = term.match(/^(mail|drive|notes|contacts|calendar):/i)?.[1]?.toLowerCase();
  const typedPillar = candidate && isSearchPillar(candidate) && searchablePillars.includes(candidate)
    ? candidate
    : undefined;
  const effectiveScope = commandsOnly ? undefined : (typedPillar ?? scope);
  const q = term.slice(commandsOnly ? 1 : typedPillar ? typedPillar.length + 1 : 0).trim();
  return { term, commandsOnly, typedPillar, effectiveScope, q };
}

export function orderPillarGroups<T extends { pillar: SearchPillar }>(
  groups: readonly T[],
  activePillar: SearchPillar | undefined,
): T[] {
  if (!activePillar) return [...groups];
  const active = groups.filter((group) => group.pillar === activePillar);
  const others = groups.filter((group) => group.pillar !== activePillar);
  return [...active, ...others];
}
