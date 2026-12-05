/*
 * The Workspace Header's persistent Unified Search combobox (Option A).
 *
 * Replaces the old modal CommandPalette, Navigation Rail Search button, and
 * all five per-Pillar search inputs.
 * - Desktop (>= 768px): persistent search bar in the Workspace Header.
 * - Phone (< 768px): collapses to a Search icon button opening a full-width
 *   48px search bar over the header.
 * - Typing opens a floating dropdown with one-click Pillar scope chips and an
 *   explicit "See all in [Pillar]" default Enter row (index 0).
 * - Pressing Enter (or clicking "See all in [Pillar]") opens full paginated
 *   Pillar results while keeping the query and `In: <Pillar>` scope chip in
 *   the header bar; subsequent edits refine results live in place.
 *
 * Designed so #483 (typed operators & autocomplete) and #485 (`create:`) can
 * extend `parseSearchQuery` and the dropdown groups cleanly.
 */
import { Combobox } from '@base-ui/react/combobox';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate, useParams } from '@tanstack/react-router';
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  CalendarDays,
  Clock,
  Command,
  ContactRound,
  File,
  Folder,
  Keyboard,
  ListFilter,
  Mail,
  PanelLeft,
  Pin,
  Search,
  Settings,
  Shield,
  X,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { preferencesQuery, useCapabilities } from '../api/queries';
import { HighlightedTextView } from '../components/ui/highlighted-text';
import { formatDate, preferredCalendarClock, validateCalendarSearch } from '../calendar/dates';
import { calendarResultLocation, searchCalendarRequest } from '../calendar/search';
import { useHeldDeletes } from '../contacts/held-deletes';
import { searchContactsRequest, validateContactSearch } from '../contacts/search';
import { isIndexing } from '../drive/listing';
import type { DriveRouteView } from '../drive/browser';
import { searchDriveRequest, type DriveSearchScope, type DriveSearchSort } from '../drive/search';
import { openDraft } from '../mail/compose/store';
import { joinMailQuery, searchMailRequest, splitMailQuery, validateMailSearch } from '../mail/search';
import { isMarkdownFile, isPathInNoteFolders, useNoteFolders } from '../notes/api';
import { focusSearchHit, searchNotesRequest, validateNoteSearch } from '../notes/search';
import { settingsControls, settingsSearchText, settingsSection, settingsSections } from '../settings/sections';
import { matchCreateActions } from './create-actions';
import type { HeaderSlotProps } from './header-slots';
import { pillars } from './pillars';
import { clearRecentSearches, recordRecentSearch, useRecentSearches } from './recent-searches';
import {
  SEARCH_PILLAR_LABELS,
  activePillarForPath,
  extractPillarSearchQuery,
  isPillarResultsOpen,
  orderPillarGroups,
  parseSearchQuery,
  resolveSeeAllPillar,
  shouldQueryPillar,
  type SearchEntry,
  type SearchGroup,
  type SearchPillar,
} from './search-entries';
import {
  applyOperatorSuggestion,
  getOperatorSuggestions,
  stripPillarExclusiveOperators,
  type OperatorSuggestion,
} from './search-operators';
import { ShellShortcutActions, ShellToday } from './shortcut-actions';
import { useShellState } from './state';
import { createActionIcons, useCreateActions } from './use-create-actions';
import './header-search.css';

const SEARCH_RESULT_LIMIT = 5;
const DEBOUNCE_MS = 180;

function isPhoneViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(width < 768px)').matches;
}

export function HeaderSearch({ user, path, pillar: currentPillar }: HeaderSlotProps) {
  const navigate = useNavigate();
  const locationSearch = useLocation({ select: (location) => location.search as Record<string, unknown> });
  const { noteId: routeNoteID } = useParams({ strict: false });
  const runAction = useContext(ShellShortcutActions);
  const today = useContext(ShellToday);

  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const toggleRail = useShellState((s) => s.toggleRail);
  const setShortcutCardOpen = useShellState((s) => s.setShortcutCardOpen);

  const { data: capabilities } = useCapabilities(user.id);
  const { data: prefs } = useQuery(preferencesQuery(user.id));
  const recentSearches = useRecentSearches(user.id);
  const {
    activePillar: activeCreatePillar,
    availability: createAvailability,
    triggerAction: triggerCreateAction,
  } = useCreateActions(path);

  const activePillar = activePillarForPath(path);
  const splitMailText = useCallback((raw: string) => splitMailQuery(raw).text, []);
  const pillarUrlQuery = useMemo(
    () => extractPillarSearchQuery(activePillar, locationSearch, splitMailText),
    [activePillar, locationSearch, splitMailText],
  );
  const pillarResultsOpen = useMemo(
    () => isPillarResultsOpen(activePillar, locationSearch, splitMailText),
    [activePillar, locationSearch, splitMailText],
  );

  const [open, setOpen] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(
    () => Boolean(activePillar && pillarUrlQuery && isPhoneViewport()),
  );
  const [search, setSearch] = useState(() => pillarUrlQuery);
  const [scope, setScope] = useState<SearchPillar | undefined>(
    () => (activePillar && pillarUrlQuery ? activePillar : undefined),
  );
  const [settledQuery, setSettledQuery] = useState('');

  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const keepOpenOnItemPress = useRef(false);
  const pendingDropdownOpenRef = useRef(false);
  const liveAutocompleteRef = useRef(false);
  const highlightedEntryRef = useRef<SearchEntry | null>(null);
  const lastSynced = useRef({ pillar: activePillar, query: pillarUrlQuery });
  const selfDrivenUrl = useRef<string | null>(null);

  const canSearchDrive = !!capabilities?.features.drive;
  const canSearchContacts = !!capabilities?.features.contacts;
  const canSearchCalendar = !!capabilities?.features.calendar;
  const canSearchMail = !!capabilities?.features.mail;
  const canSearch = canSearchDrive || canSearchContacts || canSearchCalendar || canSearchMail;

  const searchablePillars = useMemo<SearchPillar[]>(() => [
    ...(canSearchMail ? ['mail' as const] : []),
    ...(canSearchDrive ? ['drive' as const, 'notes' as const] : []),
    ...(canSearchContacts ? ['contacts' as const] : []),
    ...(canSearchCalendar ? ['calendar' as const] : []),
  ], [canSearchMail, canSearchDrive, canSearchContacts, canSearchCalendar]);

  const parsed = useMemo(
    () => parseSearchQuery(search, searchablePillars, scope),
    [search, searchablePillars, scope],
  );
  const { term, commandsOnly, createMode, typedPillar, effectiveScope, scopeSource, q } = parsed;
  const lowerQ = q.toLowerCase();

  const operatorSuggestions = useMemo(() => {
    if (commandsOnly || createMode || !canSearch) {
      return { mode: 'none' as const, suggestions: [] as OperatorSuggestion[] };
    }
    const leadingSpaces = search.length - term.length;
    const prefixOffset = typedPillar ? leadingSpaces + typedPillar.length + 1 : 0;
    const slice = prefixOffset > 0 ? search.slice(prefixOffset) : search;
    const raw = getOperatorSuggestions(slice, {
      searchablePillars,
      scope: effectiveScope,
      activePillar,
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
  }, [activePillar, canSearch, commandsOnly, createMode, effectiveScope, search, searchablePillars, term.length, typedPillar]);

  const bareOperatorOnly = !createMode && q !== '' && /^-?[a-z]+:$/i.test(q);
  const incompleteValueOnly = !createMode && q !== '' && operatorSuggestions.mode === 'value' && parsed.operators.length === 0 && !q.includes(' ');

  const seeAllPillar = useMemo(
    () => (bareOperatorOnly || incompleteValueOnly
      ? undefined
      : resolveSeeAllPillar(
        parsed,
        activePillar,
        capabilities === undefined && activePillar ? [activePillar] : searchablePillars,
      )),
    [activePillar, bareOperatorOnly, capabilities, incompleteValueOnly, parsed, searchablePillars],
  );

  // True when viewing full paginated results for the active Pillar and the
  // header bar is scoped to it (so edits refine live without popping the dropdown).
  const inLiveRefinement = Boolean(
    activePillar
    && pillarResultsOpen
    && !open
    && !commandsOnly
    && !createMode
    && effectiveScope === activePillar,
  );

  // Sync URL `?q=` into the header bar on navigation, Back/Forward, reload, or
  // external clear (e.g. clicking Clear search inside a Pillar or navigating away).
  useEffect(() => {
    const prev = lastSynced.current;
    if (prev.pillar === activePillar && prev.query === pillarUrlQuery) return;
    lastSynced.current = { pillar: activePillar, query: pillarUrlQuery };

    if (prev.pillar !== activePillar) {
      selfDrivenUrl.current = null;
      if (activePillar && pillarUrlQuery !== '') {
        setSearch(pillarUrlQuery);
        setScope(activePillar);
        setOpen(false);
        if (isPhoneViewport()) setPhoneOpen(true);
      } else {
        setSearch('');
        setScope(undefined);
        setOpen(false);
        setPhoneOpen(false);
      }
      return;
    }

    if (selfDrivenUrl.current !== null && selfDrivenUrl.current === pillarUrlQuery) {
      selfDrivenUrl.current = null;
      return;
    }
    selfDrivenUrl.current = null;

    if (pillarUrlQuery !== '') {
      setSearch(pillarUrlQuery);
      setScope(activePillar);
      setOpen(false);
      if (isPhoneViewport()) setPhoneOpen(true);
    } else if (!open && !pillarResultsOpen) {
      setSearch('');
      setScope(undefined);
      setPhoneOpen(false);
    }
  }, [activePillar, pillarUrlQuery, pillarResultsOpen, open]);

  // Respond synchronously to Cmd/Ctrl+K, `/` pre-scoping, and Pillar focus-return
  // requests so an immediate keystroke or fill sees the new dropdown state before
  // React finishes a post-paint effect cycle.
  const focusDepsRef = useRef({ capabilities, searchablePillars, activePillar, pillarResultsOpen });
  focusDepsRef.current = { capabilities, searchablePillars, activePillar, pillarResultsOpen };
  useEffect(() => useShellState.subscribe((state, prev) => {
    if (state.searchFocusRequest === prev.searchFocusRequest) return;
    const {
      capabilities: capabilitiesNow,
      searchablePillars: pillarsNow,
      activePillar: activeNow,
      pillarResultsOpen: resultsNow,
    } = focusDepsRef.current;
    const requested = state.searchRequestedScope
      && (capabilitiesNow === undefined || pillarsNow.includes(state.searchRequestedScope))
      ? state.searchRequestedScope
      : undefined;
    setScope(requested);
    const isPhone = isPhoneViewport();
    if (isPhone) setPhoneOpen(true);
    const alreadyRefiningSamePillar = Boolean(
      requested && requested === activeNow && resultsNow,
    );
    const nextOpen = state.searchFocusOpen && !alreadyRefiningSamePillar;
    pendingDropdownOpenRef.current = nextOpen;
    setOpen(nextOpen);
    const focusInput = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      if (el.value) el.select();
    };
    if (isPhone) requestAnimationFrame(focusInput);
    else focusInput();
  }), []);

  useEffect(() => {
    if (open) pendingDropdownOpenRef.current = false;
  }, [open]);

  // Close phone overlay if viewport grows back to desktop.
  useEffect(() => {
    if (!phoneOpen || typeof window === 'undefined') return;
    const media = window.matchMedia('(width < 768px)');
    const onChange = (event: MediaQueryListEvent) => {
      if (!event.matches) setPhoneOpen(false);
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [phoneOpen]);

  const navigateToPillarResults = useCallback((
    targetPillar: SearchPillar,
    rawQuery: string,
    { replace = false, recordRecent = false }: { replace?: boolean; recordRecent?: boolean } = {},
  ) => {
    const trimmed = rawQuery.trim();
    if (recordRecent && trimmed) {
      recordRecentSearch(user.id, trimmed, targetPillar);
    }

    const samePillar = activePillar === targetPillar;
    if (targetPillar === 'mail') {
      const existingFilters = samePillar && typeof locationSearch.q === 'string'
        ? splitMailQuery(locationSearch.q).filters
        : [];
      const { text, filters: typedFilters } = splitMailQuery(rawQuery);
      let finalQ: string | undefined;
      if (text.trim() === '' && typedFilters.length === 0) {
        const kept = existingFilters.filter((f) => f !== 'in:anywhere');
        finalQ = joinMailQuery('', kept) || undefined;
      } else {
        const merged = [...existingFilters];
        for (const f of typedFilters) {
          if (!merged.includes(f)) merged.push(f);
        }
        finalQ = joinMailQuery(text, merged) || undefined;
      }
      selfDrivenUrl.current = text;
      setSearch(text);
      setScope('mail');
      setOpen(false);
      if (isPhoneViewport() && (text.trim() || finalQ)) setPhoneOpen(true);
      void navigate({
        to: '/mail',
        search: (previous) => (samePillar
          ? { ...validateMailSearch(previous as Record<string, unknown>), q: finalQ }
          : { q: finalQ }),
        replace,
        resetScroll: false,
      });
      return;
    }

    const nextQ = trimmed ? rawQuery : undefined;
    selfDrivenUrl.current = nextQ ?? '';
    setSearch(rawQuery);
    setScope(targetPillar);
    setOpen(false);
    if (isPhoneViewport() && trimmed) setPhoneOpen(true);

    switch (targetPillar) {
      case 'drive':
        void navigate({
          to: '/drive',
          search: (previous) => {
            if (!samePillar) return { q: nextQ };
            const prev = previous as Record<string, unknown>;
            const folder = typeof prev.folder === 'string' && prev.folder ? prev.folder : undefined;
            const view = (prev.view === 'recent' || prev.view === 'starred' || prev.view === 'trash' || prev.view === 'shared')
              ? (prev.view as DriveRouteView)
              : undefined;
            const type = typeof prev.type === 'string' && prev.type ? prev.type : undefined;
            const driveScope = (prev.scope === 'folder' || prev.scope === 'trash')
              ? (prev.scope as DriveSearchScope)
              : undefined;
            const hidden = prev.hidden === true ? true : undefined;
            const sort = (prev.sort === 'relevance' || prev.sort === 'newest' || prev.sort === 'oldest' || prev.sort === 'name' || prev.sort === 'size')
              ? (prev.sort as DriveSearchSort)
              : undefined;
            return { folder, view, type, scope: driveScope, hidden, sort, q: nextQ };
          },
          replace,
          resetScroll: false,
        });
        break;
      case 'notes':
        void navigate({
          to: samePillar && routeNoteID ? '/notes/$noteId' : '/notes',
          params: samePillar && routeNoteID ? { noteId: routeNoteID } : undefined,
          search: (previous) => {
            if (!samePillar) return { q: nextQ };
            const valid = validateNoteSearch(previous as Record<string, unknown>);
            return { ...valid, in: valid.in === 'deleted' ? undefined : valid.in, q: nextQ };
          },
          replace,
          resetScroll: false,
        });
        break;
      case 'calendar':
        void navigate({
          to: '/calendar',
          search: (previous) => {
            if (!samePillar) return { q: nextQ };
            const valid = validateCalendarSearch(previous as Record<string, unknown>);
            return { ...valid, q: nextQ };
          },
          replace,
          resetScroll: false,
        });
        break;
      case 'contacts':
        void navigate({
          to: '/contacts',
          search: (previous) => {
            const base = samePillar ? validateContactSearch(previous as Record<string, unknown>) : {};
            return !replace || !samePillar
              ? { ...base, q: nextQ, books: 'all' as const }
              : { ...base, q: nextQ };
          },
          replace,
          resetScroll: false,
        });
        break;
    }
  }, [activePillar, locationSearch.q, navigate, routeNoteID, user.id]);

  const clearActivePillarSearch = useCallback(() => {
    if (!activePillar) return;
    selfDrivenUrl.current = '';
    switch (activePillar) {
      case 'mail': {
        const existingFilters = typeof locationSearch.q === 'string'
          ? splitMailQuery(locationSearch.q).filters
          : [];
        const kept = existingFilters.filter((f) => f !== 'in:anywhere');
        const nextQ = joinMailQuery('', kept) || undefined;
        void navigate({
          to: '/mail',
          search: (previous) => ({ ...validateMailSearch(previous as Record<string, unknown>), q: nextQ }),
          replace: true,
          resetScroll: false,
        });
        break;
      }
      case 'drive':
        void navigate({
          to: '/drive',
          search: (previous) => {
            const prev = previous as Record<string, unknown>;
            const folder = typeof prev.folder === 'string' && prev.folder ? prev.folder : undefined;
            const view = (prev.view === 'recent' || prev.view === 'starred' || prev.view === 'trash' || prev.view === 'shared')
              ? (prev.view as DriveRouteView)
              : undefined;
            return { folder, view };
          },
          replace: true,
          resetScroll: false,
        });
        break;
      case 'notes':
        void navigate({
          to: routeNoteID ? '/notes/$noteId' : '/notes',
          params: routeNoteID ? { noteId: routeNoteID } : undefined,
          search: (previous) => {
            const valid = validateNoteSearch(previous as Record<string, unknown>);
            return { in: valid.in === 'deleted' ? undefined : valid.in };
          },
          replace: true,
          resetScroll: false,
        });
        break;
      case 'calendar':
        void navigate({
          to: '/calendar',
          search: (previous) => {
            const valid = validateCalendarSearch(previous as Record<string, unknown>);
            return {
              view: valid.view,
              date: valid.date,
              event: valid.event,
              occurrence: valid.occurrence,
              occurrenceDate: valid.occurrenceDate,
            };
          },
          replace: true,
          resetScroll: false,
        });
        break;
      case 'contacts':
        void navigate({
          to: '/contacts',
          search: (previous) => ({ contact: validateContactSearch(previous as Record<string, unknown>).contact }),
          replace: true,
          resetScroll: false,
        });
        break;
    }
  }, [activePillar, locationSearch.q, navigate, routeNoteID]);

  const searching = open && canSearch && !commandsOnly && !createMode && q !== '' && !bareOperatorOnly && !incompleteValueOnly;
  const ready = searching && q === settledQuery;

  useEffect(() => {
    if (!searching) return;
    const timer = window.setTimeout(() => setSettledQuery(q), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [q, searching]);

  const driveQ = ready && shouldQueryPillar(parsed, 'drive', searchablePillars) ? q : '';
  const notesQ = ready && shouldQueryPillar(parsed, 'notes', searchablePillars) ? q : '';
  const contactsQ = ready && shouldQueryPillar(parsed, 'contacts', searchablePillars) ? q : '';
  const calendarQ = ready && shouldQueryPillar(parsed, 'calendar', searchablePillars) ? q : '';
  const mailQ = ready && shouldQueryPillar(parsed, 'mail', searchablePillars) ? q : '';
  // Leave room for Drive hits that also appear in the Notes group.
  const driveLimit = notesQ ? SEARCH_RESULT_LIMIT * 2 : SEARCH_RESULT_LIMIT;

  const drive = useQuery({
    queryKey: ['drive', user.id, 'search', 'palette', driveQ, driveLimit],
    queryFn: driveQ ? ({ signal }) => searchDriveRequest({ q: driveQ, limit: driveLimit }, signal) : skipToken,
    retry: false,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
  });
  const notes = useQuery({
    queryKey: ['notes', user.id, 'search', 'palette', notesQ],
    queryFn: notesQ ? ({ signal }) => searchNotesRequest({ q: notesQ, limit: SEARCH_RESULT_LIMIT }, signal) : skipToken,
    retry: false,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
  });
  // A Contact whose delete waits on its Undo toast is already gone.
  const heldContacts = useHeldDeletes();
  const contacts = useQuery({
    queryKey: ['contacts', user.id, 'search', 'palette', contactsQ],
    queryFn: contactsQ ? ({ signal }) => searchContactsRequest({ q: contactsQ, limit: SEARCH_RESULT_LIMIT }, signal) : skipToken,
    retry: false,
  });
  const calendar = useQuery({
    queryKey: ['calendar', user.id, 'search', 'palette', calendarQ],
    queryFn: calendarQ ? ({ signal }) => searchCalendarRequest({ q: calendarQ, limit: SEARCH_RESULT_LIMIT }, signal) : skipToken,
    retry: false,
  });
  const mail = useQuery({
    queryKey: ['mail', user.id, 'search', 'palette', mailQ],
    queryFn: mailQ ? ({ signal }) => searchMailRequest({
      q: mailQ, limit: SEARCH_RESULT_LIMIT, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    }, signal) : skipToken,
    retry: false,
  });

  const driveHits = drive.data?.items ?? [];
  const needsNoteFolders = driveHits.some((hit) => hit.kind === 'file' && !hit.hidden && !hit.in_trash && isMarkdownFile(hit.name));
  const noteFolders = useNoteFolders(user.id, needsNoteFolders);
  const driveNotesPending = (!!driveQ && drive.isPending) || (!!notesQ && notes.isPending)
    || (needsNoteFolders && noteFolders.isPending);
  const pending = searching && (
    !ready
    || driveNotesPending
    || (!!contactsQ && contacts.isPending)
    || (!!calendarQ && calendar.isPending)
    || (!!mailQ && mail.isPending)
  );

  // Navigation and command entries — zero keyboard shortcut hints.
  const navigationEntries = useMemo<SearchEntry[]>(() => {
    const items: SearchEntry[] = pillars.map(({ path: targetPath, title, icon, action }) => ({
      id: targetPath,
      label: title,
      icon,
      kind: 'navigation',
      run: () => runAction(action),
    }));
    items.push({
      id: 'settings',
      label: 'User Settings',
      icon: Settings,
      kind: 'navigation',
      run: () => runAction('nav.settings'),
    });
    for (const section of settingsSections) {
      items.push({
        id: 'settings-' + section.id,
        label: 'Settings: ' + section.label,
        icon: section.icon,
        kind: 'navigation',
        keywords: settingsSearchText(section),
        searchOnly: true,
        run: () => { void navigate({ to: section.to }); },
      });
    }
    for (const control of settingsControls) {
      const section = settingsSection(control.section)!;
      items.push({
        id: 'settings-control-' + control.id,
        label: control.label,
        path: 'Settings · ' + section.label,
        icon: section.icon,
        kind: 'navigation',
        keywords: settingsSearchText(control),
        searchOnly: true,
        run: () => { void navigate({ to: section.to, hash: control.hash }); },
      });
    }
    if (user.is_admin) {
      items.push({
        id: 'admin',
        label: 'Admin',
        icon: Shield,
        kind: 'navigation',
        run: () => { void navigate({ to: '/admin' }); },
      });
    }
    return items;
  }, [navigate, runAction, user.is_admin]);

  const commandEntries = useMemo<SearchEntry[]>(() => {
    const items: SearchEntry[] = [];
    if (canSearchDrive && !today.isPending) {
      items.push({
        id: 'notes-today',
        label: 'Today',
        icon: CalendarDays,
        kind: 'command',
        run: () => today.open(),
      });
    }
    if (currentPillar) {
      items.push({
        id: 'sidebar',
        label: sidebarOpen ? 'Hide sidebar' : 'Show sidebar',
        icon: PanelLeft,
        kind: 'command',
        run: () => runAction('shell.toggleSidebar'),
      });
    }
    items.push(
      {
        id: 'rail',
        label: 'Toggle navigation rail',
        icon: Pin,
        kind: 'command',
        run: () => toggleRail(),
      },
      {
        id: 'shortcuts',
        label: 'Keyboard shortcuts',
        icon: Keyboard,
        kind: 'command',
        run: () => setShortcutCardOpen(true),
      },
    );
    return items;
  }, [canSearchDrive, currentPillar, runAction, setShortcutCardOpen, sidebarOpen, today, toggleRail]);

  const makeSeeAllEntry = useCallback((targetPillar: SearchPillar): SearchEntry => ({
    id: 'all-' + targetPillar,
    label: `See all in ${SEARCH_PILLAR_LABELS[targetPillar]}`,
    kind: 'see-all',
    pillar: targetPillar,
    icon: Search,
    run: () => navigateToPillarResults(targetPillar, q, { recordRecent: true }),
  }), [navigateToPillarResults, q]);

  // Pillar search result groups (preserving Notes/Drive deduplication).
  const noteHits = driveNotesPending ? [] : notes.data?.items ?? [];
  const noteIDs = new Set(noteHits.map((hit) => hit.id));
  const noteEntries: SearchEntry[] = noteHits.map((hit) => ({
    id: 'note-' + hit.id,
    label: hit.title,
    kind: 'result',
    pillar: 'notes',
    icon: BookOpen,
    path: hit.path,
    highlight: hit.title_highlight,
    snippet: hit.snippet,
    run: () => void navigate({ to: '/notes/$noteId', params: { noteId: hit.id }, search: {} }),
  }));
  if (seeAllPillar === 'notes') {
    noteEntries.unshift(makeSeeAllEntry('notes'));
  } else if (noteHits.length) {
    noteEntries.push(makeSeeAllEntry('notes'));
  }

  const uniqueDriveHits = driveNotesPending
    ? []
    : driveHits.filter((hit) => !noteIDs.has(hit.id)).slice(0, SEARCH_RESULT_LIMIT);
  const driveEntries: SearchEntry[] = uniqueDriveHits.map((hit) => ({
    id: 'drive-' + hit.id,
    label: hit.name,
    kind: 'result',
    pillar: 'drive',
    icon: hit.kind === 'folder' ? Folder : File,
    highlight: hit.name_highlight,
    path: hit.path,
    snippet: hit.body_snippet,
    run: () => {
      if (hit.in_trash) {
        void navigate({ to: '/drive', search: { view: 'trash', q } });
      } else if (hit.kind === 'folder') {
        void navigate({ to: '/drive', search: { folder: hit.id } });
      } else if (!hit.hidden && isMarkdownFile(hit.name)) {
        if (isPathInNoteFolders(hit.path, noteFolders.data ?? [])) {
          void navigate({ to: '/notes/$noteId', params: { noteId: hit.id }, search: {} });
        } else {
          void navigate({ to: '/drive', search: { folder: hit.parent_id, file: hit.id } });
        }
      } else {
        void navigate({ to: '/drive', search: { folder: hit.parent_id, preview: hit.id, hidden: hit.hidden || undefined } });
      }
    },
  }));
  if (seeAllPillar === 'drive') {
    driveEntries.unshift(makeSeeAllEntry('drive'));
  } else if (!driveNotesPending && driveHits.length) {
    driveEntries.push(makeSeeAllEntry('drive'));
  }

  const contactEntries: SearchEntry[] = (contacts.data?.items ?? [])
    .filter(({ id }) => !heldContacts.has(id))
    .map((hit) => ({
      id: 'contact-' + hit.id,
      label: hit.name_highlight.text,
      kind: 'result',
      pillar: 'contacts',
      icon: ContactRound,
      path: hit.address_book,
      highlight: hit.name_highlight,
      snippet: hit.snippet,
      run: () => void navigate({ to: '/contacts', search: { contact: hit.id } }),
    }));
  if (seeAllPillar === 'contacts') {
    contactEntries.unshift(makeSeeAllEntry('contacts'));
  } else if (contactEntries.length) {
    contactEntries.push(makeSeeAllEntry('contacts'));
  }

  const clock = useMemo(
    () => preferredCalendarClock(prefs?.calendar_timezone, Intl.DateTimeFormat().resolvedOptions().timeZone),
    [prefs?.calendar_timezone],
  );
  const calendarEntries: SearchEntry[] = (calendar.data?.items ?? []).map((hit) => {
    const date = clock.project(hit.start).slice(0, 10);
    return {
      id: 'calendar-' + hit.id + '/' + (hit.recurrence_id ?? ''),
      label: hit.summary_highlight.text || 'Untitled event',
      kind: 'result',
      pillar: 'calendar',
      icon: CalendarDays,
      path: hit.calendar + ' · ' + formatDate(date, { dateStyle: 'medium' }),
      highlight: hit.summary_highlight.text ? hit.summary_highlight : undefined,
      snippet: hit.snippet,
      run: () => void navigate({ to: '/calendar', search: calendarResultLocation(hit, { view: 'agenda', date }) }),
    };
  });
  if (seeAllPillar === 'calendar') {
    calendarEntries.unshift(makeSeeAllEntry('calendar'));
  } else if (calendarEntries.length) {
    calendarEntries.push(makeSeeAllEntry('calendar'));
  }

  const mailEntries: SearchEntry[] = (mail.data?.items ?? []).map((hit) => ({
    id: 'mail-' + hit.id,
    label: hit.subject_highlight.text || '(No subject)',
    kind: 'result',
    pillar: 'mail',
    icon: Mail,
    path: [hit.from?.name || hit.from?.address, hit.folder_name].filter(Boolean).join(' · '),
    highlight: hit.subject_highlight.text ? hit.subject_highlight : undefined,
    snippet: hit.excerpt,
    run: () => {
      if (hit.id.startsWith('drf_')) {
        void navigate({ to: '/mail' });
        void openDraft(hit.id).catch(() => undefined);
        return;
      }
      void navigate({ to: '/mail', search: { q, message: hit.id } });
    },
  }));
  if (seeAllPillar === 'mail') {
    mailEntries.unshift(makeSeeAllEntry('mail'));
  } else if (mailEntries.length) {
    mailEntries.push(makeSeeAllEntry('mail'));
  }

  const matchesQuery = (entry: SearchEntry) =>
    (!entry.searchOnly || lowerQ !== '')
    && (entry.label.toLowerCase().includes(lowerQ) || !!entry.keywords?.includes(lowerQ));

  const operatorEntries: SearchEntry[] = operatorSuggestions.suggestions.map((suggestion) => ({
    id: suggestion.id,
    label: suggestion.label,
    path: suggestion.description,
    kind: 'operator',
    pillar: suggestion.pillar,
    icon: ListFilter,
    operatorSuggestion: suggestion,
    run: () => {},
  }));

  const createMatch = useMemo(
    () => (createMode ? matchCreateActions(search, activeCreatePillar, createAvailability) : null),
    [activeCreatePillar, createAvailability, createMode, search],
  );

  const createEntries: SearchEntry[] = useMemo(() => {
    if (!createMatch) return [];
    const seedTitle = createMatch.parsed.title;
    return createMatch.actions.map((action) => {
      const itemState = createAvailability[action.id];
      const pillarLabel = SEARCH_PILLAR_LABELS[action.pillar];
      const detail = seedTitle && action.seedLabel
        ? `${pillarLabel} · ${action.seedLabel}: ${seedTitle}`
        : itemState?.hint
          ? `${pillarLabel} · ${itemState.hint}`
          : pillarLabel;
      return {
        id: `create-${action.id}`,
        label: action.label,
        path: detail,
        kind: 'create',
        pillar: action.pillar,
        icon: createActionIcons[action.id],
        createAction: action,
        disabled: Boolean(itemState?.disabled),
        run: () => triggerCreateAction(action, seedTitle ? { title: seedTitle } : undefined),
      };
    });
  }, [createAvailability, createMatch, triggerCreateAction]);

  // Build ordered dropdown groups:
  // - Empty focus (unscoped): Recent searches, Quick links, Commands
  // - `>` mode: Commands only
  // - `create:` mode (position 0): active-Pillar-first Universal Create list
  // - Active colon value completion (`is:`, `has:`, `type:p`): Filters first so
  //   Enter / Tab completes the operator immediately.
  // - Scoped empty (`In: Email` / `In: Drive` / `In: Notes`): discoverable Filters starters
  // - Typed query: Scoped / Active Pillar first (with "See all in [Pillar]" at
  //   index 0 for default Enter), other matching Pillars below, partial-key
  //   Filters, Go to / Settings, Commands
  const groups: SearchGroup[] = [];
  if (commandsOnly) {
    const matchedCommands = commandEntries.filter(matchesQuery);
    if (matchedCommands.length) {
      groups.push({ id: 'commands', title: 'Commands', entries: matchedCommands });
    }
  } else if (createMode) {
    if (createEntries.length) {
      groups.push({ id: 'create', title: 'Create', entries: createEntries });
    }
  } else if (term === '' && !effectiveScope) {
    if (recentSearches.length) {
      groups.push({
        id: 'recent',
        title: 'Recent',
        entries: recentSearches.map((entry, index) => ({
          id: `recent-${index}-${entry.scope ?? 'all'}-${entry.query}`,
          label: entry.query,
          path: entry.scope ? `In ${SEARCH_PILLAR_LABELS[entry.scope]}` : undefined,
          kind: 'recent',
          icon: Clock,
          recentQuery: entry.query,
          recentScope: entry.scope,
          run: () => {},
        })),
      });
    }
    const quickNav = navigationEntries.filter((entry) => !entry.searchOnly);
    if (quickNav.length) {
      groups.push({ id: 'quick-links', title: 'Quick links', entries: quickNav });
    }
    if (commandEntries.length) {
      groups.push({ id: 'commands', title: 'Commands', entries: commandEntries });
    }
  } else {
    if (operatorEntries.length && (operatorSuggestions.mode === 'value' || operatorSuggestions.mode === 'starter')) {
      groups.push({ id: 'operators', title: 'Filters', entries: operatorEntries });
    }
    const rawPillarGroups: (SearchGroup & { pillar: SearchPillar })[] = [
      { id: 'pillar-mail', title: 'Email', pillar: 'mail', entries: mailEntries },
      { id: 'pillar-notes', title: 'Notes', pillar: 'notes', entries: noteEntries },
      { id: 'pillar-drive', title: 'Drive', pillar: 'drive', entries: driveEntries },
      { id: 'pillar-contacts', title: 'Contacts', pillar: 'contacts', entries: contactEntries },
      { id: 'pillar-calendar', title: 'Calendar', pillar: 'calendar', entries: calendarEntries },
    ];
    for (const group of orderPillarGroups(rawPillarGroups, seeAllPillar ?? activePillar)) {
      if (group.entries.length) groups.push(group);
    }
    if (operatorEntries.length && operatorSuggestions.mode === 'key') {
      groups.push({ id: 'operators', title: 'Filters', entries: operatorEntries });
    }
    if (!typedPillar && !effectiveScope) {
      const matchedNav = navigationEntries.filter(matchesQuery);
      if (matchedNav.length) {
        groups.push({ id: 'navigation', title: 'Go to', entries: matchedNav });
      }
      const matchedCommands = commandEntries.filter(matchesQuery);
      if (matchedCommands.length) {
        groups.push({ id: 'commands', title: 'Commands', entries: matchedCommands });
      }
    }
  }

  const visible = groups.flatMap((group) => group.entries);
  const hasResultEntries = visible.some((entry) => entry.kind === 'result');

  const errorText = [
    driveQ && drive.isError ? (isIndexing(drive.error) ? 'Indexing Drive…' : 'Could not search Drive.') : '',
    notesQ && notes.isError ? (isIndexing(notes.error) ? 'Indexing Notes…' : 'Could not search Notes.') : '',
    contactsQ && contacts.isError ? 'Could not search Contacts.' : '',
    calendarQ && calendar.isError ? 'Could not search Calendar.' : '',
    mailQ && mail.isError ? 'Could not search Email.' : '',
  ].filter(Boolean).join(' ');

  const emptyText = bareOperatorOnly
    ? `Type a value after ${q}`
    : (typedPillar || effectiveScope) && !q
      ? 'Enter a search term'
      : 'No matches';

  const closeAndBlur = useCallback(() => {
    liveAutocompleteRef.current = false;
    setOpen(false);
    setPhoneOpen(false);
    setScope(undefined);
    inputRef.current?.blur();
  }, []);

  const handleSelect = useCallback((entry: SearchEntry | null) => {
    if (!entry || entry.disabled) return;
    if (entry.kind === 'operator' && entry.operatorSuggestion) {
      const nextText = applyOperatorSuggestion(search, entry.operatorSuggestion);
      const nextParsed = parseSearchQuery(nextText, searchablePillars, scope);
      if (
        liveAutocompleteRef.current
        && entry.operatorSuggestion.complete
        && activePillar
        && pillarResultsOpen
        && nextParsed.effectiveScope === activePillar
      ) {
        liveAutocompleteRef.current = false;
        navigateToPillarResults(activePillar, nextParsed.q, { replace: true });
        requestAnimationFrame(() => {
          const el = inputRef.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        });
        return;
      }
      keepOpenOnItemPress.current = true;
      setSearch(nextText);
      if (entry.operatorSuggestion.complete && nextParsed.q) {
        setSettledQuery(nextParsed.q);
      }
      setOpen(true);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextText.length, nextText.length);
      });
      return;
    }
    liveAutocompleteRef.current = false;
    if (entry.kind === 'recent' && entry.recentQuery) {
      keepOpenOnItemPress.current = true;
      setScope(entry.recentScope);
      setSearch(entry.recentQuery);
      setSettledQuery(entry.recentQuery);
      setOpen(true);
      inputRef.current?.focus();
      return;
    }
    if (entry.kind === 'see-all') {
      entry.run();
      inputRef.current?.focus();
      return;
    }
    if (entry.kind === 'result' && q) {
      recordRecentSearch(user.id, term.trim(), scope);
    }
    setSearch('');
    setScope(undefined);
    setOpen(false);
    setPhoneOpen(false);
    inputRef.current?.blur();
    entry.run();
  }, [activePillar, navigateToPillarResults, pillarResultsOpen, q, scope, search, searchablePillars, term, user.id]);

  const placeholder = effectiveScope
    ? `Search ${SEARCH_PILLAR_LABELS[effectiveScope]}…`
    : 'Search or type > for commands';

  return (
    <search
      aria-label="Workspace search"
      className="header-search"
      data-testid="header-search"
      data-open={open ? 'true' : undefined}
      data-phone-open={phoneOpen ? 'true' : undefined}
    >
      <button
        type="button"
        className="header-search-phone-trigger"
        data-testid="header-search-trigger"
        aria-label="Search"
        aria-expanded={phoneOpen}
        onClick={() => {
          setPhoneOpen(true);
          if (!inLiveRefinement) setOpen(true);
          requestAnimationFrame(() => inputRef.current?.focus());
        }}
      >
        <Search size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="header-search-close"
        data-testid="header-search-close"
        aria-label="Close search"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          setSearch('');
          if (activePillar && pillarResultsOpen) clearActivePillarSearch();
          closeAndBlur();
        }}
      >
        <ArrowLeft size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>

      <Combobox.Root<SearchEntry>
        items={visible}
        filter={null}
        open={open}
        value={null}
        autoHighlight
        openOnInputClick={!inLiveRefinement}
        inputValue={search}
        isItemEqualToValue={(a, b) => Boolean(a && b && a.id === b.id)}
        itemToStringLabel={(entry) => entry.label}
        onItemHighlighted={(entry) => {
          highlightedEntryRef.current = entry ?? null;
        }}
        onInputValueChange={(next, details) => {
          if (details.reason !== 'input-change') return;
          const openingFromShortcut = pendingDropdownOpenRef.current;
          pendingDropdownOpenRef.current = false;
          const nextParsed = parseSearchQuery(next, searchablePillars, scope);
          const nextSuggestions = nextParsed.commandsOnly || nextParsed.createMode || !canSearch
            ? { mode: 'none' as const, suggestions: [] }
            : getOperatorSuggestions(nextParsed.q, {
              searchablePillars,
              scope: nextParsed.effectiveScope,
              activePillar,
            });
          const canLiveRefine = Boolean(
            activePillar
            && pillarResultsOpen
            && !openingFromShortcut
            && !nextParsed.commandsOnly
            && !nextParsed.createMode
            && nextParsed.effectiveScope === activePillar,
          );
          if (canLiveRefine && (!open || liveAutocompleteRef.current) && activePillar) {
            if (nextSuggestions.mode === 'value') {
              liveAutocompleteRef.current = true;
              setSearch(next);
              if (!open) setOpen(true);
              return;
            }
            liveAutocompleteRef.current = false;
            navigateToPillarResults(activePillar, nextParsed.q, { replace: true });
            return;
          }
          liveAutocompleteRef.current = false;
          setSearch(next);
          if (!open) setOpen(true);
        }}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen && details.reason === 'item-press' && keepOpenOnItemPress.current) {
            keepOpenOnItemPress.current = false;
            details.cancel();
            return;
          }
          if (nextOpen && inLiveRefinement && (details.reason === 'input-press' || details.reason === 'input-change')) {
            details.cancel();
            return;
          }
          if (!nextOpen && details.reason === 'escape-key') {
            if (liveAutocompleteRef.current) {
              liveAutocompleteRef.current = false;
              setOpen(false);
              return;
            }
            if (search !== '' || (activePillar && pillarResultsOpen)) {
              details.cancel();
              setSearch('');
              if (activePillar && pillarResultsOpen) clearActivePillarSearch();
              return;
            }
            closeAndBlur();
            return;
          }
          if (!nextOpen) liveAutocompleteRef.current = false;
          setOpen(nextOpen);
          if (!nextOpen && details.reason !== 'item-press' && !pillarResultsOpen) {
            setPhoneOpen(false);
          }
        }}
        onValueChange={(entry) => handleSelect(entry)}
      >
        <Combobox.InputGroup ref={fieldRef} className="header-search-field">
          <Search size={15} strokeWidth={1.75} className="header-search-icon" aria-hidden="true" />
          {effectiveScope && !typedPillar && !commandsOnly && !createMode && (
            <button
              type="button"
              className="header-search-scope"
              data-testid="header-search-scope"
              data-scope-source={scopeSource}
              aria-label={`Searching ${SEARCH_PILLAR_LABELS[effectiveScope]} only. Search everything instead`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (scopeSource === 'auto') {
                  setSearch(stripPillarExclusiveOperators(search, effectiveScope));
                }
                setScope(undefined);
                setOpen(true);
                inputRef.current?.focus();
              }}
            >
              In: {SEARCH_PILLAR_LABELS[effectiveScope]} <X size={12} aria-hidden="true" />
            </button>
          )}
          <Combobox.Input
            ref={inputRef}
            type="text"
            className="header-search-input"
            data-testid="header-search-input"
            aria-label="Search"
            placeholder={placeholder}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={1024}
            aria-description={canSearch
              ? `Use ${searchablePillars.map((name) => name + ':').join(', ')} to search one pillar, typed filters like from:, has:attachment, and type:pdf, create: to create items, or > for commands.`
              : 'Type create: to create items or > for commands.'}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) {
                if (event.key === 'Enter' || event.key === 'Escape') event.preventBaseUIHandler();
                return;
              }
              if (event.key === 'Tab' && !event.shiftKey && open && operatorEntries.length > 0) {
                const candidate = highlightedEntryRef.current?.kind === 'operator'
                  ? highlightedEntryRef.current
                  : (operatorSuggestions.mode !== 'starter' ? operatorEntries[0] : undefined);
                if (candidate) {
                  event.preventDefault();
                  event.preventBaseUIHandler();
                  handleSelect(candidate);
                  return;
                }
              }
              if (event.key === 'Enter' && open && !highlightedEntryRef.current && search.trim() !== '' && visible.length > 0) {
                const firstEnabled = visible.find((item) => !item.disabled);
                if (firstEnabled) {
                  event.preventDefault();
                  event.preventBaseUIHandler();
                  handleSelect(firstEnabled);
                  return;
                }
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                event.preventBaseUIHandler();
                if (liveAutocompleteRef.current) {
                  liveAutocompleteRef.current = false;
                  setOpen(false);
                  return;
                }
                if (search !== '') {
                  setSearch('');
                  if (activePillar && pillarResultsOpen) {
                    clearActivePillarSearch();
                  } else {
                    setOpen(true);
                  }
                  return;
                }
                closeAndBlur();
                return;
              }
              if (event.key === 'Backspace' && scope && search === '') {
                setScope(undefined);
                return;
              }
              if (event.key === 'ArrowDown' && !open && activePillar && pillarResultsOpen) {
                if (activePillar === 'notes' && focusSearchHit(null, 1)) {
                  event.preventDefault();
                  event.preventBaseUIHandler();
                } else if (activePillar === 'calendar') {
                  const first = document.querySelector<HTMLElement>('.calendar-search-pick');
                  if (first) {
                    event.preventDefault();
                    event.preventBaseUIHandler();
                    first.focus();
                  }
                }
              }
            }}
          />
          {search !== '' && (
            <button
              type="button"
              className="header-search-clear"
              data-testid="header-search-clear"
              aria-label="Clear search"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setSearch('');
                if (activePillar && pillarResultsOpen) {
                  clearActivePillarSearch();
                } else {
                  setOpen(true);
                }
                inputRef.current?.focus();
              }}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </Combobox.InputGroup>

        <Combobox.Portal>
          <Combobox.Positioner
            anchor={fieldRef}
            side="bottom"
            align="start"
            sideOffset={6}
            collisionPadding={8}
            className="header-search-positioner"
          >
            <Combobox.Popup
              className="header-search-popup"
              data-testid="header-search-dropdown"
              initialFocus={false}
              finalFocus={false}
            >
              {!commandsOnly && !createMode && searchablePillars.length > 0 && (
                <div
                  className="header-search-scopes"
                  role="group"
                  aria-label="Filter by Pillar"
                  data-testid="header-search-scopes"
                >
                  {searchablePillars.map((pillar) => {
                    const active = effectiveScope === pillar;
                    return (
                      <button
                        key={pillar}
                        type="button"
                        className="header-search-scope-chip"
                        data-testid={`header-search-scope-${pillar}`}
                        aria-pressed={active}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          if (active && scopeSource === 'auto') {
                            setSearch(stripPillarExclusiveOperators(search, pillar));
                            setScope(undefined);
                          } else {
                            if (typedPillar) setSearch(q);
                            setScope(active ? undefined : pillar);
                          }
                          setOpen(true);
                          inputRef.current?.focus();
                        }}
                      >
                        {SEARCH_PILLAR_LABELS[pillar]}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="header-search-status" role="status">{errorText}</div>
              {pending && !hasResultEntries && !errorText && (
                <div className="header-search-status">Searching…</div>
              )}
              {!pending && !errorText && !hasResultEntries && visible.length > 0 && visible.every((entry) => entry.kind === 'see-all') && (
                <div className="header-search-status">No matches</div>
              )}
              <Combobox.Empty className="header-search-status">
                {!pending && !errorText ? emptyText : null}
              </Combobox.Empty>
              <Combobox.List className="header-search-results">
                {groups.map((group) => (
                  <Combobox.Group key={group.id} className="header-search-group">
                    <div className="header-search-group-head">
                      <Combobox.GroupLabel className="header-search-group-label">{group.title}</Combobox.GroupLabel>
                      {group.id === 'recent' && (
                        <button
                          type="button"
                          className="header-search-group-action"
                          data-testid="header-search-clear-recent"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => clearRecentSearches(user.id)}
                        >
                          Clear
                        </button>
                      )}
                    </div>
                    {group.entries.map((entry) => (
                      <HeaderSearchOption key={entry.id} entry={entry} />
                    ))}
                  </Combobox.Group>
                ))}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    </search>
  );
}

function HeaderSearchOption({ entry }: { entry: SearchEntry }) {
  const Icon = entry.icon;
  const KindIcon = entry.kind === 'command'
    ? Command
    : (entry.kind === 'recent' || entry.kind === 'operator' || entry.kind === 'create')
      ? null
      : ArrowUpRight;
  const testID = entry.kind === 'see-all' && entry.pillar
    ? `header-search-see-all-${entry.pillar}`
    : entry.kind === 'create' && entry.createAction
      ? `header-search-create-${entry.createAction.id}`
      : undefined;
  return (
    <Combobox.Item
      value={entry}
      disabled={entry.disabled}
      className="header-search-item"
      data-kind={entry.kind}
      data-operator={entry.operatorSuggestion ? entry.operatorSuggestion.insertText.trim() : undefined}
      data-testid={testID}
    >
      <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
      <span className="header-search-item-text">
        <bdi>{entry.highlight ? <HighlightedTextView value={entry.highlight} /> : entry.label}</bdi>
        {entry.path && <bdi>{entry.path}</bdi>}
        {entry.snippet && <bdi><HighlightedTextView value={entry.snippet} /></bdi>}
      </span>
      {KindIcon && <KindIcon size={14} strokeWidth={1.75} aria-hidden="true" />}
    </Combobox.Item>
  );
}
