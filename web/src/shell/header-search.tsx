/*
 * The Workspace Header's persistent Unified Search combobox (Option A).
 *
 * Replaces the old modal CommandPalette and Navigation Rail Search button.
 * On desktop (>= 768px) it stays visible in the center of the Workspace Header;
 * on phones (< 768px) it collapses to a Search icon button that opens a
 * full-width search bar over the header.
 *
 * Designed so #482 ("See all in [Pillar]" Enter default, scope chips, `/`
 * pre-scoping) and #483 / #485 (typed operators, autocomplete, `create:`) can
 * build directly on `parseSearchQuery`, `scope`, and the modular group builders.
 */
import { Combobox } from '@base-ui/react/combobox';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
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
  Mail,
  PanelLeft,
  Pin,
  Search,
  Settings,
  Shield,
  X,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { formatDate, preferredCalendarClock, validateCalendarSearch } from '../calendar/dates';
import { calendarResultLocation, searchCalendarRequest } from '../calendar/search';
import { useHeldDeletes } from '../contacts/held-deletes';
import { searchContactsRequest } from '../contacts/search';
import { isIndexing } from '../drive/listing';
import { HighlightedTextView, searchDriveRequest } from '../drive/search';
import { useDriveCapabilities } from '../drive/uploads';
import { searchMailRequest } from '../mail/search';
import { isMarkdownFile, isPathInNoteFolders, useNoteFolders } from '../notes/api';
import { searchNotesRequest } from '../notes/search';
import { settingsControls, settingsSearchText, settingsSection, settingsSections } from '../settings/sections';
import type { HeaderSlotProps } from './header-slots';
import { pillars } from './pillars';
import { clearRecentSearches, recordRecentSearch, useRecentSearches } from './recent-searches';
import {
  SEARCH_PILLAR_LABELS,
  activePillarForPath,
  orderPillarGroups,
  parseSearchQuery,
  type SearchEntry,
  type SearchGroup,
  type SearchPillar,
} from './search-entries';
import { ShellShortcutActions, ShellToday } from './shortcut-actions';
import { useShellState } from './state';
import './header-search.css';

const SEARCH_RESULT_LIMIT = 5;
const DEBOUNCE_MS = 180;

export function HeaderSearch({ user, path, pillar: currentPillar }: HeaderSlotProps) {
  const navigate = useNavigate();
  const runAction = useContext(ShellShortcutActions);
  const today = useContext(ShellToday);

  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const toggleRail = useShellState((s) => s.toggleRail);
  const setShortcutCardOpen = useShellState((s) => s.setShortcutCardOpen);
  const searchFocusRequest = useShellState((s) => s.searchFocusRequest);
  const searchRequestedScope = useShellState((s) => s.searchRequestedScope);

  const { data: capabilities } = useDriveCapabilities(user.id);
  const { data: prefs } = useQuery(preferencesQuery(user.id));
  const recentSearches = useRecentSearches(user.id);

  const [open, setOpen] = useState(false);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<SearchPillar | undefined>(undefined);
  const [settledQuery, setSettledQuery] = useState('');

  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const lastFocusRequest = useRef(searchFocusRequest);
  const keepOpenOnItemPress = useRef(false);

  const activePillar = activePillarForPath(path);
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
  const { term, commandsOnly, typedPillar, effectiveScope, q } = parsed;
  const lowerQ = q.toLowerCase();

  // Respond to Cmd/Ctrl+K (and future `/` pre-scoping) via shell state.
  useEffect(() => {
    if (searchFocusRequest === lastFocusRequest.current) return;
    lastFocusRequest.current = searchFocusRequest;
    const requested = searchRequestedScope && searchablePillars.includes(searchRequestedScope)
      ? searchRequestedScope
      : undefined;
    setScope(requested);
    const isPhone = typeof window !== 'undefined' && window.matchMedia('(width < 768px)').matches;
    if (isPhone) setPhoneOpen(true);
    setOpen(true);
    const focusInput = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      if (el.value) el.select();
    };
    if (isPhone) requestAnimationFrame(focusInput);
    else focusInput();
  }, [searchFocusRequest, searchRequestedScope, searchablePillars]);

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

  const searching = open && canSearch && !commandsOnly && q !== '';
  const ready = searching && q === settledQuery;

  useEffect(() => {
    if (!searching) return;
    const timer = window.setTimeout(() => setSettledQuery(q), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [q, searching]);

  const driveQ = ready && canSearchDrive && (!effectiveScope || effectiveScope === 'drive') ? q : '';
  const notesQ = ready && canSearchDrive && (!effectiveScope || effectiveScope === 'notes') ? q : '';
  const contactsQ = ready && canSearchContacts && (!effectiveScope || effectiveScope === 'contacts') ? q : '';
  const calendarQ = ready && canSearchCalendar && (!effectiveScope || effectiveScope === 'calendar') ? q : '';
  const mailQ = ready && canSearchMail && (!effectiveScope || effectiveScope === 'mail') ? q : '';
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

  // Navigation and command entries — zero keyboard shortcut hints per AC2.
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
  if (noteHits.length) {
    noteEntries.push({
      id: 'all-notes',
      label: 'See all in Notes',
      kind: 'navigation',
      pillar: 'notes',
      icon: Search,
      run: () => void navigate({ to: '/notes', search: { q } }),
    });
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
  if (!driveNotesPending && driveHits.length) {
    driveEntries.push({
      id: 'all-drive',
      label: 'See all in Drive',
      kind: 'navigation',
      pillar: 'drive',
      icon: Search,
      run: () => void navigate({ to: '/drive', search: { q } }),
    });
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
  if (contactEntries.length) {
    contactEntries.push({
      id: 'all-contacts',
      label: 'See all in Contacts',
      kind: 'navigation',
      pillar: 'contacts',
      icon: Search,
      run: () => void navigate({ to: '/contacts', search: { q, books: 'all' } }),
    });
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
  if (calendarEntries.length) {
    calendarEntries.push({
      id: 'all-calendar',
      label: 'See all in Calendar',
      kind: 'navigation',
      pillar: 'calendar',
      icon: Search,
      run: () => void navigate({
        to: '/calendar',
        search: (previous) => {
          const { view, date } = validateCalendarSearch(previous);
          return { view, date, q };
        },
      }),
    });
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
    run: () => void navigate({ to: '/mail', search: { q, message: hit.id } }),
  }));
  if (mailEntries.length) {
    mailEntries.push({
      id: 'all-mail',
      label: 'See all in Email',
      kind: 'navigation',
      pillar: 'mail',
      icon: Search,
      run: () => void navigate({ to: '/mail', search: { q } }),
    });
  }

  const matchesQuery = (entry: SearchEntry) =>
    (!entry.searchOnly || lowerQ !== '')
    && (entry.label.toLowerCase().includes(lowerQ) || !!entry.keywords?.includes(lowerQ));

  // Build ordered dropdown groups:
  // - Empty focus: Recent searches, Quick links, Commands
  // - `>` mode: Commands only
  // - Typed query: Active Pillar first, other Pillars below, Go to / Settings, Commands underneath
  const groups: SearchGroup[] = [];
  if (commandsOnly) {
    const matchedCommands = commandEntries.filter(matchesQuery);
    if (matchedCommands.length) {
      groups.push({ id: 'commands', title: 'Commands', entries: matchedCommands });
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
    const rawPillarGroups: (SearchGroup & { pillar: SearchPillar })[] = [
      { id: 'pillar-mail', title: 'Email', pillar: 'mail', entries: mailEntries },
      { id: 'pillar-notes', title: 'Notes', pillar: 'notes', entries: noteEntries },
      { id: 'pillar-drive', title: 'Drive', pillar: 'drive', entries: driveEntries },
      { id: 'pillar-contacts', title: 'Contacts', pillar: 'contacts', entries: contactEntries },
      { id: 'pillar-calendar', title: 'Calendar', pillar: 'calendar', entries: calendarEntries },
    ];
    for (const group of orderPillarGroups(rawPillarGroups, activePillar)) {
      if (group.entries.length) groups.push(group);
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

  const errorText = [
    driveQ && drive.isError ? (isIndexing(drive.error) ? 'Indexing Drive…' : 'Could not search Drive.') : '',
    notesQ && notes.isError ? (isIndexing(notes.error) ? 'Indexing Notes…' : 'Could not search Notes.') : '',
    contactsQ && contacts.isError ? 'Could not search Contacts.' : '',
    calendarQ && calendar.isError ? 'Could not search Calendar.' : '',
    mailQ && mail.isError ? 'Could not search Email.' : '',
  ].filter(Boolean).join(' ');

  const emptyText = (typedPillar || effectiveScope) && !q ? 'Enter a search term' : 'No matches';

  const closeAndBlur = useCallback(() => {
    setOpen(false);
    setPhoneOpen(false);
    setScope(undefined);
    inputRef.current?.blur();
  }, []);

  const handleSelect = useCallback((entry: SearchEntry | null) => {
    if (!entry) return;
    if (entry.kind === 'recent' && entry.recentQuery) {
      keepOpenOnItemPress.current = true;
      setScope(entry.recentScope);
      setSearch(entry.recentQuery);
      setSettledQuery(entry.recentQuery);
      setOpen(true);
      inputRef.current?.focus();
      return;
    }
    if ((entry.kind === 'result' || entry.id.startsWith('all-')) && q) {
      recordRecentSearch(user.id, term.trim(), scope);
    }
    setSearch('');
    setScope(undefined);
    setOpen(false);
    setPhoneOpen(false);
    inputRef.current?.blur();
    entry.run();
  }, [q, scope, term, user.id]);

  const placeholder = scope
    ? `Search ${SEARCH_PILLAR_LABELS[scope]}…`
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
          setOpen(true);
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
        openOnInputClick
        inputValue={search}
        itemToStringLabel={(entry) => entry.label}
        onInputValueChange={(next, details) => {
          if (details.reason === 'item-press') return;
          setSearch(next);
          if (!open) setOpen(true);
        }}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen && details.reason === 'item-press' && keepOpenOnItemPress.current) {
            keepOpenOnItemPress.current = false;
            details.cancel();
            return;
          }
          if (!nextOpen && details.reason === 'escape-key') {
            if (search !== '') {
              details.cancel();
              setSearch('');
              return;
            }
            closeAndBlur();
            return;
          }
          setOpen(nextOpen);
          if (!nextOpen) {
            setPhoneOpen(false);
          }
        }}
        onValueChange={(entry) => handleSelect(entry)}
      >
        <Combobox.InputGroup ref={fieldRef} className="header-search-field">
          <Search size={15} strokeWidth={1.75} className="header-search-icon" aria-hidden="true" />
          {scope && !typedPillar && !commandsOnly && (
            <button
              type="button"
              className="header-search-scope"
              data-testid="header-search-scope"
              aria-label={`Searching ${SEARCH_PILLAR_LABELS[scope]} only. Search everything instead`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                setScope(undefined);
                inputRef.current?.focus();
              }}
            >
              In: {SEARCH_PILLAR_LABELS[scope]} <X size={12} aria-hidden="true" />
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
              ? `Use ${searchablePillars.map((name) => name + ':').join(', ')} to search one pillar. Type > for commands.`
              : 'Type > for commands.'}
            onFocus={() => setOpen(true)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) {
                if (event.key === 'Enter' || event.key === 'Escape') event.preventBaseUIHandler();
                return;
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                event.preventBaseUIHandler();
                if (search !== '') {
                  setSearch('');
                  setOpen(true);
                  return;
                }
                closeAndBlur();
                return;
              }
              if (event.key === 'Backspace' && scope && search === '') {
                setScope(undefined);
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
                setOpen(true);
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
              <div className="header-search-status" role="status">{errorText}</div>
              {pending && !visible.length && !errorText && (
                <div className="header-search-status">Searching…</div>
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
  const KindIcon = entry.kind === 'command' ? Command : entry.kind === 'recent' ? null : ArrowUpRight;
  return (
    <Combobox.Item value={entry} className="header-search-item">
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
