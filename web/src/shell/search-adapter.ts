/*
 * Uniform Pillar search adapter seam and focus-first-result callback registry.
 *
 * Each of the five Pillars (Email, Drive, Notes, Calendar, Contacts) implements
 * `PillarSearchAdapter` once, owning:
 * - Single-source URL search validation (reused directly by TanStack Router)
 * - Active-search detection & header input query extraction
 * - Navigation descriptor building for opening full results or clearing search
 * - Dropdown search execution, hit mapping, deduplication, and error formatting
 * - Optional focus-first-result registration (replacing direct DOM queries)
 */
import type { SearchEntry, SearchPillar } from './search-entries';

export interface SearchCapabilities {
  features: {
    mail?: boolean;
    drive?: boolean;
    calendar?: boolean;
    contacts?: boolean;
  };
}

export type SearchRoutePath =
  | '/mail'
  | '/drive'
  | '/notes'
  | '/notes/$noteId'
  | '/calendar'
  | '/contacts'
  | '/tasks'
  | '/tasks/$taskRef';

export interface SearchNavigationDescriptor<TSearch extends object = Record<string, unknown>> {
  to: SearchRoutePath;
  params?: Record<string, string>;
  search?: TSearch | ((previous: Record<string, unknown>) => TSearch);
  replace?: boolean;
  resetScroll?: boolean;
}

export interface PillarSearchNavigationContext {
  rawQuery: string;
  samePillar: boolean;
  replace: boolean;
  currentSearch: Record<string, unknown>;
  routeParams?: { noteId?: string };
}

export interface PillarSearchNavigationPlan<TSearch extends object = Record<string, unknown>> {
  navigation: SearchNavigationDescriptor<TSearch>;
  /** Text displayed in the Workspace Header input after navigating. */
  inputValue: string;
  /** URL-extracted query string expected back from the router (for loop-breaking). */
  expectedUrlQuery: string;
  /** Whether the phone search overlay stays open after navigating. */
  keepPhoneOpen: boolean;
}

export interface PillarClearNavigationContext {
  currentSearch: Record<string, unknown>;
  routeParams?: { noteId?: string };
}

export interface PillarSearchRequestParams {
  query: string;
  limit: number;
  timezone: string;
  /** True when the search is explicitly or automatically scoped to this Pillar. */
  scoped?: boolean;
}

export interface PillarSupplementalQuery<TData = unknown> {
  queryKey: readonly unknown[];
  queryFn: (signal: AbortSignal) => Promise<TData>;
  retry?: boolean | ((failureCount: number, error: unknown) => boolean);
  refetchInterval?: (error: unknown) => number | false;
}

export interface PillarHitMapContext<
  TSearchParams extends object = Record<string, unknown>,
  TSupplemental = unknown,
  TExternal = unknown,
> {
  query: string;
  limit: number;
  excludedIds?: ReadonlySet<string>;
  supplemental?: TSupplemental;
  externalState?: TExternal;
  calendarTimezone?: string;
  browserTimezone: string;
  navigate: (descriptor: SearchNavigationDescriptor<TSearchParams | Record<string, never>>) => void;
}

export interface PillarSearchAdapter<
  THit = unknown,
  TSearchParams extends object = Record<string, unknown>,
  TSupplemental = unknown,
  TExternal = unknown,
> {
  readonly pillar: SearchPillar;
  readonly label: string;
  /** When false, dropdown omits "See all in <Pillar>" because this Pillar opens hits directly from the header dropdown. */
  readonly supportsFullResults?: boolean;
  isEnabled: (capabilities: SearchCapabilities | undefined) => boolean;
  /** Single-source URL search validator shared with TanStack Router. */
  validateSearch: (search: Record<string, unknown>) => TSearchParams;
  /** Reads the active search input text from the Pillar's URL search params. */
  extractQuery: (searchParams: Record<string, unknown>) => string;
  /** True when the Pillar is currently showing full search results (including filter-only searches). */
  isResultsOpen: (searchParams: Record<string, unknown>) => boolean;
  /** Builds the router navigation and expected input/URL state for opening or refining full results. */
  buildResultsNavigation: (
    context: PillarSearchNavigationContext,
  ) => PillarSearchNavigationPlan<TSearchParams>;
  /** Builds the router navigation for clearing the Pillar's active search. */
  buildClearNavigation: (
    context: PillarClearNavigationContext,
  ) => SearchNavigationDescriptor<TSearchParams>;
  /** Runs the dropdown preview search request for this Pillar. */
  search: (
    params: PillarSearchRequestParams,
    signal: AbortSignal,
  ) => Promise<{ items?: THit[] | null }>;
  /** Optional query limit override (e.g. Drive requests extra hits when deduplicating against Notes). */
  queryLimit?: (baseLimit: number, queriedPillars: readonly SearchPillar[]) => number;
  /** Optional retry interval when a query fails transiently (e.g. Drive/Notes indexing). */
  refetchInterval?: (error: unknown) => number | false;
  /** Formats a Pillar search error for the dropdown status line. */
  formatError: (error: unknown) => string;
  /** Extracts a stable ID from a hit when another Pillar deduplicates against this Pillar. */
  getHitId?: (hit: THit) => string;
  /** Pillars whose returned hit IDs are excluded when mapping this Pillar's hits. */
  dedupeWithPillars?: readonly SearchPillar[];
  /** Pillars whose pending state is coordinated with this Pillar so hits appear together without flashing duplicates. */
  coordinatePendingWith?: readonly SearchPillar[];
  /** Optional supplemental query (e.g. Note folders for Drive markdown hit routing). */
  supplementalQuery?: (context: {
    userID: string;
    hits: readonly THit[];
  }) => PillarSupplementalQuery<TSupplemental> | null;
  /** Optional external store subscription for client-side hit filtering (e.g. Contacts held deletes). */
  subscribe?: (listener: () => void) => () => void;
  /** Optional snapshot reader paired with `subscribe`. */
  getExternalState?: () => TExternal;
  /** Maps raw Pillar search hits into dropdown `SearchEntry` items. */
  mapHits: (
    hits: readonly THit[],
    context: PillarHitMapContext<TSearchParams, TSupplemental, TExternal>,
  ) => SearchEntry[];
  /** True when raw/mapped hits warrant showing a trailing "See all in [Pillar]" entry. */
  hasMatchesForSeeAll?: (rawHits: readonly THit[], entries: readonly SearchEntry[]) => boolean;
  /** Moves keyboard focus from the Workspace Header search input to the first active result in this Pillar. */
  focusFirstResult?: () => boolean;
}

// Type-erased adapter contract for generic registries and loops over all five Pillars.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyPillarSearchAdapter = PillarSearchAdapter<any, any, any, any>;

export type FocusFirstResultHandler = () => boolean;

const focusHandlers = new Map<SearchPillar, FocusFirstResultHandler[]>();

/**
 * Registers a Pillar's mounted search results surface as the ArrowDown focus
 * target from the Workspace Header search input. Uses a stack per Pillar so
 * unmounting a newer surface falls back to any still-mounted earlier one and
 * StrictMode double-mount cleanup only removes its own handler.
 */
export function registerSearchFocusFirstResult(
  pillar: SearchPillar,
  handler: FocusFirstResultHandler,
): () => void {
  const stack = focusHandlers.get(pillar) ?? [];
  stack.push(handler);
  focusHandlers.set(pillar, stack);
  return () => {
    const current = focusHandlers.get(pillar);
    if (!current) return;
    const index = current.lastIndexOf(handler);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) focusHandlers.delete(pillar);
  };
}

/** Invokes the most recently registered focus-first-result callback for `pillar`, if any. */
export function focusFirstSearchResult(pillar: SearchPillar): boolean {
  const stack = focusHandlers.get(pillar);
  return stack?.at(-1)?.() ?? false;
}
