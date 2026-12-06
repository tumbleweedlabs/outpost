import type { LucideIcon } from 'lucide-react';
import type { HighlightedText } from '../components/ui/highlighted-text';
import { isCreateQuery, type CreateActionDefinition } from './create-actions';
import {
  parseQueryOperators,
  type OperatorSuggestion,
  type ParsedOperator,
} from './search-operators';

export type SearchPillar = 'mail' | 'calendar' | 'contacts' | 'tasks' | 'drive' | 'notes';

export const SEARCH_PILLARS: readonly SearchPillar[] = ['mail', 'calendar', 'contacts', 'tasks', 'drive', 'notes'];

export const SEARCH_PILLAR_LABELS: Record<SearchPillar, string> = {
  mail: 'Email',
  calendar: 'Calendar',
  contacts: 'Contacts',
  tasks: 'Tasks',
  drive: 'Drive',
  notes: 'Notes',
};

export interface SearchEntry {
  id: string;
  label: string;
  kind: 'command' | 'navigation' | 'result' | 'recent' | 'see-all' | 'operator' | 'create';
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
  /** Inline operator autocomplete payload when `kind === 'operator'`. */
  operatorSuggestion?: OperatorSuggestion;
  /** Universal Create action payload when `kind === 'create'`. */
  createAction?: CreateActionDefinition;
  /** True when the entry is currently unavailable (e.g. read-only storage). */
  disabled?: boolean;
  /** True when this hit matched an exact `T-` ref (or bare number in Tasks scope) and should pin to the very top. */
  pinned?: boolean;
  run: () => void;
}

export interface SearchGroup {
  id: string;
  title: string;
  pillar?: SearchPillar;
  entries: SearchEntry[];
}

export type SearchScopeSource = 'typed' | 'manual' | 'auto';

export interface ParsedSearchQuery {
  term: string;
  commandsOnly: boolean;
  createMode: boolean;
  typedPillar: SearchPillar | undefined;
  autoScope: SearchPillar | undefined;
  effectiveScope: SearchPillar | undefined;
  scopeSource: SearchScopeSource | undefined;
  allowedPillars: SearchPillar[] | undefined;
  operators: ParsedOperator[];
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
  if (path === '/tasks' || path.startsWith('/tasks/')) return 'tasks';
  return undefined;
}

export function parseSearchQuery(
  raw: string,
  searchablePillars: readonly SearchPillar[],
  scope?: SearchPillar,
): ParsedSearchQuery {
  const term = raw.trimStart();
  const commandsOnly = term.startsWith('>');
  if (commandsOnly) {
    return {
      term,
      commandsOnly: true,
      createMode: false,
      typedPillar: undefined,
      autoScope: undefined,
      effectiveScope: undefined,
      scopeSource: undefined,
      allowedPillars: undefined,
      operators: [],
      q: term.slice(1).trim(),
    };
  }
  if (isCreateQuery(term)) {
    return {
      term,
      commandsOnly: false,
      createMode: true,
      typedPillar: undefined,
      autoScope: undefined,
      effectiveScope: undefined,
      scopeSource: undefined,
      allowedPillars: undefined,
      operators: [],
      q: term.slice(7).trim(),
    };
  }
  const candidate = term.match(/^(mail|drive|notes|contacts|calendar|tasks):/i)?.[1]?.toLowerCase();
  const typedPillar = candidate && isSearchPillar(candidate) && searchablePillars.includes(candidate)
    ? candidate
    : undefined;
  const q = term.slice(typedPillar ? typedPillar.length + 1 : 0).trim();
  const { operators, allowedPillars, autoScope } = parseQueryOperators(q, searchablePillars);
  const effectiveScope = typedPillar ?? scope ?? autoScope;
  const scopeSource: SearchScopeSource | undefined = typedPillar
    ? 'typed'
    : scope
      ? 'manual'
      : autoScope
        ? 'auto'
        : undefined;
  return {
    term,
    commandsOnly: false,
    createMode: false,
    typedPillar,
    autoScope,
    effectiveScope,
    scopeSource,
    allowedPillars: effectiveScope ? [effectiveScope] : allowedPillars,
    operators,
    q,
  };
}

/**
 * True when `pillar` should be queried for `parsed` in the Unified Search
 * dropdown. Respects explicit scope chips, typed pillar prefixes, operator
 * auto-scoping, and shared-operator Pillar narrowing (e.g. `in:trash` queries
 * Mail and Drive only, skipping Notes, Calendar, and Contacts).
 */
export function shouldQueryPillar(
  parsed: ParsedSearchQuery,
  pillar: SearchPillar,
  searchablePillars: readonly SearchPillar[],
): boolean {
  if (parsed.commandsOnly || parsed.createMode || parsed.q === '' || !searchablePillars.includes(pillar)) return false;
  if (parsed.effectiveScope) return parsed.effectiveScope === pillar;
  if (parsed.allowedPillars) return parsed.allowedPillars.includes(pillar);
  return true;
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

/**
 * Returns the Pillar whose explicit "See all in [Pillar]" row should be
 * promoted to the default Enter option (index 0) for the current query.
 */
export function resolveSeeAllPillar(
  parsed: ParsedSearchQuery,
  activePillar: SearchPillar | undefined,
  searchablePillars: readonly SearchPillar[],
): SearchPillar | undefined {
  if (parsed.commandsOnly || parsed.createMode || parsed.q === '') return undefined;
  const candidate = parsed.effectiveScope ?? activePillar;
  if (!candidate || !searchablePillars.includes(candidate)) return undefined;
  if (parsed.allowedPillars && !parsed.allowedPillars.includes(candidate)) return undefined;
  return candidate;
}
