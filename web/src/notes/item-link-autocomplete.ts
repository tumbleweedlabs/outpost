import {
  autocompletion,
  closeCompletion,
  completionStatus,
  pickedCompletion,
  startCompletion,
  type Completion,
  type CompletionSection,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  Facet,
  type EditorState,
  type Extension,
  type StateCommand,
} from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { readRecentItems, type RecentItem } from '../shell/recent-items';
import type { WorkspaceSearchResults } from '../tasks/api/types';
import {
  mapRecentItemsToLinkCandidates,
  mapSearchResultsToLinkCandidates,
  type LinkCandidate,
} from '../tasks/link-picker';
import {
  isPillarDisabledInCapabilities,
  type ItemLinkResolution,
  type WorkspaceCapabilities,
} from './item-link-api';
import {
  formatItemLinkMarkdown,
  formatItemLinkURI,
  parseItemLinkURI,
  type ItemLinkKind,
  type ItemLinkURIParams,
} from './item-link-uri';
import { createItemKindIcon } from './item-links';
import { frontmatterEnd } from './obsidian-syntax';

export const ALL_ITEM_LINK_KINDS: readonly ItemLinkKind[] = [
  'note',
  'file',
  'event',
  'email',
  'contact',
  'task',
];

const KIND_BADGE_LABELS: Record<ItemLinkKind, string> = {
  note: 'Note',
  file: 'Drive',
  event: 'Calendar',
  email: 'Email',
  contact: 'Contact',
  task: 'Task',
};

const RECENT_SECTION: CompletionSection = { name: 'Recently opened', rank: 0 };

const KIND_SECTIONS: Record<ItemLinkKind, CompletionSection> = {
  note: { name: 'Notes', rank: 1 },
  file: { name: 'Drive', rank: 2 },
  event: { name: 'Calendar', rank: 3 },
  email: { name: 'Email', rank: 4 },
  contact: { name: 'Contacts', rank: 5 },
  task: { name: 'Tasks', rank: 6 },
};

const EXCLUDED_COMPLETION_NODES = new Set([
  'FencedCode',
  'CodeBlock',
  'InlineCode',
  'ObsidianComment',
  'Frontmatter',
  'Comment',
  'CommentBlock',
  'URL',
  'ObsidianWikilink',
  'ObsidianEmbed',
]);

const VALID_AT_PRECEDING_RE = /^[\s(\[{"'«‹“‘—–（【「『]$/;
const QUERY_STOP_CHAR_RE = /[\r\n\t[\])<>`{}\\]/;
const WIKILINK_FORBIDDEN_RE = /[\\\x00[\]|#\r\n]/;
const MARKDOWN_EXT_RE = /\.(md|markdown)$/i;
const MAX_QUERY_LENGTH = 60;
const MAX_QUERY_SPACES = 3;
const SEARCH_LIMIT_PER_KIND = 6;

export interface ItemLinkAutocompleteScope {
  userID: string;
  /** Optional current Note/File ID to omit from bare `@` recent items. */
  currentItemID?: string;
  /** Reads cached Workspace capabilities to filter out disabled Pillars. */
  getCapabilities?: () => Pick<WorkspaceCapabilities, 'features'> | undefined;
  /** Reads recent items synchronously (defaults to `readRecentItems(userID)`). */
  getRecentItems?: () => readonly RecentItem[];
  /** Searches across Workspace Pillars via `GET /api/v1/search`. */
  searchItems: (
    params: { q: string; kinds: readonly ItemLinkKind[]; limit: number },
    signal: AbortSignal,
  ) => Promise<WorkspaceSearchResults>;
  /** Resolves a durable canonical URI for Email or Calendar event before inserting. */
  resolveCanonicalURI: (
    params: ItemLinkURIParams,
    signal?: AbortSignal,
  ) => Promise<ItemLinkResolution>;
}

/**
 * Facet enabled on Notes, standalone Drive Markdown, full-pane Scratchpad, and
 * Workbench Scratchpad. Intentionally omitted on Task descriptions (`surface === 'task'`)
 * to preserve ADR-0030's Contacts-only `@` behavior.
 */
export const itemLinkAutocompleteScope = Facet.define<
  ItemLinkAutocompleteScope,
  ItemLinkAutocompleteScope | undefined
>({
  combine: (values) => values[0],
});

interface ItemLinkCompletionMeta {
  kind?: ItemLinkKind;
  badge?: string;
  subtitle?: string;
  isHint?: boolean;
}

interface ItemLinkCompletion extends Completion {
  itemLinkMeta?: ItemLinkCompletionMeta;
}

export interface ItemLinkTriggerMatch {
  from: number;
  to: number;
  query: string;
}

export function enabledItemLinkKinds(
  capabilities: Pick<WorkspaceCapabilities, 'features'> | undefined,
): ItemLinkKind[] {
  return ALL_ITEM_LINK_KINDS.filter((kind) => !isPillarDisabledInCapabilities(capabilities, kind));
}

function hasUnclosedWikilinkBefore(prefix: string): boolean {
  const lastOpen = prefix.lastIndexOf('[[');
  if (lastOpen < 0) return false;
  const lastClose = prefix.lastIndexOf(']]');
  return lastOpen > lastClose;
}

function isInsideExcludedSyntaxNode(state: EditorState, pos: number): boolean {
  if (pos < frontmatterEnd(state)) return true;
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  const left = tree.resolveInner(pos, -1).cursor();
  do {
    if (EXCLUDED_COMPLETION_NODES.has(left.name)) return true;
  } while (left.parent());

  if (pos < state.doc.length) {
    const right = tree.resolveInner(pos, 1).cursor();
    do {
      if (EXCLUDED_COMPLETION_NODES.has(right.name) && right.from < pos && pos < right.to) {
        return true;
      }
    } while (right.parent());
  }
  return false;
}

/**
 * Returns true when `@` placed right after `prefix` sits at a valid boundary:
 * start of line, after whitespace, or after opening punctuation — never
 * mid-word (`alice@example.com`), after `\`, after `@`, inside `[[`, or at a
 * Markdown link destination `](`.
 */
export function isValidAtBoundary(prefix: string): boolean {
  if (prefix.length === 0) return true;
  const prev = prefix[prefix.length - 1]!;
  if (!VALID_AT_PRECEDING_RE.test(prev)) return false;
  if (prefix.endsWith('](')) return false;
  if (prefix.endsWith('[[')) return false;
  if (hasUnclosedWikilinkBefore(prefix)) return false;
  return true;
}

/**
 * Detects an active `@` Item Link trigger ending at `pos` on the current line.
 */
export function findItemLinkTrigger(
  state: EditorState,
  pos: number,
  options: { explicit?: boolean; active?: boolean } = {},
): ItemLinkTriggerMatch | null {
  if (state.readOnly || !state.selection.main.empty) return null;
  if (isInsideExcludedSyntaxNode(state, pos)) return null;

  const line = state.doc.lineAt(pos);
  const linePrefix = state.sliceDoc(line.from, pos);
  const scanStart = Math.max(0, linePrefix.length - MAX_QUERY_LENGTH - 1);

  for (let i = linePrefix.length - 1; i >= scanStart; i--) {
    const ch = linePrefix[i]!;
    if (ch === '@') {
      const beforeAt = linePrefix.slice(0, i);
      if (!isValidAtBoundary(beforeAt)) return null;

      const query = linePrefix.slice(i + 1);
      if (query.length > MAX_QUERY_LENGTH) return null;
      if (/^\s/.test(query)) return null;
      if (/\s{2}/.test(query)) return null;
      if (/[.,;!?]\s/.test(query)) return null;

      const spaces = query.match(/ /g)?.length ?? 0;
      if (spaces > 0) {
        if (spaces > MAX_QUERY_SPACES) return null;
        if (!options.explicit && !options.active) return null;
      }

      const atPos = line.from + i;
      if (isInsideExcludedSyntaxNode(state, atPos)) return null;

      return { from: atPos, to: pos, query };
    }
    if (QUERY_STOP_CHAR_RE.test(ch)) {
      return null;
    }
  }
  return null;
}

function stripSingleMarkdownExt(name: string): string {
  if (!MARKDOWN_EXT_RE.test(name)) return name;
  const stripped = name.replace(MARKDOWN_EXT_RE, '');
  if (MARKDOWN_EXT_RE.test(stripped)) return name;
  return stripped;
}

function notePathSegments(path: string): string[] {
  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return [];
  parts[parts.length - 1] = stripSingleMarkdownExt(parts[parts.length - 1]!);
  return parts;
}

function isValidWikilinkTarget(target: string): boolean {
  if (!target || target.trim() !== target) return false;
  if (WIKILINK_FORBIDDEN_RE.test(target)) return false;
  if (target === '.' || target === '..' || target.startsWith('./') || target.startsWith('../')) {
    return false;
  }
  return true;
}

/**
 * Formats a picked Note candidate as a standard `[[Note]]` wikilink so it
 * preserves native backlinks and automatic rename/move updates. Disambiguates
 * colliding filenames when multiple matching notes share the same basename, and
 * falls back cleanly to an `outpost-item://note/<id>` Markdown link if the note
 * name contains characters forbidden in wikilinks.
 */
export function formatNoteWikilink(
  candidate: Pick<LinkCandidate, 'targetID' | 'title' | 'subtitle'>,
  siblingNotes: readonly Pick<LinkCandidate, 'targetID' | 'title' | 'subtitle'>[] = [],
): string {
  const path = candidate.subtitle?.trim() ?? '';
  const title = candidate.title.trim();

  let target = '';
  let basenameStem = '';

  if (path && MARKDOWN_EXT_RE.test(path)) {
    const segments = notePathSegments(path);
    if (segments.length > 0) {
      basenameStem = segments[segments.length - 1]!;
      const siblingSegments = siblingNotes
        .filter((other) => other.targetID !== candidate.targetID && other.subtitle && MARKDOWN_EXT_RE.test(other.subtitle.trim()))
        .map((other) => notePathSegments(other.subtitle!.trim()));

      target = basenameStem;
      for (let suffixLen = 1; suffixLen <= segments.length; suffixLen++) {
        const suffix = segments.slice(-suffixLen).join('/');
        const folded = suffix.toLowerCase();
        const collides = siblingSegments.some(
          (other) => other.slice(-suffixLen).join('/').toLowerCase() === folded,
        );
        target = suffix;
        if (!collides) break;
      }
    }
  } else if (title) {
    basenameStem = stripSingleMarkdownExt(title);
    target = basenameStem;
  }

  if (isValidWikilinkTarget(target)) {
    if (
      title
      && basenameStem
      && title.toLowerCase() !== basenameStem.toLowerCase()
      && !WIKILINK_FORBIDDEN_RE.test(title)
    ) {
      return `[[${target}|${title}]]`;
    }
    return `[[${target}]]`;
  }

  const fallbackURI = formatItemLinkURI({ kind: 'note', targetID: candidate.targetID });
  return formatItemLinkMarkdown(title || candidate.targetID, fallbackURI);
}

/**
 * Formats a picked Contact, Task, or Drive file candidate into its immediate
 * Markdown link `[Escaped Label](outpost-item://<kind>/<id>)`, using the `T-`
 * ref for Tasks when available.
 */
export function formatImmediateItemLink(candidate: LinkCandidate): string {
  if (candidate.kind === 'task') {
    const targetID = candidate.taskRef?.trim() || candidate.targetID;
    const label = candidate.title.trim() || targetID;
    return formatItemLinkMarkdown(label, formatItemLinkURI({ kind: 'task', targetID }));
  }
  const label = candidate.title.trim() || candidate.targetID;
  const uri = formatItemLinkURI({ kind: candidate.kind, targetID: candidate.targetID });
  return formatItemLinkMarkdown(label, uri);
}

function buildCanonicalResolveParams(candidate: LinkCandidate): ItemLinkURIParams {
  if (candidate.kind === 'event') {
    return {
      kind: 'event',
      targetID: candidate.targetID,
      ...(candidate.recurrenceID ? { recurrenceID: candidate.recurrenceID } : {}),
      ...(candidate.recurrenceID && candidate.date ? { date: candidate.date } : {}),
    };
  }
  return {
    kind: candidate.kind,
    targetID: candidate.targetID,
  };
}

function formatCompletionSubtitle(candidate: LinkCandidate): string | undefined {
  if (candidate.kind === 'task' && candidate.taskRef) {
    const ref = candidate.taskRef.trim();
    const sub = candidate.subtitle?.trim();
    if (!sub) return ref;
    if (sub === ref || sub.startsWith(`${ref} ·`) || sub.startsWith(`${ref} `)) return sub;
    return `${ref} · ${sub}`;
  }
  return candidate.subtitle?.trim() || undefined;
}

function dispatchItemLinkInsertion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
  insert: string,
): void {
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + insert.length },
    annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
    userEvent: 'input.complete',
    scrollIntoView: true,
  });
}

function createItemLinkCompletion(
  candidate: LinkCandidate,
  section: CompletionSection,
  scope: ItemLinkAutocompleteScope,
  siblingNotes: readonly LinkCandidate[],
): ItemLinkCompletion {
  const subtitle = formatCompletionSubtitle(candidate);
  const displayTitle = candidate.title.trim()
    || (candidate.kind === 'email' ? '(No subject)' : candidate.kind === 'event' ? 'Untitled event' : candidate.taskRef || candidate.targetID);

  return {
    label: displayTitle,
    type: `item-${candidate.kind}`,
    section,
    itemLinkMeta: {
      kind: candidate.kind,
      badge: KIND_BADGE_LABELS[candidate.kind],
      subtitle,
    },
    apply(view, completion, from, to) {
      if (view.state.readOnly) {
        closeCompletion(view);
        return;
      }

      if (candidate.kind === 'note') {
        const insert = formatNoteWikilink(candidate, siblingNotes);
        dispatchItemLinkInsertion(view, completion, from, to, insert);
        return;
      }

      if (candidate.kind === 'contact' || candidate.kind === 'task' || candidate.kind === 'file') {
        const insert = formatImmediateItemLink(candidate);
        dispatchItemLinkInsertion(view, completion, from, to, insert);
        return;
      }

      // Email and Calendar events resolve durable canonical URIs (?mid= / ?uid=&occ=&date=)
      // before inserting, guarding against cursor or document drift during the async call.
      const snapshotDoc = view.state.doc;
      const snapshotSelection = view.state.selection.main;
      const params = buildCanonicalResolveParams(candidate);
      const fallbackURI = formatItemLinkURI(params);

      closeCompletion(view);

      void (async () => {
        let finalURI = fallbackURI;
        try {
          const resolved = await scope.resolveCanonicalURI(params);
          if (resolved?.canonical_uri && parseItemLinkURI(resolved.canonical_uri)) {
            finalURI = resolved.canonical_uri;
          }
        } catch {
          finalURI = fallbackURI;
        }

        if (
          !view.dom.isConnected
          || view.state.readOnly
          || view.state.doc !== snapshotDoc
          || !view.state.selection.main.eq(snapshotSelection)
        ) {
          return;
        }

        const insert = formatItemLinkMarkdown(displayTitle, finalURI);
        dispatchItemLinkInsertion(view, completion, from, to, insert);
      })();
    },
  };
}

const EMPTY_RECENT_HINT: ItemLinkCompletion = {
  label: 'Type to search Outpost items…',
  type: 'item-link-hint',
  section: RECENT_SECTION,
  itemLinkMeta: { isHint: true },
  apply(view) {
    closeCompletion(view);
  },
};

export const completeItemLink: CompletionSource = async (context) => {
  const { state, pos } = context;
  const scope = state.facet(itemLinkAutocompleteScope);
  if (!scope) return null;

  const trigger = findItemLinkTrigger(state, pos, {
    explicit: context.explicit,
    active: completionStatus(state) !== null,
  });
  if (!trigger) return null;

  const enabledKinds = enabledItemLinkKinds(scope.getCapabilities?.());
  if (enabledKinds.length === 0) return null;
  const enabledSet = new Set<ItemLinkKind>(enabledKinds);

  const trimmedQuery = trigger.query.trim();

  // Bare `@`: show recent items synchronously without firing a 6-kind search request.
  if (!trimmedQuery) {
    const rawRecent = scope.getRecentItems ? scope.getRecentItems() : readRecentItems(scope.userID);
    const filteredRecent = rawRecent.filter((item) => {
      if (!enabledSet.has(item.kind)) return false;
      if (
        scope.currentItemID
        && (item.kind === 'note' || item.kind === 'file')
        && item.id === scope.currentItemID
      ) {
        return false;
      }
      return true;
    });
    const candidates = mapRecentItemsToLinkCandidates(filteredRecent);
    if (candidates.length === 0) {
      if (!context.explicit) return null;
      return {
        from: trigger.from,
        to: trigger.to,
        filter: false,
        options: [EMPTY_RECENT_HINT],
      };
    }
    const siblingNotes = candidates.filter((candidate) => candidate.kind === 'note');
    const options = candidates.map((candidate) =>
      createItemLinkCompletion(candidate, RECENT_SECTION, scope, siblingNotes),
    );
    return {
      from: trigger.from,
      to: trigger.to,
      filter: false,
      options,
    };
  }

  // Non-empty query: search across all enabled Workspace Pillars via GET /api/v1/search.
  const controller = new AbortController();
  context.addEventListener('abort', () => controller.abort(), { onDocChange: true });

  const results = await scope
    .searchItems({ q: trimmedQuery, kinds: enabledKinds, limit: SEARCH_LIMIT_PER_KIND }, controller.signal)
    .catch(() => undefined);
  if (context.aborted || !results) return null;

  const groups = mapSearchResultsToLinkCandidates(results).filter((group) => enabledSet.has(group.kind));
  const siblingNotes = groups.find((group) => group.kind === 'note')?.items ?? [];
  const options: ItemLinkCompletion[] = [];
  for (const group of groups) {
    const section = KIND_SECTIONS[group.kind];
    for (const candidate of group.items) {
      options.push(createItemLinkCompletion(candidate, section, scope, siblingNotes));
    }
  }

  if (options.length === 0) return null;

  return {
    from: trigger.from,
    to: trigger.to,
    filter: false,
    options,
  };
};

/**
 * Inserts `@` at the cursor (adding a leading space when immediately after a
 * word character so `@` always lands on a valid trigger boundary, and avoiding
 * a duplicate `@@` when the cursor already sits after a bare `@`).
 */
export const insertItemLinkTrigger: StateCommand = ({ state, dispatch }) => {
  if (state.readOnly) return false;
  const range = state.selection.main;
  if (range.empty) {
    const existing = findItemLinkTrigger(state, range.from, { explicit: true, active: true });
    if (existing && existing.query === '') {
      return true;
    }
  }
  const line = state.doc.lineAt(range.from);
  const before = state.sliceDoc(line.from, range.from);
  const insert = isValidAtBoundary(before) ? '@' : ' @';
  dispatch(state.update({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.cursor(range.from + insert.length),
    userEvent: 'input',
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
  }));
  return true;
};

/**
 * Invoked by the Formatting Bar `@` ("Link Outpost item") button: inserts `@`
 * cleanly at the cursor, focuses the editor, and opens the Item Link picker.
 */
export function openItemLinkPicker(view: EditorView): boolean {
  if (view.state.readOnly) return false;
  if (!insertItemLinkTrigger(view)) return false;

  const targetDoc = view.state.doc;
  const targetSelection = view.state.selection.main;

  view.focus();
  startCompletion(view);

  // When triggered from a collapsing overflow menu (Workbench / phone), the
  // menu's teardown focus handoff can momentarily blur the editor on the same
  // tick. Re-open once on the next frame if focus settled and nothing drifted.
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (
        !view.dom.isConnected
        || view.state.readOnly
        || view.state.doc !== targetDoc
        || !view.state.selection.main.eq(targetSelection)
        || completionStatus(view.state) !== null
      ) {
        return;
      }
      view.focus();
      startCompletion(view);
    });
  }

  return true;
}

/**
 * Shared CodeMirror `autocompletion` extension for Notes, Drive Markdown, and
 * Scratchpad that renders Lucide Pillar icons, kind badges, and subtitles for
 * `@` Item Link options while leaving `/`, `[[`, `![[`, and `#` completions
 * visually unchanged.
 */
export function notesAutocompletion(sources: readonly CompletionSource[]): Extension {
  return autocompletion({
    override: sources,
    interactionDelay: 0,
    optionClass(completion) {
      const meta = (completion as ItemLinkCompletion).itemLinkMeta;
      if (!meta) return '';
      return meta.isHint ? 'cm-item-link-option cm-item-link-hint' : 'cm-item-link-option';
    },
    addToOptions: [
      {
        position: 15,
        render(completion, _state, view) {
          const meta = (completion as ItemLinkCompletion).itemLinkMeta;
          if (!meta || !meta.kind || meta.isHint) return null;
          const doc = view.dom.ownerDocument;
          const wrap = doc.createElement('span');
          wrap.className = 'cm-item-link-option-icon';
          wrap.dataset.itemKind = meta.kind;
          wrap.append(createItemKindIcon(doc, meta.kind, 'cm-item-link-option-svg'));
          return wrap;
        },
      },
      {
        position: 65,
        render(completion, _state, view) {
          const meta = (completion as ItemLinkCompletion).itemLinkMeta;
          if (!meta || !meta.badge || meta.isHint) return null;
          const doc = view.dom.ownerDocument;
          const badge = doc.createElement('span');
          badge.className = 'cm-item-link-option-badge';
          badge.dataset.itemKind = meta.kind ?? '';
          badge.textContent = meta.badge;
          return badge;
        },
      },
      {
        position: 85,
        render(completion, _state, view) {
          const meta = (completion as ItemLinkCompletion).itemLinkMeta;
          if (!meta || !meta.subtitle || meta.isHint) return null;
          const doc = view.dom.ownerDocument;
          const sub = doc.createElement('span');
          sub.className = 'cm-item-link-option-sub';
          sub.textContent = meta.subtitle;
          return sub;
        },
      },
    ],
  });
}
