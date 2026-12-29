/*
 * Universal Create action catalog, ordering rules, and live Pillar bridge.
 *
 * Shared by:
 * - HeaderNew (the Workspace Header Split + New button and chevron menu)
 * - Global `c` (default active-Pillar create) and `Ctrl+Alt+N` / `⌘⌥N` (open menu)
 * - Unified Search `create:` operator (#485), which reuses `orderedCreateActions`
 *   and `requestCreateAction` so labels, ordering, and triggers stay identical
 * - Cross-Pillar draft preservation (#486), since unfocused-Pillar creation
 *   navigates through TanStack Router before running the target Pillar's handler
 */
import { create } from 'zustand';

export type CreatePillar = 'mail' | 'calendar' | 'contacts' | 'tasks' | 'drive' | 'notes';

/** Stable Navigation Rail order across the Workspace. */
export const createPillarOrder: readonly CreatePillar[] = [
  'mail',
  'calendar',
  'contacts',
  'tasks',
  'drive',
  'notes',
];

export const CREATE_PILLAR_LABELS: Record<CreatePillar, string> = {
  mail: 'Email',
  calendar: 'Calendar',
  contacts: 'Contacts',
  tasks: 'Tasks',
  drive: 'Drive',
  notes: 'Notes',
};

export type CreateActionId =
  | 'mail.compose'
  | 'mail.meetingInvite'
  | 'calendar.newEvent'
  | 'calendar.newCalendar'
  | 'contacts.newContact'
  | 'contacts.newAddressBook'
  | 'tasks.newTask'
  | 'drive.upload'
  | 'drive.uploadFolder'
  | 'drive.newFolder'
  | 'notes.newNote'
  | 'notes.newFolder'
  | 'notes.fromTemplate';

export interface CreateActionDefinition {
  id: CreateActionId;
  pillar: CreatePillar;
  /** True for the single default create action representing this Pillar. */
  primary: boolean;
  /** Accessible name and desktop label on the left half of Split + New (primary actions only). */
  buttonLabel?: string;
  /** Label shown in the + New chevron menu and `create:` autocomplete. */
  label: string;
  /** Tooltip label on the left half of Split + New when different from `buttonLabel`. */
  tooltipLabel?: string;
  /** Route path for this Pillar (used when triggering creation from another Pillar). */
  path: '/mail' | '/calendar' | '/contacts' | '/tasks' | '/drive' | '/notes';
  /** Search/autocomplete keywords for `create:` filtering (#485). */
  keywords: readonly string[];
  /** Exact shorthand tokens that directly identify this action in `create:<token>`. */
  primaryTokens: readonly string[];
  /** Multi-word phrases (beyond `label`) accepted before trailing title text in `create:`. */
  multiWordAliases?: readonly string[];
  /** Human label for trailing pre-fill text (e.g. Subject, Title, Name); omitted when the action takes no title. */
  seedLabel?: string;
}

export interface CreateActionAvailability {
  disabled?: boolean;
  hidden?: boolean;
  /** Short secondary hint shown in tooltips or menu rows (e.g. Drive destination folder). */
  hint?: string;
}

/** Private Outpost-only email reference carried from Mail "Add to calendar". */
export interface LinkedEmailSeed {
  message_id: string;
  subject: string;
  sender?: string;
  sent_at?: string;
}

/** Optional pre-fill payload carried by `create:` (#485) or cross-Pillar triggers. */
export interface CreateActionSeed {
  title?: string;
  description?: string;
  linkedEmail?: LinkedEmailSeed;
  start?: string;
  end?: string;
  allDay?: boolean;
  timezone?: string;
  url?: string;
  location?: string;
  /** Subject-inferred place suggestion presented as an opt-in chip when location is empty. */
  locationSuggestion?: string;
  inferred?: boolean;
}

export interface ParsedCreateQuery {
  /** Exact slice after `create:` with leading whitespace removed. */
  rest: string;
  /** Action token or phrase used to filter `orderedCreateActions`. */
  actionQuery: string;
  /** Pre-fill title/name/subject extracted from trailing text (empty when none). */
  title: string;
}

export interface MatchedCreateActions {
  parsed: ParsedCreateQuery;
  actions: CreateActionDefinition[];
}

export interface PendingCreateRequest {
  id: number;
  action: CreateActionId;
  seed?: CreateActionSeed;
}

export const createActions: readonly CreateActionDefinition[] = [
  {
    id: 'mail.compose',
    pillar: 'mail',
    primary: true,
    buttonLabel: 'Compose',
    label: 'Compose',
    path: '/mail',
    keywords: ['mail', 'email', 'compose', 'message', 'write'],
    primaryTokens: ['compose', 'email', 'mail', 'message'],
    seedLabel: 'Subject',
  },
  {
    id: 'mail.meetingInvite',
    pillar: 'mail',
    primary: false,
    label: 'Meeting invite',
    path: '/mail',
    keywords: ['mail', 'email', 'meeting', 'invite', 'invitation', 'calendar'],
    primaryTokens: ['invite', 'invitation'],
    multiWordAliases: ['meeting invite'],
    seedLabel: 'Subject',
  },
  {
    id: 'drive.upload',
    pillar: 'drive',
    primary: true,
    buttonLabel: 'Upload',
    label: 'Upload files',
    tooltipLabel: 'Upload files',
    path: '/drive',
    keywords: ['drive', 'upload', 'file', 'files'],
    primaryTokens: ['upload', 'file', 'files'],
    multiWordAliases: ['upload file'],
  },
  {
    id: 'drive.uploadFolder',
    pillar: 'drive',
    primary: false,
    label: 'Upload folder',
    path: '/drive',
    keywords: ['drive', 'upload', 'folder', 'directory'],
    primaryTokens: ['upload-folder'],
  },
  {
    id: 'drive.newFolder',
    pillar: 'drive',
    primary: false,
    label: 'New folder',
    path: '/drive',
    keywords: ['drive', 'folder', 'directory'],
    primaryTokens: ['folder', 'directory', 'dir'],
    seedLabel: 'Name',
  },
  {
    id: 'notes.newNote',
    pillar: 'notes',
    primary: true,
    buttonLabel: 'New note',
    label: 'New note',
    path: '/notes',
    keywords: ['notes', 'note', 'markdown', 'document'],
    primaryTokens: ['note', 'notes'],
    seedLabel: 'Title',
  },
  {
    id: 'notes.newFolder',
    pillar: 'notes',
    primary: false,
    label: 'New folder',
    path: '/notes',
    keywords: ['notes', 'folder', 'subfolder'],
    primaryTokens: ['folder', 'subfolder'],
    seedLabel: 'Name',
  },
  {
    id: 'notes.fromTemplate',
    pillar: 'notes',
    primary: false,
    label: 'New from template',
    path: '/notes',
    keywords: ['notes', 'template'],
    primaryTokens: ['template'],
    multiWordAliases: ['from template'],
  },
  {
    id: 'calendar.newEvent',
    pillar: 'calendar',
    primary: true,
    buttonLabel: 'New event',
    label: 'New event',
    path: '/calendar',
    keywords: ['calendar', 'event', 'meeting', 'appointment'],
    primaryTokens: ['event', 'meeting', 'appointment'],
    seedLabel: 'Title',
  },
  {
    id: 'calendar.newCalendar',
    pillar: 'calendar',
    primary: false,
    label: 'New calendar',
    path: '/calendar',
    keywords: ['calendar', 'local'],
    primaryTokens: ['calendar'],
    seedLabel: 'Name',
  },
  {
    id: 'contacts.newContact',
    pillar: 'contacts',
    primary: true,
    buttonLabel: 'New contact',
    label: 'New contact',
    path: '/contacts',
    keywords: ['contacts', 'contact', 'person', 'card'],
    primaryTokens: ['contact', 'contacts', 'person', 'card'],
    seedLabel: 'Name',
  },
  {
    id: 'contacts.newAddressBook',
    pillar: 'contacts',
    primary: false,
    label: 'New address book',
    path: '/contacts',
    keywords: ['contacts', 'address', 'book', 'addressbook', 'address-book', 'list'],
    primaryTokens: ['addressbook', 'address-book', 'book'],
    multiWordAliases: ['address book'],
    seedLabel: 'Name',
  },
  {
    id: 'tasks.newTask',
    pillar: 'tasks',
    primary: true,
    buttonLabel: 'New task',
    label: 'New task',
    path: '/tasks',
    keywords: ['tasks', 'task', 'todo', 'to-do'],
    primaryTokens: ['task', 'tasks', 'todo'],
    seedLabel: 'Title',
  },
];

const actionsById = new Map<CreateActionId, CreateActionDefinition>(
  createActions.map((action) => [action.id, action]),
);

const pillarPathPrefixes: readonly (readonly [string, CreatePillar])[] = [
  ['/mail', 'mail'],
  ['/calendar', 'calendar'],
  ['/contacts', 'contacts'],
  ['/tasks', 'tasks'],
  ['/drive', 'drive'],
  ['/notes', 'notes'],
];

export function createPillarForPath(pathname: string): CreatePillar | null {
  for (const [prefix, pillar] of pillarPathPrefixes) {
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return pillar;
  }
  return null;
}

export function createActionById(id: CreateActionId): CreateActionDefinition {
  return actionsById.get(id)!;
}

export function primaryCreateAction(pillar: CreatePillar): CreateActionDefinition {
  return createActions.find((action) => action.pillar === pillar && action.primary)!;
}

export interface CreateMenuSections {
  /** All visible create actions for the active Pillar (empty outside a Pillar). */
  active: CreateActionDefinition[];
  /** One primary create action per unfocused Pillar in stable Navigation Rail order. */
  other: CreateActionDefinition[];
}

/**
 * Splits Universal Create actions into the active Pillar's full list on top
 * and one primary create action for each unfocused Pillar below, ordered to
 * match the Navigation Rail.
 */
export function getCreateMenuSections(
  activePillar: CreatePillar | null,
  availability?: Partial<Record<CreateActionId, CreateActionAvailability>>,
): CreateMenuSections {
  const isVisible = (action: CreateActionDefinition) => !availability?.[action.id]?.hidden;
  const active = activePillar
    ? createActions.filter((action) => action.pillar === activePillar && isVisible(action))
    : [];
  const other = createPillarOrder
    .filter((pillar) => pillar !== activePillar)
    .map((pillar) => primaryCreateAction(pillar))
    .filter(isVisible);
  return { active, other };
}

/**
 * Flat active-Pillar-first list of create actions, matching the exact order
 * shown in the + New menu (used by `create:` autocomplete in #485).
 */
export function orderedCreateActions(
  activePillar: CreatePillar | null,
  availability?: Partial<Record<CreateActionId, CreateActionAvailability>>,
): CreateActionDefinition[] {
  const { active, other } = getCreateMenuSections(activePillar, availability);
  return [...active, ...other];
}

const CREATE_PREFIX_RE = /^create:/i;
const SINGLE_QUOTED_RE = /^"([^"]*)"$/;

/**
 * True strictly when `raw` starts with `create:` at position 0 (ignoring
 * leading whitespace, case-insensitive). Mid-query `create:` is never a command.
 */
export function isCreateQuery(raw: string): boolean {
  return CREATE_PREFIX_RE.test(raw.trimStart());
}

function multiWordPhrasesFor(candidates: readonly CreateActionDefinition[]): string[] {
  const seen = new Set<string>();
  for (const action of candidates) {
    const label = action.label.toLowerCase();
    if (label.includes(' ')) seen.add(label);
    for (const alias of action.multiWordAliases ?? []) {
      const lower = alias.toLowerCase();
      if (lower.includes(' ')) seen.add(lower);
    }
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

function normalizeCreateTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (!trimmed) return '';
  const quoted = trimmed.match(SINGLE_QUOTED_RE);
  if (quoted) return quoted[1]!.trim();
  return trimmed;
}

/**
 * Parses a position-0 `create:` command into its action filter query and
 * optional trailing title/name/subject text. Returns `null` when `raw` does
 * not start with `create:` at position 0.
 */
export function parseCreateQuery(
  raw: string,
  candidates: readonly CreateActionDefinition[] = createActions,
): ParsedCreateQuery | null {
  const term = raw.trimStart();
  if (!CREATE_PREFIX_RE.test(term)) return null;

  const rest = term.slice(7).trimStart();
  if (!rest) return { rest: '', actionQuery: '', title: '' };

  const lowerRest = rest.toLowerCase();
  const trimmedLower = lowerRest.trimEnd();
  const phrases = multiWordPhrasesFor(candidates);

  // If the entire typed text is still a prefix of a multi-word action label or
  // alias (e.g. `create:new f`, `create:new address`), keep filtering actions
  // instead of misreading the second word as a pre-fill title.
  if (trimmedLower && phrases.some((phrase) => phrase.startsWith(trimmedLower))) {
    return { rest, actionQuery: rest.trimEnd(), title: '' };
  }

  // If the input begins with a full multi-word label or alias followed by
  // whitespace (e.g. `create:new note Q3 roadmap`, `create:address book Team`),
  // split right after that phrase so the remainder becomes the title.
  for (const phrase of phrases) {
    if (lowerRest.startsWith(phrase)) {
      const boundary = rest[phrase.length];
      if (boundary === undefined) {
        return { rest, actionQuery: rest, title: '' };
      }
      if (/\s/.test(boundary)) {
        return {
          rest,
          actionQuery: rest.slice(0, phrase.length),
          title: normalizeCreateTitle(rest.slice(phrase.length)),
        };
      }
    }
  }

  // Standard single-token form: `create:<token> [trailing title]`.
  const wsIndex = rest.search(/\s/);
  if (wsIndex < 0) {
    return { rest, actionQuery: rest, title: '' };
  }
  return {
    rest,
    actionQuery: rest.slice(0, wsIndex),
    title: normalizeCreateTitle(rest.slice(wsIndex)),
  };
}

function createActionMatchTier(action: CreateActionDefinition, query: string): number | null {
  const label = action.label.toLowerCase();
  const labelWithoutNew = label.startsWith('new ') ? label.slice(4) : label;
  const aliases = (action.multiWordAliases ?? []).map((a) => a.toLowerCase());

  if (
    label === query ||
    labelWithoutNew === query ||
    action.primaryTokens.includes(query) ||
    aliases.includes(query)
  ) {
    return 0;
  }
  if (action.keywords.includes(query)) {
    return 1;
  }
  if (
    label.startsWith(query) ||
    labelWithoutNew.startsWith(query) ||
    aliases.some((a) => a.startsWith(query)) ||
    action.primaryTokens.some((token) => token.startsWith(query)) ||
    action.keywords.some((keyword) => keyword.startsWith(query))
  ) {
    return 2;
  }
  if (
    label.includes(query) ||
    aliases.some((a) => a.includes(query)) ||
    action.keywords.some((keyword) => keyword.includes(query))
  ) {
    return 3;
  }
  return null;
}

/**
 * Matches a position-0 `create:` input against the exact active-Pillar-first
 * list shown in Split + New (`orderedCreateActions`), preserving active-Pillar-first
 * order within each match tier.
 */
export function matchCreateActions(
  raw: string,
  activePillar: CreatePillar | null,
  availability?: Partial<Record<CreateActionId, CreateActionAvailability>>,
): MatchedCreateActions | null {
  const candidates = orderedCreateActions(activePillar, availability);
  const parsed = parseCreateQuery(raw, candidates);
  if (!parsed) return null;

  const query = parsed.actionQuery.trim().toLowerCase();
  if (!query) {
    return { parsed, actions: candidates };
  }

  const scored: { action: CreateActionDefinition; tier: number; index: number }[] = [];
  for (let index = 0; index < candidates.length; index++) {
    const action = candidates[index]!;
    const tier = createActionMatchTier(action, query);
    if (tier !== null) scored.push({ action, tier, index });
  }
  scored.sort((a, b) => a.tier - b.tier || a.index - b.index);
  return { parsed, actions: scored.map((item) => item.action) };
}

// Synchronous handler map owned by the currently mounted Pillar so browser
// user-gesture checks (such as Drive's `<input type="file">.click()`) succeed.
type CreateActionHandler = (seed?: CreateActionSeed) => void;
const activeHandlers = new Map<CreateActionId, CreateActionHandler>();

let nextCreateRequestID = 0;

interface CreateRegistryState {
  /** Monotonic counter incremented when `Ctrl+Alt+N` / `⌘⌥N` opens the + New menu. */
  menuOpenRequest: number;
  /** Per-action disabled/hidden/hint overrides reported by the active Pillar. */
  availabilityByPillar: Partial<
    Record<CreatePillar, Partial<Record<CreateActionId, CreateActionAvailability>>>
  >;
  /** Cross-Pillar create action waiting for the target Pillar to mount and consume it. */
  pendingRequest: PendingCreateRequest | null;
  openCreateMenu: () => void;
  setPillarAvailability: (
    pillar: CreatePillar,
    availability: Partial<Record<CreateActionId, CreateActionAvailability>>,
  ) => void;
  clearPillarAvailability: (pillar: CreatePillar) => void;
  queuePendingCreate: (action: CreateActionId, seed?: CreateActionSeed) => number;
  clearPendingCreate: (id?: number) => void;
}

export const useCreateRegistry = create<CreateRegistryState>((set) => ({
  menuOpenRequest: 0,
  availabilityByPillar: {},
  pendingRequest: null,
  openCreateMenu: () => set((state) => ({ menuOpenRequest: state.menuOpenRequest + 1 })),
  setPillarAvailability: (pillar, availability) =>
    set((state) => ({
      availabilityByPillar: { ...state.availabilityByPillar, [pillar]: availability },
    })),
  clearPillarAvailability: (pillar) =>
    set((state) => {
      if (!(pillar in state.availabilityByPillar)) return state;
      const next = { ...state.availabilityByPillar };
      delete next[pillar];
      return { availabilityByPillar: next };
    }),
  queuePendingCreate: (action, seed) => {
    const id = ++nextCreateRequestID;
    set({ pendingRequest: { id, action, seed } });
    return id;
  },
  clearPendingCreate: (id) =>
    set((state) => {
      if (!state.pendingRequest) return state;
      if (id !== undefined && state.pendingRequest.id !== id) return state;
      return { pendingRequest: null };
    }),
}));

/**
 * Registers synchronous handlers for the mounted Pillar's create actions.
 * Returns a cleanup function that removes only the handlers it installed.
 */
export function registerCreateHandlers(
  handlers: Partial<Record<CreateActionId, CreateActionHandler>>,
): () => void {
  const entries = Object.entries(handlers) as [CreateActionId, CreateActionHandler | undefined][];
  for (const [id, fn] of entries) {
    if (fn) activeHandlers.set(id, fn);
  }
  return () => {
    for (const [id, fn] of entries) {
      if (fn && activeHandlers.get(id) === fn) activeHandlers.delete(id);
    }
  };
}

/**
 * Runs a create action synchronously if the owning Pillar is currently mounted
 * and registered a handler for it. Returns true if handled synchronously.
 */
export function runRegisteredCreateHandler(
  action: CreateActionId,
  seed?: CreateActionSeed,
): boolean {
  const handler = activeHandlers.get(action);
  if (!handler) return false;
  handler(seed);
  return true;
}

/** Merges all Pillar availability maps into one lookup table. */
export function mergeCreateAvailability(
  byPillar: Partial<
    Record<CreatePillar, Partial<Record<CreateActionId, CreateActionAvailability>>>
  >,
): Partial<Record<CreateActionId, CreateActionAvailability>> {
  const merged: Partial<Record<CreateActionId, CreateActionAvailability>> = {};
  for (const map of Object.values(byPillar)) {
    if (map) Object.assign(merged, map);
  }
  return merged;
}
