/*
 * Plain-TypeScript headless controller for Unified Workspace Header search.
 *
 * Owns combobox open/phone/input/scope/debounce state, synchronous Cmd/Ctrl+K
 * and `/` focus signaling, scope chip toggling/removal, inline operator
 * completion, live refinement, item-press keep-open transitions, two-step
 * Escape, and URL↔input loop-breaking.
 *
 * Base UI remains the sole owner of active highlight state; callers pass the
 * currently highlighted entry into `handleKeyDown` rather than mirroring it
 * here.
 */
import type { AnyPillarSearchAdapter, SearchNavigationDescriptor } from './search-adapter';
import {
  SEARCH_PILLAR_LABELS,
  parseSearchQuery,
  resolveSeeAllPillar,
  type ParsedSearchQuery,
  type SearchEntry,
  type SearchPillar,
} from './search-entries';
import {
  applyOperatorSuggestion,
  getOperatorSuggestions,
  matchLeadingAppScope,
  removeOperatorToken,
  stripPillarExclusiveOperators,
  toggleOperatorToken,
  type OperatorSuggestion,
  type ParsedOperator,
  type SearchMailAccount,
} from './search-operators';

export const SEARCH_DEBOUNCE_MS = 180;

export interface SearchControllerEnvironment {
  activePillar: SearchPillar | undefined;
  locationSearch: Record<string, unknown>;
  routeParams?: { noteId?: string };
  capabilitiesLoaded: boolean;
  searchablePillars: readonly SearchPillar[];
  mailAccounts?: readonly SearchMailAccount[];
  isPhoneViewport: () => boolean;
}

export interface SearchFocusInputOptions {
  /** Select existing text after focusing (used by Cmd/Ctrl+K and `/`). */
  select?: boolean;
  /** Place the caret at `cursorPos` (or end of input) after focusing. */
  cursorAtEnd?: boolean;
  cursorPos?: number;
  /** Defer focusing onto the next animation frame (e.g. after revealing phone overlay or applying an operator). */
  defer?: boolean;
}

export interface SearchControllerHost {
  navigate: (descriptor: SearchNavigationDescriptor) => void;
  recordRecent: (query: string, scope?: SearchPillar) => void;
  focusInput: (options?: SearchFocusInputOptions) => void;
  blurInput: () => void;
  focusFirstResult: (pillar: SearchPillar) => boolean;
  getAdapter: (pillar: SearchPillar) => AnyPillarSearchAdapter;
  scheduleDebounce?: (callback: () => void, delayMs: number) => () => void;
}

export interface SearchFocusRequest {
  scope: SearchPillar | null;
  open: boolean;
}

export interface SearchKeyDownInput {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  highlightedEntry: SearchEntry | null;
  operatorEntries: readonly SearchEntry[];
  visibleEntries: readonly SearchEntry[];
}

export interface SearchKeyDownOutcome {
  preventDefault: boolean;
  stopPropagation: boolean;
  preventBaseUIHandler: boolean;
}

export interface SearchOpenChangeOutcome {
  cancel: boolean;
}

export interface SearchControllerState {
  open: boolean;
  phoneOpen: boolean;
  search: string;
  scope: SearchPillar | undefined;
  settledQuery: string;
  pillarUrlQuery: string;
  pillarResultsOpen: boolean;
  parsed: ParsedSearchQuery;
  operatorSuggestions: { mode: 'none' | 'starter' | 'key' | 'value'; suggestions: OperatorSuggestion[] };
  bareOperatorOnly: boolean;
  incompleteValueOnly: boolean;
  seeAllPillar: SearchPillar | undefined;
  inLiveRefinement: boolean;
  searching: boolean;
  ready: boolean;
  placeholder: string;
}

const NOOP_KEY_OUTCOME: SearchKeyDownOutcome = {
  preventDefault: false,
  stopPropagation: false,
  preventBaseUIHandler: false,
};

function defaultScheduleDebounce(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

function computeOperatorSuggestions(
  search: string,
  parsed: ParsedSearchQuery,
  env: SearchControllerEnvironment,
): { mode: 'none' | 'starter' | 'key' | 'value'; suggestions: OperatorSuggestion[] } {
  const canSearch = env.searchablePillars.length > 0;
  if (parsed.commandsOnly || parsed.createMode || !canSearch) {
    return { mode: 'none', suggestions: [] };
  }
  const leadingSpaces = search.length - parsed.term.length;
  const prefixOffset = parsed.typedPillar ? leadingSpaces + parsed.typedPillar.length + 1 : 0;
  const slice = prefixOffset > 0 ? search.slice(prefixOffset) : search;
  const raw = getOperatorSuggestions(slice, {
    searchablePillars: env.searchablePillars,
    scope: parsed.effectiveScope,
    activePillar: env.activePillar,
    mailAccounts: env.mailAccounts,
  });
  if (prefixOffset === 0 || raw.suggestions.length === 0) return raw;
  return {
    mode: raw.mode,
    suggestions: raw.suggestions.map((item) => ({
      ...item,
      replaceStart: item.replaceStart + prefixOffset,
      replaceEnd: item.replaceEnd + prefixOffset,
    })),
  };
}

interface CoreState {
  open: boolean;
  phoneOpen: boolean;
  search: string;
  scope: SearchPillar | undefined;
  settledQuery: string;
}

export class SearchController {
  private env: SearchControllerEnvironment;
  private host: SearchControllerHost;
  private core: CoreState;
  private pillarUrlQuery: string;
  private pillarResultsOpen: boolean;
  private lastSynced: { pillar: SearchPillar | undefined; query: string };
  private selfDrivenUrl: string | null = null;
  private keepOpenOnItemPress = false;
  private liveAutocomplete = false;
  private cancelDebounce: (() => void) | null = null;
  private debounceKey: string | null = null;
  private snapshot: SearchControllerState;
  private listeners = new Set<() => void>();

  constructor(initialEnv: SearchControllerEnvironment, host: SearchControllerHost) {
    this.env = initialEnv;
    this.host = host;
    const { pillarUrlQuery, pillarResultsOpen } = this.readPillarUrl(initialEnv);
    this.pillarUrlQuery = pillarUrlQuery;
    this.pillarResultsOpen = pillarResultsOpen;
    this.lastSynced = { pillar: initialEnv.activePillar, query: pillarUrlQuery };
    this.core = {
      open: false,
      phoneOpen: Boolean(initialEnv.activePillar && pillarUrlQuery && initialEnv.isPhoneViewport()),
      search: pillarUrlQuery,
      scope: initialEnv.activePillar && pillarUrlQuery ? initialEnv.activePillar : undefined,
      settledQuery: '',
    };
    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SearchControllerState => this.snapshot;

  setHost(host: SearchControllerHost): void {
    this.host = host;
  }

  /**
   * Cancels any in-flight debounce timer. Safe to call on React StrictMode
   * cleanup because the controller remains usable if effects re-run.
   */
  dispose(): void {
    this.clearDebounce();
  }

  /**
   * Synchronizes route, URL search parameters, and capabilities into the
   * controller, applying URL↔input loop-breaking when the URL changes
   * externally (navigation, Back/Forward, reload, or in-Pillar filter chips).
   */
  syncEnvironment(nextEnv: SearchControllerEnvironment): void {
    const prevEnv = this.env;
    const { pillarUrlQuery, pillarResultsOpen } = this.readPillarUrl(nextEnv);
    const prev = this.lastSynced;

    this.env = nextEnv;
    this.pillarUrlQuery = pillarUrlQuery;
    this.pillarResultsOpen = pillarResultsOpen;

    let coreChanged = false;
    if (prev.pillar !== nextEnv.activePillar || prev.query !== pillarUrlQuery) {
      this.lastSynced = { pillar: nextEnv.activePillar, query: pillarUrlQuery };
      if (prev.pillar !== nextEnv.activePillar) {
        this.selfDrivenUrl = null;
        this.liveAutocomplete = false;
        if (nextEnv.activePillar && pillarUrlQuery !== '') {
          coreChanged = this.patchCore({
            search: pillarUrlQuery,
            scope: nextEnv.activePillar,
            open: false,
            phoneOpen: nextEnv.isPhoneViewport() ? true : this.core.phoneOpen,
          });
        } else {
          coreChanged = this.patchCore({
            search: '',
            scope: undefined,
            open: false,
            phoneOpen: false,
          });
        }
      } else if (this.selfDrivenUrl !== null && this.selfDrivenUrl === pillarUrlQuery) {
        this.selfDrivenUrl = null;
      } else {
        this.selfDrivenUrl = null;
        if (pillarUrlQuery !== '') {
          coreChanged = this.patchCore({
            search: pillarUrlQuery,
            scope: nextEnv.activePillar,
            open: false,
            phoneOpen: nextEnv.isPhoneViewport() ? true : this.core.phoneOpen,
          });
        } else if (!this.core.open && !pillarResultsOpen) {
          coreChanged = this.patchCore({
            search: '',
            scope: undefined,
            phoneOpen: false,
          });
        }
      }
    }

    const envChanged =
      prevEnv.activePillar !== nextEnv.activePillar
      || prevEnv.capabilitiesLoaded !== nextEnv.capabilitiesLoaded
      || !sameStringList(prevEnv.searchablePillars, nextEnv.searchablePillars)
      || !sameMailAccounts(prevEnv.mailAccounts, nextEnv.mailAccounts)
      || prevEnv.routeParams?.noteId !== nextEnv.routeParams?.noteId
      || this.snapshot.pillarUrlQuery !== pillarUrlQuery
      || this.snapshot.pillarResultsOpen !== pillarResultsOpen;

    if (coreChanged || envChanged) {
      this.commit();
    }
  }

  /**
   * Synchronous handler for `Cmd/Ctrl+K`, `/`, and Pillar focus-return
   * signals so an immediate keystroke sees the updated scope and open state
   * before React completes a render cycle.
   */
  handleFocusRequest(request: SearchFocusRequest): void {
    const requested = request.scope
      && (!this.env.capabilitiesLoaded || this.env.searchablePillars.includes(request.scope))
      ? request.scope
      : undefined;
    const isPhone = this.env.isPhoneViewport();
    const alreadyRefiningSamePillar = Boolean(
      requested && requested === this.env.activePillar && this.pillarResultsOpen,
    );
    const nextOpen = request.open && !alreadyRefiningSamePillar;
    this.liveAutocomplete = false;
    this.patchCore({
      scope: requested,
      open: nextOpen,
      phoneOpen: isPhone ? true : this.core.phoneOpen,
    });
    this.commit();
    this.host.focusInput({ select: true, defer: isPhone });
  }

  handleInputValueChange(next: string, reason: string): void {
    if (reason !== 'input-change') return;
    if (!this.core.scope) {
      const appScope = matchLeadingAppScope(next, this.env.searchablePillars, true);
      if (appScope) {
        this.liveAutocomplete = false;
        this.patchCore({
          scope: appScope.pillar,
          search: appScope.rest,
          open: true,
        });
        this.commit();
        this.host.focusInput({ cursorAtEnd: true, cursorPos: appScope.rest.length });
        return;
      }
    }
    const nextParsed = parseSearchQuery(next, this.env.searchablePillars, this.core.scope, this.env.mailAccounts);
    const canSearch = this.env.searchablePillars.length > 0;
    const nextSuggestions = nextParsed.commandsOnly || nextParsed.createMode || !canSearch
      ? { mode: 'none' as const, suggestions: [] as OperatorSuggestion[] }
      : getOperatorSuggestions(nextParsed.q, {
        searchablePillars: this.env.searchablePillars,
        scope: nextParsed.effectiveScope,
        activePillar: this.env.activePillar,
        mailAccounts: this.env.mailAccounts,
      });
    const canLiveRefine = Boolean(
      this.env.activePillar
      && this.pillarResultsOpen
      && !nextParsed.commandsOnly
      && !nextParsed.createMode
      && nextParsed.effectiveScope === this.env.activePillar,
    );
    if (canLiveRefine && (!this.core.open || this.liveAutocomplete) && this.env.activePillar) {
      if (nextSuggestions.mode === 'value') {
        this.liveAutocomplete = true;
        this.patchCore({ search: next, open: true });
        this.commit();
        return;
      }
      this.liveAutocomplete = false;
      this.navigateToPillarResults(this.env.activePillar, nextParsed.q, { replace: true });
      return;
    }
    this.liveAutocomplete = false;
    this.patchCore({ search: next, open: true });
    this.commit();
  }

  handleOpenChange(nextOpen: boolean, reason: string): SearchOpenChangeOutcome {
    if (!nextOpen && reason === 'item-press' && this.keepOpenOnItemPress) {
      this.keepOpenOnItemPress = false;
      return { cancel: true };
    }
    if (nextOpen && this.snapshot.inLiveRefinement && (reason === 'input-press' || reason === 'input-change')) {
      return { cancel: true };
    }
    if (!nextOpen && reason === 'escape-key') {
      if (this.liveAutocomplete) {
        this.liveAutocomplete = false;
        this.patchCore({ open: false });
        this.commit();
        return { cancel: false };
      }
      if (this.core.search !== '' || (this.env.activePillar && this.pillarResultsOpen)) {
        this.patchCore({ search: '' });
        this.commit();
        if (this.env.activePillar && this.pillarResultsOpen) {
          this.clearActivePillarSearch();
        }
        return { cancel: true };
      }
      this.closeAndBlur();
      return { cancel: false };
    }
    if (!nextOpen) this.liveAutocomplete = false;
    this.patchCore({
      open: nextOpen,
      phoneOpen: !nextOpen && reason !== 'item-press' && !this.pillarResultsOpen
        ? false
        : this.core.phoneOpen,
    });
    this.commit();
    return { cancel: false };
  }

  handleSelect(entry: SearchEntry | null): void {
    if (!entry || entry.disabled) return;
    if (entry.kind === 'operator' && entry.operatorSuggestion) {
      if (entry.operatorSuggestion.scopePillar) {
        const nextText = removeOperatorToken(this.core.search, {
          start: entry.operatorSuggestion.replaceStart,
          end: entry.operatorSuggestion.replaceEnd,
        });
        this.liveAutocomplete = false;
        this.keepOpenOnItemPress = true;
        this.patchCore({
          scope: entry.operatorSuggestion.scopePillar,
          search: nextText,
          settledQuery: nextText ? nextText : '',
          open: true,
        });
        this.commit();
        this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length, defer: true });
        return;
      }
      const nextText = applyOperatorSuggestion(this.core.search, entry.operatorSuggestion);
      const nextParsed = parseSearchQuery(nextText, this.env.searchablePillars, this.core.scope, this.env.mailAccounts);
      if (
        this.liveAutocomplete
        && entry.operatorSuggestion.complete
        && this.env.activePillar
        && this.pillarResultsOpen
        && nextParsed.effectiveScope === this.env.activePillar
      ) {
        this.liveAutocomplete = false;
        this.navigateToPillarResults(this.env.activePillar, nextParsed.q, { replace: true });
        this.host.focusInput({ cursorAtEnd: true, defer: true });
        return;
      }
      this.keepOpenOnItemPress = true;
      this.patchCore({
        search: nextText,
        settledQuery: entry.operatorSuggestion.complete && nextParsed.q
          ? nextParsed.q
          : this.core.settledQuery,
        open: true,
      });
      this.commit();
      this.host.focusInput({ cursorAtEnd: true, cursorPos: nextText.length, defer: true });
      return;
    }

    this.liveAutocomplete = false;
    if (entry.kind === 'recent' && entry.recentQuery) {
      this.keepOpenOnItemPress = true;
      this.patchCore({
        scope: entry.recentScope,
        search: entry.recentQuery,
        settledQuery: entry.recentQuery,
        open: true,
      });
      this.commit();
      this.host.focusInput();
      return;
    }
    if (entry.kind === 'see-all') {
      entry.run();
      this.host.focusInput();
      return;
    }
    if (entry.kind === 'result' && this.snapshot.parsed.q) {
      this.host.recordRecent(this.snapshot.parsed.term.trim(), this.core.scope);
    }
    this.patchCore({
      search: '',
      scope: undefined,
      open: false,
      phoneOpen: false,
    });
    this.commit();
    this.host.blurInput();
    entry.run();
  }

  handleKeyDown(input: SearchKeyDownInput): SearchKeyDownOutcome {
    const { key, shiftKey, isComposing, selectionStart, selectionEnd, highlightedEntry, operatorEntries, visibleEntries } = input;
    if (isComposing) {
      if (key === 'Enter' || key === 'Escape') {
        return { preventDefault: false, stopPropagation: false, preventBaseUIHandler: true };
      }
      return NOOP_KEY_OUTCOME;
    }

    const caretAtEnd = (selectionStart === undefined || selectionStart === null)
      || (selectionStart === selectionEnd && selectionEnd === this.core.search.length);
    if (key === ' ' && !this.core.scope && caretAtEnd) {
      const appScope = matchLeadingAppScope(this.core.search, this.env.searchablePillars, false);
      if (appScope) {
        this.liveAutocomplete = false;
        this.patchCore({
          scope: appScope.pillar,
          search: '',
          open: true,
        });
        this.commit();
        this.host.focusInput({ cursorAtEnd: true, cursorPos: 0 });
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    if (key === 'Tab' && !shiftKey && this.core.open && operatorEntries.length > 0) {
      const candidate = highlightedEntry?.kind === 'operator'
        ? highlightedEntry
        : (this.snapshot.operatorSuggestions.mode !== 'starter' ? operatorEntries[0] : undefined);
      if (candidate) {
        this.handleSelect(candidate);
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    if (key === 'Enter' && this.core.open && !highlightedEntry && this.core.search.trim() !== '' && visibleEntries.length > 0) {
      const firstEnabled = visibleEntries.find((item) => !item.disabled);
      if (firstEnabled) {
        this.handleSelect(firstEnabled);
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    if (key === 'Escape') {
      if (this.liveAutocomplete) {
        this.liveAutocomplete = false;
        this.patchCore({ open: false });
        this.commit();
      } else if (this.core.search !== '') {
        if (this.env.activePillar && this.pillarResultsOpen) {
          this.patchCore({ search: '' });
          this.commit();
          this.clearActivePillarSearch();
        } else {
          this.patchCore({ search: '', open: true });
          this.commit();
        }
      } else {
        this.closeAndBlur();
      }
      return { preventDefault: true, stopPropagation: true, preventBaseUIHandler: true };
    }

    if (key === 'Backspace' && this.core.scope && this.core.search === '') {
      this.patchCore({ scope: undefined });
      this.commit();
      return NOOP_KEY_OUTCOME;
    }

    if (key === 'ArrowDown' && !this.core.open && this.env.activePillar && this.pillarResultsOpen) {
      if (this.host.focusFirstResult(this.env.activePillar)) {
        return { preventDefault: true, stopPropagation: false, preventBaseUIHandler: true };
      }
    }

    return NOOP_KEY_OUTCOME;
  }

  openPhoneSearch(): void {
    this.patchCore({
      phoneOpen: true,
      open: !this.snapshot.inLiveRefinement ? true : this.core.open,
    });
    this.commit();
    this.host.focusInput({ defer: true });
  }

  closePhoneSearch(): void {
    this.patchCore({ search: '' });
    if (this.env.activePillar && this.pillarResultsOpen) {
      this.clearActivePillarSearch();
    }
    this.closeAndBlur();
  }

  handleDesktopViewport(): void {
    if (!this.core.phoneOpen) return;
    this.patchCore({ phoneOpen: false });
    this.commit();
  }

  clearInput(): void {
    if (this.env.activePillar && this.pillarResultsOpen) {
      this.patchCore({ search: '' });
      this.commit();
      this.clearActivePillarSearch();
    } else {
      this.patchCore({ search: '', open: true });
      this.commit();
    }
    this.host.focusInput();
  }

  removeScopeChip(): void {
    const { effectiveScope, scopeSource } = this.snapshot.parsed;
    const nextSearch = scopeSource === 'auto' && effectiveScope
      ? stripPillarExclusiveOperators(this.core.search, effectiveScope, { mailAccounts: this.env.mailAccounts })
      : this.core.search;
    this.patchCore({ search: nextSearch, scope: undefined, open: true });
    this.commit();
    this.host.focusInput();
  }

  toggleScopeChip(pillar: SearchPillar): void {
    const { effectiveScope, scopeSource, typedPillar, q } = this.snapshot.parsed;
    const active = effectiveScope === pillar;
    if (active && scopeSource === 'auto') {
      this.patchCore({
        search: stripPillarExclusiveOperators(this.core.search, pillar, { mailAccounts: this.env.mailAccounts }),
        scope: undefined,
        open: true,
      });
    } else {
      this.patchCore({
        search: typedPillar ? q : this.core.search,
        scope: active ? undefined : pillar,
        open: true,
      });
    }
    this.commit();
    this.host.focusInput();
  }

  toggleOperatorChip(canonicalToken: string, pillar: SearchPillar): void {
    const nextQ = toggleOperatorToken(this.snapshot.parsed.q, canonicalToken, pillar);
    this.applyQueryUpdate(nextQ);
  }

  removeOperatorChip(target: Pick<ParsedOperator, 'start' | 'end'>): void {
    const nextQ = removeOperatorToken(this.snapshot.parsed.q, target);
    this.applyQueryUpdate(nextQ);
  }

  private applyQueryUpdate(nextQ: string): void {
    const { typedPillar, term } = this.snapshot.parsed;
    const leadingSpaces = this.core.search.length - term.length;
    const prefix = typedPillar ? this.core.search.slice(0, leadingSpaces + typedPillar.length + 1) : '';
    const nextSearch = prefix ? (nextQ ? `${prefix} ${nextQ}` : prefix) : nextQ;
    this.patchCore({
      search: nextSearch,
      settledQuery: nextQ,
      open: true,
    });
    this.commit();
    this.host.focusInput({ cursorAtEnd: true, cursorPos: nextSearch.length });
  }

  navigateToPillarResults(
    targetPillar: SearchPillar,
    rawQuery: string,
    { replace = false, recordRecent = false }: { replace?: boolean; recordRecent?: boolean } = {},
  ): void {
    const trimmed = rawQuery.trim();
    if (recordRecent && trimmed) {
      this.host.recordRecent(trimmed, targetPillar);
    }
    const adapter = this.host.getAdapter(targetPillar);
    const plan = adapter.buildResultsNavigation({
      rawQuery,
      samePillar: this.env.activePillar === targetPillar,
      replace,
      currentSearch: this.env.locationSearch,
      routeParams: this.env.routeParams,
    });
    this.selfDrivenUrl = plan.expectedUrlQuery;
    this.patchCore({
      search: plan.inputValue,
      scope: targetPillar,
      open: false,
      phoneOpen: this.env.isPhoneViewport() && plan.keepPhoneOpen ? true : this.core.phoneOpen,
    });
    this.commit();
    this.host.navigate(plan.navigation);
  }

  clearActivePillarSearch(): void {
    if (!this.env.activePillar) return;
    const adapter = this.host.getAdapter(this.env.activePillar);
    this.selfDrivenUrl = '';
    this.host.navigate(adapter.buildClearNavigation({
      currentSearch: this.env.locationSearch,
      routeParams: this.env.routeParams,
    }));
  }

  closeAndBlur(): void {
    this.liveAutocomplete = false;
    this.patchCore({
      open: false,
      phoneOpen: false,
      scope: undefined,
    });
    this.commit();
    this.host.blurInput();
  }

  private readPillarUrl(env: SearchControllerEnvironment): { pillarUrlQuery: string; pillarResultsOpen: boolean } {
    if (!env.activePillar) {
      return { pillarUrlQuery: '', pillarResultsOpen: false };
    }
    const adapter = this.host.getAdapter(env.activePillar);
    return {
      pillarUrlQuery: adapter.extractQuery(env.locationSearch),
      pillarResultsOpen: adapter.isResultsOpen(env.locationSearch),
    };
  }

  private patchCore(patch: Partial<CoreState>): boolean {
    let changed = false;
    if (patch.open !== undefined && patch.open !== this.core.open) {
      this.core.open = patch.open;
      changed = true;
    }
    if (patch.phoneOpen !== undefined && patch.phoneOpen !== this.core.phoneOpen) {
      this.core.phoneOpen = patch.phoneOpen;
      changed = true;
    }
    if (patch.search !== undefined && patch.search !== this.core.search) {
      this.core.search = patch.search;
      changed = true;
    }
    if ('scope' in patch && patch.scope !== this.core.scope) {
      this.core.scope = patch.scope;
      changed = true;
    }
    if (patch.settledQuery !== undefined && patch.settledQuery !== this.core.settledQuery) {
      this.core.settledQuery = patch.settledQuery;
      changed = true;
    }
    return changed;
  }

  private buildSnapshot(): SearchControllerState {
    const parsed = parseSearchQuery(this.core.search, this.env.searchablePillars, this.core.scope, this.env.mailAccounts);
    const operatorSuggestions = computeOperatorSuggestions(this.core.search, parsed, this.env);
    const bareOperatorOnly = !parsed.createMode && parsed.q !== '' && /^-?[a-z]+:$/i.test(parsed.q);
    const incompleteValueOnly = !parsed.createMode
      && parsed.q !== ''
      && operatorSuggestions.mode === 'value'
      && parsed.operators.length === 0
      && !parsed.q.includes(' ');
    const candidateSeeAll = bareOperatorOnly || incompleteValueOnly
      ? undefined
      : resolveSeeAllPillar(
        parsed,
        this.env.activePillar,
        !this.env.capabilitiesLoaded && this.env.activePillar
          ? [this.env.activePillar]
          : this.env.searchablePillars,
      );
    const seeAllPillar = candidateSeeAll && this.host.getAdapter(candidateSeeAll).supportsFullResults !== false
      ? candidateSeeAll
      : undefined;
    const inLiveRefinement = Boolean(
      this.env.activePillar
      && this.pillarResultsOpen
      && !this.core.open
      && !parsed.commandsOnly
      && !parsed.createMode
      && parsed.effectiveScope === this.env.activePillar,
    );
    const canSearch = this.env.searchablePillars.length > 0;
    const searching = this.core.open
      && canSearch
      && !parsed.commandsOnly
      && !parsed.createMode
      && parsed.q !== ''
      && !bareOperatorOnly
      && !incompleteValueOnly;
    const ready = searching && parsed.q === this.core.settledQuery;
    const placeholder = parsed.effectiveScope
      ? `Search ${SEARCH_PILLAR_LABELS[parsed.effectiveScope]}…`
      : 'Search or type > for commands';

    return {
      open: this.core.open,
      phoneOpen: this.core.phoneOpen,
      search: this.core.search,
      scope: this.core.scope,
      settledQuery: this.core.settledQuery,
      pillarUrlQuery: this.pillarUrlQuery,
      pillarResultsOpen: this.pillarResultsOpen,
      parsed,
      operatorSuggestions,
      bareOperatorOnly,
      incompleteValueOnly,
      seeAllPillar,
      inLiveRefinement,
      searching,
      ready,
      placeholder,
    };
  }

  private syncDebounce(): void {
    const { searching, parsed } = this.snapshot;
    if (!searching) {
      this.clearDebounce();
      return;
    }
    const targetQ = parsed.q;
    if (this.core.settledQuery === targetQ) {
      this.clearDebounce();
      return;
    }
    if (this.debounceKey === targetQ && this.cancelDebounce !== null) {
      return;
    }
    this.clearDebounce();
    this.debounceKey = targetQ;
    const schedule = this.host.scheduleDebounce ?? defaultScheduleDebounce;
    this.cancelDebounce = schedule(() => {
      this.cancelDebounce = null;
      this.debounceKey = null;
      if (this.core.settledQuery === targetQ) return;
      this.core.settledQuery = targetQ;
      this.commit();
    }, SEARCH_DEBOUNCE_MS);
  }

  private clearDebounce(): void {
    if (this.cancelDebounce) {
      this.cancelDebounce();
      this.cancelDebounce = null;
    }
    this.debounceKey = null;
  }

  private commit(): void {
    this.snapshot = this.buildSnapshot();
    this.syncDebounce();
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export function createSearchController(
  initialEnv: SearchControllerEnvironment,
  host: SearchControllerHost,
): SearchController {
  return new SearchController(initialEnv, host);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameMailAccounts(
  a: readonly SearchMailAccount[] | undefined,
  b: readonly SearchMailAccount[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.id !== b[i]!.id || a[i]!.name !== b[i]!.name || a[i]!.email !== b[i]!.email) {
      return false;
    }
  }
  return true;
}
