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

export type CreatePillar = 'mail' | 'drive' | 'notes' | 'calendar' | 'contacts';

/** Stable Navigation Rail order across the Workspace. */
export const createPillarOrder: readonly CreatePillar[] = [
  'mail',
  'drive',
  'notes',
  'calendar',
  'contacts',
];

export type CreateActionId =
  | 'mail.compose'
  | 'drive.upload'
  | 'drive.uploadFolder'
  | 'drive.newFolder'
  | 'notes.newNote'
  | 'notes.newFolder'
  | 'notes.today'
  | 'notes.fromTemplate'
  | 'calendar.newEvent'
  | 'calendar.newCalendar'
  | 'contacts.newContact'
  | 'contacts.newAddressBook';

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
  path: '/mail' | '/drive' | '/notes' | '/calendar' | '/contacts';
  /** Search/autocomplete keywords for `create:` filtering (#485). */
  keywords: readonly string[];
}

export interface CreateActionAvailability {
  disabled?: boolean;
  hidden?: boolean;
  /** Short secondary hint shown in tooltips or menu rows (e.g. Drive destination folder). */
  hint?: string;
}

/** Optional pre-fill payload carried by `create:` (#485) or cross-Pillar triggers. */
export interface CreateActionSeed {
  title?: string;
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
  },
  {
    id: 'drive.uploadFolder',
    pillar: 'drive',
    primary: false,
    label: 'Upload folder',
    path: '/drive',
    keywords: ['drive', 'upload', 'folder', 'directory'],
  },
  {
    id: 'drive.newFolder',
    pillar: 'drive',
    primary: false,
    label: 'New folder',
    path: '/drive',
    keywords: ['drive', 'folder', 'directory'],
  },
  {
    id: 'notes.newNote',
    pillar: 'notes',
    primary: true,
    buttonLabel: 'New note',
    label: 'New note',
    path: '/notes',
    keywords: ['notes', 'note', 'markdown', 'document'],
  },
  {
    id: 'notes.newFolder',
    pillar: 'notes',
    primary: false,
    label: 'New folder',
    path: '/notes',
    keywords: ['notes', 'folder', 'subfolder'],
  },
  {
    id: 'notes.today',
    pillar: 'notes',
    primary: false,
    label: "Today's note",
    path: '/notes',
    keywords: ['notes', 'today', 'daily', 'journal'],
  },
  {
    id: 'notes.fromTemplate',
    pillar: 'notes',
    primary: false,
    label: 'New from template',
    path: '/notes',
    keywords: ['notes', 'template'],
  },
  {
    id: 'calendar.newEvent',
    pillar: 'calendar',
    primary: true,
    buttonLabel: 'New event',
    label: 'New event',
    path: '/calendar',
    keywords: ['calendar', 'event', 'meeting', 'appointment'],
  },
  {
    id: 'calendar.newCalendar',
    pillar: 'calendar',
    primary: false,
    label: 'New calendar',
    path: '/calendar',
    keywords: ['calendar', 'local'],
  },
  {
    id: 'contacts.newContact',
    pillar: 'contacts',
    primary: true,
    buttonLabel: 'New contact',
    label: 'New contact',
    path: '/contacts',
    keywords: ['contacts', 'contact', 'person', 'card'],
  },
  {
    id: 'contacts.newAddressBook',
    pillar: 'contacts',
    primary: false,
    label: 'New address book',
    path: '/contacts',
    keywords: ['contacts', 'address', 'book', 'list'],
  },
];

const actionsById = new Map<CreateActionId, CreateActionDefinition>(
  createActions.map((action) => [action.id, action]),
);

const pillarPathPrefixes: readonly (readonly [string, CreatePillar])[] = [
  ['/mail', 'mail'],
  ['/drive', 'drive'],
  ['/notes', 'notes'],
  ['/calendar', 'calendar'],
  ['/contacts', 'contacts'],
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

// Synchronous handler map owned by the currently mounted Pillar so browser
// user-gesture checks (such as Drive's `<input type="file">.click()`) succeed.
type CreateActionHandler = (seed?: CreateActionSeed) => void;
const activeHandlers = new Map<CreateActionId, CreateActionHandler>();

let nextCreateRequestID = 0;

interface CreateRegistryState {
  /** Monotonic counter incremented when `Ctrl+Alt+N` / `⌘⌥N` opens the + New menu. */
  menuOpenRequest: number;
  /** Per-action disabled/hidden/hint overrides reported by the active Pillar. */
  availabilityByPillar: Partial<Record<CreatePillar, Partial<Record<CreateActionId, CreateActionAvailability>>>>;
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
  setPillarAvailability: (pillar, availability) => set((state) => ({
    availabilityByPillar: { ...state.availabilityByPillar, [pillar]: availability },
  })),
  clearPillarAvailability: (pillar) => set((state) => {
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
  clearPendingCreate: (id) => set((state) => {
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
export function runRegisteredCreateHandler(action: CreateActionId, seed?: CreateActionSeed): boolean {
  const handler = activeHandlers.get(action);
  if (!handler) return false;
  handler(seed);
  return true;
}

/** Merges all Pillar availability maps into one lookup table. */
export function mergeCreateAvailability(
  byPillar: Partial<Record<CreatePillar, Partial<Record<CreateActionId, CreateActionAvailability>>>>,
): Partial<Record<CreateActionId, CreateActionAvailability>> {
  const merged: Partial<Record<CreateActionId, CreateActionAvailability>> = {};
  for (const map of Object.values(byPillar)) {
    if (map) Object.assign(merged, map);
  }
  return merged;
}
