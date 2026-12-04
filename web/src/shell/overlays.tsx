import { skipToken, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { ArrowUpRight, BookOpen, CalendarDays, Command, ContactRound, File, Folder, Mail, Search, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { formatDate, preferredCalendarClock, validateCalendarSearch } from '../calendar/dates';
import { calendarResultLocation, searchCalendarRequest } from '../calendar/search';
import { useHeldDeletes } from '../contacts/held-deletes';
import { searchContactsRequest } from '../contacts/search';
import { searchMailRequest } from '../mail/search';
import { Dialog } from '../components/ui/dialog';
import { isIndexing } from '../drive/listing';
import { HighlightedTextView, searchDriveRequest, type HighlightedText } from '../drive/search';
import { isMarkdownFile, isPathInNoteFolders, useNoteFolders } from '../notes/api';
import { searchNotesRequest } from '../notes/search';
import { shortcutLabel, type ShortcutDefinition } from '../shortcuts/registry';

export interface PaletteEntry {
  id: string;
  label: string;
  kind: 'command' | 'navigation' | 'result';
  icon: LucideIcon;
  binding?: string;
  highlight?: HighlightedText;
  path?: string;
  snippet?: HighlightedText;
  /** Lowercased text matched besides the label, such as a setting's keywords. */
  keywords?: string;
  /** Shown only once the User types, as settings are. */
  searchOnly?: boolean;
  run: () => void;
}

const paletteLimit = 5;

export function CommandPalette({ entries, userID, canSearchDrive, canSearchContacts, canSearchCalendar, canSearchMail, calendarTimezone, scope: openedIn, close }: {
  entries: PaletteEntry[]; userID: string; canSearchDrive: boolean; canSearchContacts: boolean; canSearchCalendar: boolean; canSearchMail: boolean;
  calendarTimezone?: string;
  /** Opened from Mail, it searches Mail until the User removes the scope. */
  scope?: 'mail';
  close: () => void;
}) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState(openedIn === 'mail' && canSearchMail ? openedIn : undefined);
  const [settledQuery, setSettledQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const term = search.trimStart();
  const commandsOnly = term.startsWith('>');
  const canSearch = canSearchDrive || canSearchContacts || canSearchCalendar || canSearchMail;
  const searchablePillars = [
    ...(canSearchMail ? ['mail'] : []),
    ...(canSearchDrive ? ['drive', 'notes'] : []),
    ...(canSearchContacts ? ['contacts'] : []),
    ...(canSearchCalendar ? ['calendar'] : []),
  ];
  const candidate = term.match(/^(mail|drive|notes|contacts|calendar):/i)?.[1]?.toLowerCase();
  const typedPillar = candidate && searchablePillars.includes(candidate) ? candidate : undefined;
  const pillar = typedPillar ?? (commandsOnly ? undefined : scope);
  const q = term.slice(commandsOnly ? 1 : typedPillar ? typedPillar.length + 1 : 0).trim();
  const lowerQ = q.toLowerCase();
  const local = typedPillar || (pillar && q) ? [] : entries.filter(({ label, kind, keywords, searchOnly }) =>
    (!commandsOnly || kind === 'command') && (!searchOnly || lowerQ !== '')
    && (label.toLowerCase().includes(lowerQ) || !!keywords?.includes(lowerQ)));
  const searching = canSearch && !commandsOnly && q !== '';
  const ready = searching && q === settledQuery;
  const driveQ = ready && canSearchDrive && (!pillar || pillar === 'drive') ? q : '';
  const notesQ = ready && canSearchDrive && (!pillar || pillar === 'notes') ? q : '';
  const contactsQ = ready && canSearchContacts && (!pillar || pillar === 'contacts') ? q : '';
  const calendarQ = ready && canSearchCalendar && (!pillar || pillar === 'calendar') ? q : '';
  const mailQ = ready && canSearchMail && (!pillar || pillar === 'mail') ? q : '';
  // Leave room for Drive hits that also appear in the Notes group.
  const driveLimit = notesQ ? paletteLimit * 2 : paletteLimit;

  useEffect(() => {
    if (!searching) return;
    const timer = window.setTimeout(() => setSettledQuery(q), 180);
    return () => window.clearTimeout(timer);
  }, [q, searching]);

  const drive = useQuery({
    queryKey: ['drive', userID, 'search', 'palette', driveQ, driveLimit],
    queryFn: driveQ ? ({ signal }) => searchDriveRequest({ q: driveQ, limit: driveLimit }, signal) : skipToken,
    retry: false,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
  });
  const notes = useQuery({
    queryKey: ['notes', userID, 'search', 'palette', notesQ],
    queryFn: notesQ ? ({ signal }) => searchNotesRequest({ q: notesQ, limit: paletteLimit }, signal) : skipToken,
    retry: false,
    refetchInterval: (query) => isIndexing(query.state.error) ? 1000 : false,
  });
  // A Contact whose delete waits on its Undo toast is already gone.
  const heldContacts = useHeldDeletes();
  const contacts = useQuery({
    queryKey: ['contacts', userID, 'search', 'palette', contactsQ],
    queryFn: contactsQ ? ({ signal }) => searchContactsRequest({ q: contactsQ, limit: paletteLimit }, signal) : skipToken,
    retry: false,
  });
  const calendar = useQuery({
    queryKey: ['calendar', userID, 'search', 'palette', calendarQ],
    queryFn: calendarQ ? ({ signal }) => searchCalendarRequest({ q: calendarQ, limit: paletteLimit }, signal) : skipToken,
    retry: false,
  });
  const mail = useQuery({
    queryKey: ['mail', userID, 'search', 'palette', mailQ],
    queryFn: mailQ ? ({ signal }) => searchMailRequest({
      q: mailQ, limit: paletteLimit, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    }, signal) : skipToken,
    retry: false,
  });
  const driveHits = drive.data?.items ?? [];
  const needsNoteFolders = driveHits.some((hit) => hit.kind === 'file' && !hit.hidden && !hit.in_trash && isMarkdownFile(hit.name));
  const noteFolders = useNoteFolders(userID, needsNoteFolders);
  const driveNotesPending = (!!driveQ && drive.isPending) || (!!notesQ && notes.isPending)
    || (needsNoteFolders && noteFolders.isPending);
  const pending = searching && (!ready || driveNotesPending || (!!contactsQ && contacts.isPending) || (!!calendarQ && calendar.isPending) || (!!mailQ && mail.isPending));
  const noteHits = driveNotesPending ? [] : notes.data?.items ?? [];
  const noteIDs = new Set(noteHits.map((hit) => hit.id));
  const noteEntries: PaletteEntry[] = noteHits.map((hit) => ({
    id: hit.id, label: hit.title, kind: 'result', icon: BookOpen, path: hit.path,
    highlight: hit.title_highlight, snippet: hit.snippet,
    run: () => void navigate({ to: '/notes/$noteId', params: { noteId: hit.id }, search: {} }),
  }));
  const uniqueDriveHits = driveNotesPending ? [] : driveHits.filter((hit) => !noteIDs.has(hit.id)).slice(0, paletteLimit);
  const driveEntries: PaletteEntry[] = uniqueDriveHits.map((hit) => ({
    id: hit.id, label: hit.name, kind: 'result', icon: hit.kind === 'folder' ? Folder : File,
    highlight: hit.name_highlight, path: hit.path, snippet: hit.body_snippet,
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
  if (noteHits.length) noteEntries.push({
    id: 'all-notes', label: 'See all in Notes', kind: 'navigation', icon: Search,
    run: () => void navigate({ to: '/notes', search: { q } }),
  });
  if (!driveNotesPending && driveHits.length) driveEntries.push({
    id: 'all-drive', label: 'See all in Drive', kind: 'navigation', icon: Search,
    run: () => void navigate({ to: '/drive', search: { q } }),
  });
  const contactEntries: PaletteEntry[] = (contacts.data?.items ?? []).filter(({ id }) => !heldContacts.has(id)).map((hit) => ({
    id: hit.id, label: hit.name_highlight.text, kind: 'result', icon: ContactRound, path: hit.address_book,
    highlight: hit.name_highlight, snippet: hit.snippet,
    run: () => void navigate({ to: '/contacts', search: { contact: hit.id } }),
  }));
  if (contactEntries.length) contactEntries.push({
    id: 'all-contacts', label: 'See all in Contacts', kind: 'navigation', icon: Search,
    run: () => void navigate({ to: '/contacts', search: { q, books: 'all' } }),
  });
  const clock = useMemo(() => preferredCalendarClock(calendarTimezone, Intl.DateTimeFormat().resolvedOptions().timeZone), [calendarTimezone]);
  const calendarEntries: PaletteEntry[] = (calendar.data?.items ?? []).map((hit) => {
    const date = clock.project(hit.start).slice(0, 10);
    return {
      id: hit.id + '/' + (hit.recurrence_id ?? ''),
      label: hit.summary_highlight.text || 'Untitled event', kind: 'result', icon: CalendarDays,
      path: hit.calendar + ' · ' + formatDate(date, { dateStyle: 'medium' }),
      highlight: hit.summary_highlight.text ? hit.summary_highlight : undefined, snippet: hit.snippet,
      run: () => void navigate({ to: '/calendar', search: calendarResultLocation(hit, { view: 'agenda', date }) }),
    };
  });
  if (calendarEntries.length) calendarEntries.push({
    id: 'all-calendar', label: 'See all in Calendar', kind: 'navigation', icon: Search,
    run: () => void navigate({
      to: '/calendar', search: (previous) => {
        const { view, date } = validateCalendarSearch(previous);
        return { view, date, q };
      },
    }),
  });
  const mailEntries: PaletteEntry[] = (mail.data?.items ?? []).map((hit) => ({
    id: hit.id, label: hit.subject_highlight.text || '(No subject)', kind: 'result', icon: Mail,
    path: [hit.from?.name || hit.from?.address, hit.folder_name].filter(Boolean).join(' · '),
    highlight: hit.subject_highlight.text ? hit.subject_highlight : undefined, snippet: hit.excerpt,
    run: () => void navigate({ to: '/mail', search: { q, message: hit.id } }),
  }));
  if (mailEntries.length) mailEntries.push({
    id: 'all-mail', label: 'See all in Email', kind: 'navigation', icon: Search,
    run: () => void navigate({ to: '/mail', search: { q } }),
  });
  const groups = [
    { title: 'Email', entries: mailEntries },
    { title: 'Notes', entries: noteEntries },
    { title: 'Drive', entries: driveEntries },
    { title: 'Contacts', entries: contactEntries },
    { title: 'Calendar', entries: calendarEntries },
  ].filter((group) => group.entries.length > 0);
  const visible = [...local, ...groups.flatMap((group) => group.entries)];
  const errorText = [
    driveQ && drive.isError ? (isIndexing(drive.error) ? 'Indexing Drive…' : 'Could not search Drive.') : '',
    notesQ && notes.isError ? (isIndexing(notes.error) ? 'Indexing Notes…' : 'Could not search Notes.') : '',
    contactsQ && contacts.isError ? 'Could not search Contacts.' : '',
    calendarQ && calendar.isError ? 'Could not search Calendar.' : '',
    mailQ && mail.isError ? 'Could not search Email.' : '',
  ].filter(Boolean).join(' ');
  const emptyText = typedPillar && !q ? 'Enter a search term' : 'No matches';

  return (
    <Dialog title="Search and commands" testID="command-palette" close={close} initialFocus={input}>
      <Combobox.Root items={visible} filter={null} inline open autoHighlight
        inputValue={search} onInputValueChange={setSearch}
        itemToStringLabel={(entry: PaletteEntry) => entry.label}
        onValueChange={(entry: PaletteEntry | null) => {
          if (!entry) return;
          close();
          entry.run();
        }}>
        <div className="palette-field">
          <Search size={18} aria-hidden="true" />
          {scope && !typedPillar && !commandsOnly && (
            <button type="button" className="palette-scope" aria-label="Searching Mail only. Search everything instead"
              onClick={() => { setScope(undefined); input.current?.focus(); }}>
              Mail <X size={12} aria-hidden="true" />
            </button>
          )}
          <Combobox.Input ref={input} aria-label="Search and commands" data-testid="command-input" maxLength={1024}
            placeholder={scope ? 'Search mail, or type > for commands' : 'Search or type > for commands'}
            aria-description={canSearch
              ? `Use ${searchablePillars.map((name) => name + ':').join(', ')} to search one pillar. Type > for commands.`
              : 'Type > for commands.'}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventBaseUIHandler();
              // Backspace in an empty field drops the Mail scope.
              if (event.key === 'Backspace' && scope && search === '') setScope(undefined);
            }} />
        </div>
        <div className="palette-empty" role="status">{errorText}</div>
        {pending && !local.length && !errorText && <div className="palette-empty">Searching…</div>}
        <Combobox.Empty className="palette-empty">{!pending && !errorText ? emptyText : null}</Combobox.Empty>
        <Combobox.List className="palette-results">
          {local.map((entry) => <PaletteOption key={entry.id} entry={entry} />)}
          {groups.map((group) => (
            <Combobox.Group key={group.title}>
              <Combobox.GroupLabel className="palette-group-label">{group.title}</Combobox.GroupLabel>
              {group.entries.map((entry) => <PaletteOption key={entry.id} entry={entry} />)}
            </Combobox.Group>
          ))}
        </Combobox.List>
      </Combobox.Root>
    </Dialog>
  );
}

function PaletteOption({ entry }: { entry: PaletteEntry }) {
  const Icon = entry.icon;
  const Kind = entry.kind === 'command' ? Command : ArrowUpRight;
  return (
    <Combobox.Item value={entry} className="palette-item">
      <Icon size={17} aria-hidden="true" />
      <span className="palette-item-text">
        <bdi>{entry.highlight ? <HighlightedTextView value={entry.highlight} /> : entry.label}</bdi>
        {entry.path && <bdi>{entry.path}</bdi>}
        {entry.snippet && <bdi><HighlightedTextView value={entry.snippet} /></bdi>}
      </span>
      {entry.binding ? <kbd>{shortcutLabel(entry.binding)}</kbd> : <Kind size={14} aria-hidden="true" />}
    </Combobox.Item>
  );
}

export function ShortcutGuide({ close, shortcuts }: { close: () => void; shortcuts: readonly ShortcutDefinition[] }) {
  const groups = ['Global', 'Shell', 'Navigation', 'Drive', 'Calendar', 'Contacts'] as const;
  // Keys a focused row handles itself, so they are not in the registry.
  const fixed: Partial<Record<(typeof groups)[number], { label: string; key: string }[]>> = {
    Drive: [
      { label: 'Move between files', key: '↑ ↓ ← →' },
      { label: 'Extend the selection', key: 'Shift+↑ ↓' },
      { label: 'Open the focused item', key: 'Enter' },
      { label: 'Preview the focused file', key: 'Space' },
      { label: 'Select all', key: shortcutLabel('mod+a') },
      { label: 'Rename', key: 'F2' },
      { label: 'Move to Trash', key: 'Delete' },
    ],
    Contacts: [{ label: 'Open the focused contact', key: 'Enter' }],
  };
  return (
    <Dialog title="Keyboard shortcuts" testID="shortcut-guide" close={close}>
      <div className="shortcut-groups">
        {groups.map((scope) => (
          <section key={scope}>
            <h3>{scope}</h3>
            <dl>
              {shortcuts.filter((entry) => entry.scope === scope).map((entry) => (
                <div className="shortcut-row" key={entry.id}>
                  <dt>{entry.label}</dt>
                  <dd><kbd>{shortcutLabel(entry.binding)}</kbd></dd>
                </div>
              ))}
              {fixed[scope]?.map(({ label, key }) => (
                <div className="shortcut-row" key={key}>
                  <dt>{label}</dt>
                  <dd><kbd>{key}</kbd></dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
