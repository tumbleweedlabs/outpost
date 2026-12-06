import { useQuery } from '@tanstack/react-query';
import { Calendar, ContactRound, Hash, Hourglass, Link2, Plus, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { TimeFormat } from '../calendar/dates';
import { searchContactsRequest } from '../contacts/search';
import { useRecentItems } from '../shell/recent-items';
import {
  formatDueDate,
  formatTaskTime,
  searchWorkspaceLinks,
  toTaskLinkInputs,
  toTaskWaitingOnInputs,
  useSharedTags,
  type CreateTaskInput,
  type SharedTag,
  type TaskLinkInput,
  type TaskLinkKind,
  type TaskWaitingOnInput,
  type TaskWaitingOnKind,
} from './api';
import {
  linkKey,
  mapRecentItemsToLinkCandidates,
  mapSearchResultsToLinkCandidates,
  TaskLinkIcon,
  type LinkCandidate,
} from './link-picker';
import {
  applyHashSuggestion,
  applyMentionSuggestion,
  applyWikiLinkSuggestion,
  findActiveHashTrigger,
  findActiveMentionTrigger,
  findActiveWikiLinkTrigger,
  normalizeTag,
  parseQuickAddInput,
  removeQuickAddChips,
  type QuickAddKnownContact,
  type QuickAddParsedChip,
  type QuickAddParserExtension,
} from './quick-add-parser';

export interface TaskQuickAddPrefillLink {
  kind: TaskLinkKind;
  targetID: string;
  title: string;
}

export interface TaskQuickAddPrefillWaitingOn {
  kind: TaskWaitingOnKind;
  targetID: string;
  label: string;
}

/**
 * Selectable choice inside an interactive extra chip (e.g. "Shows" lead time).
 */
export interface TaskQuickAddExtraChipOption {
  value: string;
  label: string;
  createExtras?: Partial<CreateTaskInput>;
}

/**
 * Extension chip slot for #602 (event/birthday-following "Shows" lead-time chip
 * or other contextual quick-add chips).
 */
export interface TaskQuickAddExtraChip {
  id: string;
  label: string;
  ariaLabel?: string;
  removable?: boolean;
  /** Optional selectable choices rendered inline inside the chip (e.g. "Shows" lead time). */
  options?: readonly TaskQuickAddExtraChipOption[];
  defaultOptionValue?: string;
  /** Optional CreateTaskInput fields contributed only while this chip remains active. */
  createExtras?: Partial<CreateTaskInput>;
  /** Optional keys to omit from `prefill.createExtras` when this chip is removed. */
  omitCreateExtras?: readonly (keyof CreateTaskInput)[];
  /** Optional callback fired when the user removes this chip. */
  onRemove?: () => void;
  render?: () => ReactNode;
}

export function resolveQuickAddCreateExtras(
  prefill: Pick<TaskQuickAddPrefill, 'extraChips' | 'createExtras'> | null | undefined,
  dismissedExtraChipIDs: readonly string[],
  selectedExtraChipOptions?: Readonly<Record<string, string>>,
): Partial<CreateTaskInput> | undefined {
  if (!prefill) return undefined;
  const dismissed = new Set(dismissedExtraChipIDs);
  const omitted = new Set<keyof CreateTaskInput>();
  const chipContributions: Partial<CreateTaskInput> = {};

  for (const chip of prefill.extraChips ?? []) {
    if (dismissed.has(chip.id)) {
      for (const key of chip.omitCreateExtras ?? []) {
        omitted.add(key);
      }
      continue;
    }
    if (chip.createExtras) {
      Object.assign(chipContributions, chip.createExtras);
    }
    if (chip.options?.length) {
      const selectedVal =
        selectedExtraChipOptions?.[chip.id] ?? chip.defaultOptionValue ?? chip.options[0]!.value;
      const matched = chip.options.find((opt) => opt.value === selectedVal) ?? chip.options[0]!;
      if (matched.createExtras) {
        Object.assign(chipContributions, matched.createExtras);
      }
    }
  }

  const merged: Record<string, unknown> = {};
  if (prefill.createExtras) {
    for (const [key, val] of Object.entries(prefill.createExtras)) {
      if (!omitted.has(key as keyof CreateTaskInput)) {
        merged[key] = val;
      }
    }
  }
  for (const [key, val] of Object.entries(chipContributions)) {
    if (!omitted.has(key as keyof CreateTaskInput)) {
      merged[key] = val;
    }
  }

  return Object.keys(merged).length > 0 ? (merged as Partial<CreateTaskInput>) : undefined;
}

export interface TaskQuickAddPrefill {
  title?: string;
  links?: readonly TaskQuickAddPrefillLink[];
  waitingOn?: readonly TaskQuickAddPrefillWaitingOn[];
  dueDate?: string;
  dueTime?: string;
  extraChips?: readonly TaskQuickAddExtraChip[];
  createExtras?: Partial<CreateTaskInput>;
}

export interface QuickAddSubmitPayload {
  title: string;
  tags: string[];
  dueDate?: string;
  dueTime?: string;
  contacts: string[];
  links: string[];
  resolvedLinks: TaskLinkInput[];
  waitingOn: TaskWaitingOnInput[];
  createExtras?: Partial<CreateTaskInput>;
  raw: string;
}

export interface TaskQuickAddProps {
  userID: string;
  today: string;
  timeFormat?: TimeFormat;
  placeholder: string;
  ariaLabel: string;
  initialValue?: string;
  prefill?: TaskQuickAddPrefill | null;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  testID?: string;
  className?: string;
  extensions?: QuickAddParserExtension;
  onSubmit: (payload: QuickAddSubmitPayload) => Promise<boolean>;
  onPrefillConsumed?: () => void;
  onClose?: () => void;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips the leading `@` from prefilled Waiting On contact mentions such as
 * `"Waiting on @Dana Whitfield"` so the saved task title stays readable
 * (`"Waiting on Dana Whitfield"`) while the structured Contact blocker carries
 * the Waiting On link.
 */
export function cleanPrefilledWaitingTitle(
  title: string,
  waitingContacts: readonly Pick<TaskQuickAddPrefillWaitingOn, 'kind' | 'label'>[],
): string {
  let out = title;
  for (const item of waitingContacts) {
    if (item.kind !== 'contact') continue;
    const label = item.label.trim();
    if (!label) continue;
    const re = new RegExp(`(^|\\s)@(${escapeRegExp(label)})(?=$|\\s|[,.;:!?])`, 'gi');
    out = out.replace(re, '$1$2');
  }
  return out.replace(/\s+/g, ' ').trim();
}

function prefilledWaitingMentionRanges(
  rawValue: string,
  waitingContacts: readonly Pick<TaskQuickAddPrefillWaitingOn, 'kind' | 'label'>[],
): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  for (const item of waitingContacts) {
    if (item.kind !== 'contact') continue;
    const label = item.label.trim();
    if (!label) continue;
    const re = new RegExp(`(^|\\s)(@${escapeRegExp(label)})(?=$|\\s|[,.;:!?])`, 'gi');
    for (const m of rawValue.matchAll(re)) {
      const start = (m.index ?? 0) + m[1]!.length;
      const end = start + m[2]!.length;
      ranges.push({ start, end });
    }
  }
  return ranges;
}

interface TagSuggestionOption {
  kind: 'tag';
  key: string;
  path: string;
  count?: number;
  isCreate?: boolean;
}

interface ContactSuggestionOption {
  kind: 'contact';
  key: string;
  id: string;
  name: string;
  subtitle?: string;
}

interface LinkSuggestionOption {
  kind: 'link';
  key: string;
  candidate: LinkCandidate;
  displayTitle: string;
}

type QuickAddSuggestion = TagSuggestionOption | ContactSuggestionOption | LinkSuggestionOption;

interface PickedLinkEntry {
  kind: TaskLinkKind;
  targetId: string;
  label: string;
}

const WIKI_LINK_KINDS: readonly TaskLinkKind[] = ['note', 'task', 'file', 'event', 'email', 'contact'];
const WIKI_LINK_ORDER: Record<TaskLinkKind, number> = {
  note: 0,
  task: 1,
  file: 2,
  event: 3,
  email: 4,
  contact: 5,
};

function buildTagSuggestions(
  prefix: string,
  items: readonly SharedTag[],
): TagSuggestionOption[] {
  const options: TagSuggestionOption[] = items.map((item) => ({
    kind: 'tag',
    key: `tag:${item.path}`,
    path: item.path,
    count: item.count,
  }));
  const normalized = normalizeTag(prefix);
  if (normalized && !items.some((item) => item.path === normalized)) {
    options.push({
      kind: 'tag',
      key: `create:${normalized}`,
      path: normalized,
      isCreate: true,
    });
  }
  return options;
}

function formatLinkDisplayTitle(candidate: LinkCandidate): string {
  if (candidate.kind === 'task' && candidate.taskRef) {
    return `${candidate.taskRef} ${candidate.title}`;
  }
  return candidate.title;
}

/**
 * Reusable quick-add input for Board Columns, Inbox, and the Floating Task List (#595, #596).
 * Parses `#tag` (with live `GET /api/v1/tags` autocomplete), `@contact` (existing Contacts only),
 * `[[link]]` (cross-Pillar search + recent items), and natural dates/times, rendering removable
 * live preview chips and rejecting token-only input cleanly.
 */
export function TaskQuickAdd({
  userID,
  today,
  timeFormat = '12h',
  placeholder,
  ariaLabel,
  initialValue = '',
  prefill = null,
  autoFocus = true,
  inputRef,
  testID = 'tasks-quick-add-input',
  className,
  extensions,
  onSubmit,
  onPrefillConsumed,
  onClose,
}: TaskQuickAddProps) {
  const effectiveInitialValue = prefill?.title ?? initialValue;
  const localRef = useRef<HTMLInputElement>(null);
  const effectiveRef = inputRef ?? localRef;
  const pendingSelectionRef = useRef<number | null>(null);
  const submitAbortRef = useRef<AbortController | null>(null);
  const listboxID = useId();

  useEffect(() => () => {
    submitAbortRef.current?.abort();
  }, []);
  const [value, setValue] = useState(effectiveInitialValue);
  const [caret, setCaret] = useState(effectiveInitialValue.length);
  const [submitting, setSubmitting] = useState(false);
  const [focused, setFocused] = useState(autoFocus);
  const [hasTyped, setHasTyped] = useState(!effectiveInitialValue);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [tokenOnlyNotice, setTokenOnlyNotice] = useState(false);
  const [pickedContacts, setPickedContacts] = useState<QuickAddKnownContact[]>([]);
  const [pickedLinks, setPickedLinks] = useState<PickedLinkEntry[]>([]);
  const [prefilledLinks, setPrefilledLinks] = useState<TaskQuickAddPrefillLink[]>(() =>
    prefill?.links ? [...prefill.links] : [],
  );
  const [prefilledWaitingOn, setPrefilledWaitingOn] = useState<TaskQuickAddPrefillWaitingOn[]>(() =>
    prefill?.waitingOn ? [...prefill.waitingOn] : [],
  );
  const [prefilledDue, setPrefilledDue] = useState<{ dueDate: string; dueTime?: string } | null>(() =>
    prefill?.dueDate ? { dueDate: prefill.dueDate, dueTime: prefill.dueTime } : null,
  );
  const [dismissedExtraChipIDs, setDismissedExtraChipIDs] = useState<string[]>([]);
  const [selectedExtraChipOptions, setSelectedExtraChipOptions] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const chip of prefill?.extraChips ?? []) {
      if (chip.options?.length) {
        init[chip.id] = chip.defaultOptionValue ?? chip.options[0]!.value;
      }
    }
    return init;
  });

  useEffect(() => {
    const nextInitial = prefill?.title ?? initialValue;
    setValue(nextInitial);
    setCaret(nextInitial.length);
    setHasTyped(!nextInitial);
    setTokenOnlyNotice(false);
    setDismissedKey(null);
    setPickedContacts([]);
    setPickedLinks([]);
    setPrefilledLinks(prefill?.links ? [...prefill.links] : []);
    setPrefilledWaitingOn(prefill?.waitingOn ? [...prefill.waitingOn] : []);
    setPrefilledDue(prefill?.dueDate ? { dueDate: prefill.dueDate, dueTime: prefill.dueTime } : null);
    setDismissedExtraChipIDs([]);
    const nextOpts: Record<string, string> = {};
    for (const chip of prefill?.extraChips ?? []) {
      if (chip.options?.length) {
        nextOpts[chip.id] = chip.defaultOptionValue ?? chip.options[0]!.value;
      }
    }
    setSelectedExtraChipOptions(nextOpts);
  }, [initialValue, prefill]);

  const pickedLinksByLower = useMemo(() => {
    const map = new Map<string, PickedLinkEntry>();
    for (const entry of pickedLinks) {
      map.set(entry.label.trim().toLowerCase(), entry);
    }
    return map;
  }, [pickedLinks]);

  const effectiveExtensions = useMemo<QuickAddParserExtension>(() => {
    const mergedKnownContacts = [
      ...(extensions?.knownContacts ?? []),
      ...pickedContacts,
    ];
    return {
      knownContacts: mergedKnownContacts,
      parseContact: extensions?.parseContact,
      parseLink: (rawInner: string) => {
        const ext = extensions?.parseLink?.(rawInner);
        if (ext) return ext;
        const match = pickedLinksByLower.get(rawInner.trim().toLowerCase());
        if (!match) return null;
        return {
          label: match.label,
          linkTarget: linkKey(match.kind, match.targetId),
          linkKind: match.kind,
          targetId: match.targetId,
        };
      },
    };
  }, [extensions, pickedContacts, pickedLinksByLower]);

  const parsed = useMemo(
    () => parseQuickAddInput(value, { today, extensions: effectiveExtensions }),
    [effectiveExtensions, today, value],
  );

  // Detect active autocomplete trigger at caret (at most one active; [[ takes priority over # and @).
  const activeTrigger = useMemo(() => {
    if (!focused || !hasTyped) return null;
    const wiki = findActiveWikiLinkTrigger(value, caret);
    if (wiki) return { mode: 'link' as const, trigger: wiki };
    const hash = findActiveHashTrigger(value, caret);
    if (hash) return { mode: 'tag' as const, trigger: hash };
    const mention = findActiveMentionTrigger(value, caret);
    if (mention) return { mode: 'contact' as const, trigger: mention };
    return null;
  }, [caret, focused, hasTyped, value]);

  const triggerKey = activeTrigger
    ? `${activeTrigger.mode}:${activeTrigger.trigger.start}:${activeTrigger.trigger.prefix}`
    : null;
  const autocompleteActive = Boolean(activeTrigger && dismissedKey !== triggerKey);

  // Debounce contact & link search queries lightly to keep typing crisp.
  const rawSearchPrefix =
    autocompleteActive && activeTrigger && activeTrigger.mode !== 'tag'
      ? activeTrigger.trigger.prefix.trim()
      : '';
  const [debouncedPrefix, setDebouncedPrefix] = useState(rawSearchPrefix);
  useEffect(() => {
    if (!rawSearchPrefix) {
      setDebouncedPrefix('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedPrefix(rawSearchPrefix), 120);
    return () => window.clearTimeout(timer);
  }, [rawSearchPrefix]);

  const recentItems = useRecentItems(userID);

  const sharedTagsQuery = useSharedTags(
    userID,
    activeTrigger?.mode === 'tag' ? activeTrigger.trigger.prefix : '',
    {
      enabled: autocompleteActive && activeTrigger?.mode === 'tag',
      limit: 8,
    },
  );

  const contactsQuery = useQuery({
    queryKey: ['tasks', userID, 'quick-add-contacts', debouncedPrefix],
    enabled: autocompleteActive && activeTrigger?.mode === 'contact' && debouncedPrefix.length > 0,
    staleTime: 10_000,
    queryFn: ({ signal }) => searchContactsRequest({ q: debouncedPrefix, limit: 8 }, signal),
  });

  const linksQuery = useQuery({
    queryKey: ['tasks', userID, 'quick-add-links', debouncedPrefix],
    enabled: autocompleteActive && activeTrigger?.mode === 'link' && debouncedPrefix.length > 0,
    staleTime: 10_000,
    queryFn: ({ signal }) =>
      searchWorkspaceLinks({ q: debouncedPrefix, kinds: WIKI_LINK_KINDS, limit: 6 }, signal),
  });

  const suggestions = useMemo<QuickAddSuggestion[]>(() => {
    if (!autocompleteActive || !activeTrigger) return [];

    if (activeTrigger.mode === 'tag') {
      return buildTagSuggestions(activeTrigger.trigger.prefix, sharedTagsQuery.data ?? []);
    }

    if (activeTrigger.mode === 'contact') {
      if (activeTrigger.trigger.prefix.trim().length === 0) {
        return mapRecentItemsToLinkCandidates(recentItems, { filterKind: 'contact' })
          .slice(0, 8)
          .map((item) => ({
            kind: 'contact' as const,
            key: `contact:${item.targetID}`,
            id: item.targetID,
            name: item.title,
            subtitle: item.subtitle,
          }));
      }
      return (contactsQuery.data?.items ?? []).map((hit) => ({
        kind: 'contact' as const,
        key: `contact:${hit.id}`,
        id: hit.id,
        name: hit.name_highlight?.text || hit.emails?.[0] || 'Unnamed contact',
        subtitle: [hit.emails?.[0], hit.organization].filter(Boolean).join(' · ') || undefined,
      }));
    }

    // activeTrigger.mode === 'link'
    if (activeTrigger.trigger.prefix.trim().length === 0) {
      return mapRecentItemsToLinkCandidates(recentItems, { filterKind: 'all' })
        .slice(0, 8)
        .map((candidate) => ({
          kind: 'link' as const,
          key: `link:${linkKey(candidate.kind, candidate.targetID)}`,
          candidate,
          displayTitle: formatLinkDisplayTitle(candidate),
        }));
    }
    if (!linksQuery.data) return [];
    const groups = mapSearchResultsToLinkCandidates(linksQuery.data, { filterKind: 'all' });
    groups.sort((a, b) => WIKI_LINK_ORDER[a.kind] - WIKI_LINK_ORDER[b.kind]);
    return groups
      .flatMap((g) => g.items)
      .slice(0, 8)
      .map((candidate) => ({
        kind: 'link' as const,
        key: `link:${linkKey(candidate.kind, candidate.targetID)}`,
        candidate,
        displayTitle: formatLinkDisplayTitle(candidate),
      }));
  }, [
    activeTrigger,
    autocompleteActive,
    contactsQuery.data,
    linksQuery.data,
    recentItems,
    sharedTagsQuery.data,
  ]);

  const popupOpen = autocompleteActive && suggestions.length > 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [triggerKey, suggestions.length]);

  // Deduplicate chips for the preview strip (keeping the first occurrence of each chip).
  const previewChips = useMemo(() => {
    const seen = new Set<string>();
    const out: QuickAddParsedChip[] = [];
    for (const chip of parsed.chips) {
      let dedupeKey: string | null = null;
      if (chip.kind === 'tag' && chip.tag) dedupeKey = `tag:${chip.tag}`;
      else if (chip.kind === 'contact') dedupeKey = `contact:${chip.contactId ?? chip.label.toLowerCase()}`;
      else if (chip.kind === 'link') dedupeKey = `link:${chip.linkTarget ?? chip.label.toLowerCase()}`;
      if (dedupeKey) {
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
      }
      out.push(chip);
    }
    return out;
  }, [parsed.chips]);

  const applySuggestion = (option: QuickAddSuggestion) => {
    if (!activeTrigger) return;
    let next: { value: string; caret: number };
    if (option.kind === 'tag' && activeTrigger.mode === 'tag') {
      next = applyHashSuggestion(value, activeTrigger.trigger, option.path);
    } else if (option.kind === 'contact' && activeTrigger.mode === 'contact') {
      setPickedContacts((prev) =>
        prev.some((c) => c.id === option.id) ? prev : [...prev, { id: option.id, label: option.name }],
      );
      next = applyMentionSuggestion(value, activeTrigger.trigger, option.name);
    } else if (option.kind === 'link' && activeTrigger.mode === 'link') {
      const displayTitle = option.displayTitle;
      setPickedLinks((prev) =>
        prev.some((l) => l.kind === option.candidate.kind && l.targetId === option.candidate.targetID)
          ? prev
          : [
              ...prev,
              {
                kind: option.candidate.kind,
                targetId: option.candidate.targetID,
                label: displayTitle,
              },
            ],
      );
      next = applyWikiLinkSuggestion(value, activeTrigger.trigger, displayTitle);
    } else {
      return;
    }

    setValue(next.value);
    setCaret(next.caret);
    setDismissedKey(null);
    setTokenOnlyNotice(false);
    pendingSelectionRef.current = next.caret;
  };

  useLayoutEffect(() => {
    const targetCaret = pendingSelectionRef.current;
    if (targetCaret === null) return;
    pendingSelectionRef.current = null;
    const el = effectiveRef.current;
    if (el) {
      el.focus();
      el.setSelectionRange(targetCaret, targetCaret);
    }
  }, [effectiveRef, value]);

  const handleRemoveChip = (chip: QuickAddParsedChip) => {
    let targets: QuickAddParsedChip[];
    if (chip.kind === 'tag' && chip.tag) {
      targets = parsed.chips.filter((c) => c.kind === 'tag' && c.tag === chip.tag);
    } else if (chip.kind === 'contact') {
      targets = parsed.chips.filter(
        (c) => c.kind === 'contact' && (c.contactId ?? c.label) === (chip.contactId ?? chip.label),
      );
    } else if (chip.kind === 'link') {
      targets = parsed.chips.filter(
        (c) => c.kind === 'link' && (c.linkTarget ?? c.label) === (chip.linkTarget ?? chip.label),
      );
    } else {
      targets = [chip];
    }
    const nextValue = removeQuickAddChips(value, targets);
    setValue(nextValue);
    setCaret(nextValue.length);
    setTokenOnlyNotice(false);
    requestAnimationFrame(() => effectiveRef.current?.focus());
  };

  const resolveTypedTokensOnSubmit = async (
    rawValue: string,
    signal: AbortSignal,
  ): Promise<{
    result: ReturnType<typeof parseQuickAddInput>;
    resolvedLinks: TaskLinkInput[];
    bareSyntaxTokenOnly: boolean;
  }> => {
    const extraContacts: QuickAddKnownContact[] = [...pickedContacts];
    const extraLinks = new Map<string, PickedLinkEntry>(pickedLinksByLower);
    const chipRanges = parsed.chips.map((c) => ({ start: c.start, end: c.end }));
    const overlapsChip = (start: number, end: number) =>
      chipRanges.some((r) => start < r.end && end > r.start);

    // 1. Collect unpicked [[...]] tokens and single-word @mentions outside existing chip spans.
    const uniqueWikiTokens: string[] = [];
    const seenWiki = new Set<string>();
    for (const m of rawValue.matchAll(/\[\[([^\][|\r\n]+(?:\|[^\][\r\n]+)?)\]\]/g)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlapsChip(start, end)) continue;
      const inner = m[1]!.trim();
      const lower = inner.toLowerCase();
      if (!inner || extraLinks.has(lower) || seenWiki.has(lower)) continue;
      seenWiki.add(lower);
      uniqueWikiTokens.push(inner);
    }

    const waitingMentionRanges = prefilledWaitingMentionRanges(rawValue, prefilledWaitingOn);
    const overlapsWaitingMention = (start: number, end: number) =>
      waitingMentionRanges.some((r) => start < r.end && end > r.start);

    const uniqueMentions: string[] = [];
    const seenMentions = new Set<string>();
    for (const m of rawValue.matchAll(/(^|\s)(@[\p{L}\p{M}\p{N}._+-]+)/gu)) {
      const start = (m.index ?? 0) + m[1]!.length;
      const rawTok = m[2]!;
      const end = start + rawTok.length;
      if (overlapsChip(start, end) || overlapsWaitingMention(start, end)) continue;
      const q = rawTok.slice(1).trim();
      const lower = q.toLowerCase();
      if (!q || seenMentions.has(lower)) continue;
      seenMentions.add(lower);
      uniqueMentions.push(q);
    }

    // 2. Resolve unpicked [[...]] and @mention tokens in parallel (Contacts: existing only).
    await Promise.all([
      ...uniqueWikiTokens.map(async (inner) => {
        try {
          const res = await searchWorkspaceLinks({ q: inner, kinds: WIKI_LINK_KINDS, limit: 5 }, signal);
          const groups = mapSearchResultsToLinkCandidates(res, { filterKind: 'all' });
          groups.sort((a, b) => WIKI_LINK_ORDER[a.kind] - WIKI_LINK_ORDER[b.kind]);
          const candidates = groups.flatMap((g) => g.items);
          const lower = inner.toLowerCase();
          const exact = candidates.find(
            (c) =>
              c.title.trim().toLowerCase() === lower ||
              (c.taskRef && c.taskRef.toLowerCase() === lower) ||
              formatLinkDisplayTitle(c).toLowerCase() === lower,
          );
          if (exact) {
            extraLinks.set(lower, {
              kind: exact.kind,
              targetId: exact.targetID,
              label: exact.title,
            });
          }
        } catch {
          // Leave unresolved [[...]] untouched if search fails or aborts.
        }
      }),
      ...uniqueMentions.map(async (q) => {
        try {
          const res = await searchContactsRequest({ q, limit: 5 }, signal);
          const items = res.items ?? [];
          const lower = q.toLowerCase();
          const exactFull = items.find((c) => {
            const name = (c.name_highlight?.text ?? '').trim().toLowerCase();
            return name === lower || (c.emails ?? []).some((e) => e.trim().toLowerCase() === lower);
          });
          const firstNameMatches = items.filter((c) => {
            const first = (c.name_highlight?.text ?? '').trim().split(/\s+/)[0]?.toLowerCase();
            return first === lower;
          });
          const chosen = exactFull ?? (firstNameMatches.length === 1 ? firstNameMatches[0] : undefined);
          if (chosen && !extraContacts.some((c) => c.id === chosen.id && c.label.toLowerCase() === lower)) {
            extraContacts.push({ id: chosen.id, label: q });
          }
        } catch {
          // Unknown @text stays plain text.
        }
      }),
    ]);

    const finalExtensions: QuickAddParserExtension = {
      knownContacts: [...(extensions?.knownContacts ?? []), ...extraContacts],
      parseContact: extensions?.parseContact,
      parseLink: (rawInner: string) => {
        const ext = extensions?.parseLink?.(rawInner);
        if (ext) return ext;
        const match = extraLinks.get(rawInner.trim().toLowerCase());
        if (!match) return null;
        return {
          label: match.label,
          linkTarget: linkKey(match.kind, match.targetId),
          linkKind: match.kind,
          targetId: match.targetId,
        };
      },
    };

    const finalParsed = parseQuickAddInput(rawValue, { today, extensions: finalExtensions });

    // Reject input whose only content is bare [[...]] token(s) with no title words, even if unresolved.
    const syntaxParsed = parseQuickAddInput(rawValue, {
      today,
      extensions: {
        ...finalExtensions,
        parseLink: (rawInner: string) => ({ label: rawInner.trim(), linkTarget: rawInner.trim() }),
      },
    });
    const bareSyntaxTokenOnly = syntaxParsed.tokenOnly;

    const resolvedLinks = toTaskLinkInputs([
      ...prefilledLinks.map((link): TaskLinkInput => ({ kind: link.kind, target_id: link.targetID })),
      ...finalParsed.chips.flatMap((chip): TaskLinkInput[] => {
        if (chip.kind === 'contact' && chip.contactId) {
          return [{ kind: 'contact', target_id: chip.contactId }];
        }
        if (chip.kind === 'link' && chip.linkKind && chip.targetId) {
          return [{ kind: chip.linkKind, target_id: chip.targetId }];
        }
        return [];
      }),
    ]);

    return { result: finalParsed, resolvedLinks, bareSyntaxTokenOnly };
  };

  const handleFormSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !value.trim()) return;
    if (parsed.tokenOnly) {
      setTokenOnlyNotice(true);
      requestAnimationFrame(() => effectiveRef.current?.focus());
      return;
    }
    setSubmitting(true);
    setTokenOnlyNotice(false);
    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;
    try {
      const { result, resolvedLinks, bareSyntaxTokenOnly } = await resolveTypedTokensOnSubmit(
        value,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const cleanedTitle = cleanPrefilledWaitingTitle(result.title, prefilledWaitingOn);
      if (result.tokenOnly || bareSyntaxTokenOnly || !cleanedTitle) {
        setTokenOnlyNotice(true);
        requestAnimationFrame(() => effectiveRef.current?.focus());
        return;
      }
      const waitingOn = toTaskWaitingOnInputs(
        prefilledWaitingOn.map((item) => ({
          kind: item.kind,
          target_id: item.targetID,
          label: item.label,
        })),
      );
      const effectiveDueDate = result.dueDate ?? prefilledDue?.dueDate;
      const effectiveDueTime = result.dueDate ? result.dueTime : prefilledDue?.dueTime;
      const effectiveDismissedExtraChipIDs = result.dueDate
        ? Array.from(
            new Set([
              ...dismissedExtraChipIDs,
              ...(prefill?.extraChips ?? [])
                .filter((chip) => chip.omitCreateExtras?.includes('follow'))
                .map((chip) => chip.id),
            ]),
          )
        : dismissedExtraChipIDs;
      const resolvedExtras = resolveQuickAddCreateExtras(
        prefill,
        effectiveDismissedExtraChipIDs,
        selectedExtraChipOptions,
      );
      const ok = await onSubmit({
        title: cleanedTitle,
        tags: result.tags,
        dueDate: effectiveDueDate,
        dueTime: effectiveDueTime,
        contacts: result.contacts,
        links: result.links,
        resolvedLinks,
        waitingOn,
        createExtras: resolvedExtras,
        raw: value,
      });
      if (ok) {
        setValue('');
        setCaret(0);
        setHasTyped(true);
        setPickedContacts([]);
        setPickedLinks([]);
        setPrefilledLinks([]);
        setPrefilledWaitingOn([]);
        setPrefilledDue(null);
        setDismissedExtraChipIDs([]);
        setSelectedExtraChipOptions({});
        setDismissedKey(null);
        onPrefillConsumed?.();
        requestAnimationFrame(() => effectiveRef.current?.focus());
      }
    } finally {
      setSubmitting(false);
    }
  };

  const activeOption = popupOpen ? suggestions[Math.min(activeIndex, suggestions.length - 1)] : undefined;
  const popupTestID =
    activeTrigger?.mode === 'contact'
      ? 'tasks-quick-add-contact-suggestions'
      : activeTrigger?.mode === 'link'
        ? 'tasks-quick-add-link-suggestions'
        : 'tasks-quick-add-tag-suggestions';
  const popupAriaLabel =
    activeTrigger?.mode === 'contact'
      ? 'Contact suggestions'
      : activeTrigger?.mode === 'link'
        ? 'Link suggestions'
        : 'Tag suggestions';

  return (
    <form
      className={className ? `tasks-quick-add ${className}` : 'tasks-quick-add'}
      onSubmit={(event) => void handleFormSubmit(event)}
    >
      <div className="tasks-quick-add-field">
        <input
          ref={effectiveRef}
          type="text"
          autoFocus={autoFocus}
          value={value}
          disabled={submitting}
          placeholder={placeholder}
          aria-label={ariaLabel}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={popupOpen}
          aria-controls={popupOpen ? listboxID : undefined}
          aria-activedescendant={activeOption ? `${listboxID}-${activeOption.key}` : undefined}
          data-testid={testID}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            // Let option mousedown run before closing.
            setFocused(false);
          }}
          onChange={(event) => {
            const nextVal = event.target.value;
            setValue(nextVal);
            setCaret(event.target.selectionStart ?? nextVal.length);
            setHasTyped(true);
            setTokenOnlyNotice(false);
            setDismissedKey(null);
          }}
          onSelect={(event) => {
            setCaret(event.currentTarget.selectionStart ?? value.length);
          }}
          onKeyUp={(event) => {
            setCaret(event.currentTarget.selectionStart ?? value.length);
          }}
          onKeyDown={(event) => {
            if (popupOpen) {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                event.stopPropagation();
                setActiveIndex((idx) => (idx + 1) % suggestions.length);
                return;
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                event.stopPropagation();
                setActiveIndex((idx) => (idx - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if ((event.key === 'Enter' || event.key === 'Tab') && activeOption) {
                // When pressing Enter and the typed #tag already matches the highlighted
                // suggestion verbatim, let the form submit the card on that first Enter.
                const exactTypedTag =
                  event.key === 'Enter' &&
                  activeTrigger?.mode === 'tag' &&
                  activeOption.kind === 'tag' &&
                  normalizeTag(activeTrigger.trigger.prefix) === activeOption.path;
                if (!exactTypedTag) {
                  event.preventDefault();
                  event.stopPropagation();
                  applySuggestion(activeOption);
                  return;
                }
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setDismissedKey(triggerKey);
                return;
              }
            } else if (event.key === 'Escape') {
              event.stopPropagation();
              onClose?.();
            }
          }}
        />
        {popupOpen && (
          <ul
            id={listboxID}
            role="listbox"
            aria-label={popupAriaLabel}
            className="tasks-tag-suggest-list"
            data-testid={popupTestID}
          >
            {suggestions.map((option, idx) => {
              const selected = idx === Math.min(activeIndex, suggestions.length - 1);
              return (
                <li
                  key={option.key}
                  id={`${listboxID}-${option.key}`}
                  role="option"
                  aria-selected={selected}
                  className="tasks-tag-suggest-option"
                  data-active={selected || undefined}
                  data-create={option.kind === 'tag' && option.isCreate ? true : undefined}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    applySuggestion(option);
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                >
                  {option.kind === 'tag' ? (
                    option.isCreate ? (
                      <>
                        <Plus size={12} aria-hidden="true" />
                        <span className="tasks-tag-suggest-label">Create #{option.path}</span>
                      </>
                    ) : (
                      <>
                        <Hash size={12} aria-hidden="true" />
                        <span className="tasks-tag-suggest-label">{option.path}</span>
                        {option.count !== undefined && (
                          <span className="tasks-tag-suggest-count">{option.count}</span>
                        )}
                      </>
                    )
                  ) : option.kind === 'contact' ? (
                    <>
                      <ContactRound size={12} aria-hidden="true" />
                      <span className="tasks-tag-suggest-label">{option.name}</span>
                      {option.subtitle && (
                        <span className="tasks-quick-add-suggest-sub">{option.subtitle}</span>
                      )}
                    </>
                  ) : (
                    <>
                      <TaskLinkIcon kind={option.candidate.kind} size={12} />
                      <span className="tasks-tag-suggest-label">{option.displayTitle}</span>
                      {option.candidate.subtitle && (
                        <span className="tasks-quick-add-suggest-sub">{option.candidate.subtitle}</span>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {(() => {
        const showPrefilledDue = Boolean(prefilledDue && !parsed.dueDate);
        const visibleExtraChips = (prefill?.extraChips ?? []).filter(
          (chip) =>
            !dismissedExtraChipIDs.includes(chip.id) &&
            !(parsed.dueDate && chip.omitCreateExtras?.includes('follow')),
        );
        const hasAnyChips =
          previewChips.length > 0 ||
          showPrefilledDue ||
          prefilledWaitingOn.length > 0 ||
          prefilledLinks.length > 0 ||
          visibleExtraChips.length > 0;
        if (!hasAnyChips) return null;
        return (
          <div className="tasks-quick-add-chips" data-testid="tasks-quick-add-chips">
            {showPrefilledDue && prefilledDue && (
              <span
                className="task-chip tasks-quick-add-chip"
                data-kind="due"
                data-prefilled="true"
                data-testid="tasks-quick-add-prefilled-due"
              >
                <Calendar size={11} aria-hidden="true" />
                <span>
                  {formatDueDate(prefilledDue.dueDate, today)}
                  {prefilledDue.dueTime ? ` ${formatTaskTime(prefilledDue.dueTime, timeFormat)}` : ''}
                </span>
                <button
                  type="button"
                  className="task-chip-remove"
                  aria-label="Remove due date"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setPrefilledDue(null);
                    const followChipIDs = (prefill?.extraChips ?? [])
                      .filter((chip) => chip.omitCreateExtras?.includes('follow'))
                      .map((chip) => chip.id);
                    if (followChipIDs.length > 0) {
                      setDismissedExtraChipIDs((prev) => Array.from(new Set([...prev, ...followChipIDs])));
                    }
                    requestAnimationFrame(() => effectiveRef.current?.focus());
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            )}
            {prefilledWaitingOn.map((item) => {
              const label = item.kind === 'contact' ? `Waiting on @${item.label}` : `Waiting on ${item.label}`;
              return (
                <span
                  key={`waiting:${item.kind}:${item.targetID}`}
                  className="task-chip tasks-quick-add-chip"
                  data-kind="waiting"
                  data-prefilled="true"
                  data-testid={`tasks-quick-add-waiting-${item.kind}-${item.targetID}`}
                >
                  <Hourglass size={11} aria-hidden="true" />
                  <span>{label}</span>
                  <button
                    type="button"
                    className="task-chip-remove"
                    aria-label={`Remove ${label}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setPrefilledWaitingOn((prev) =>
                        prev.filter((entry) => !(entry.kind === item.kind && entry.targetID === item.targetID)),
                      );
                      requestAnimationFrame(() => effectiveRef.current?.focus());
                    }}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
            {prefilledLinks.map((link) => (
              <span
                key={`prefill:${link.kind}:${link.targetID}`}
                className="task-chip tasks-quick-add-chip"
                data-kind="link"
                data-link-kind={link.kind}
                data-prefilled="true"
                data-testid={`tasks-quick-add-link-${link.kind}-${link.targetID}`}
              >
                <TaskLinkIcon kind={link.kind} size={11} />
                <span className="tasks-quick-add-chip-label" title={link.title}>{link.title}</span>
                <button
                  type="button"
                  className="task-chip-remove"
                  aria-label={`Remove link to ${link.title}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setPrefilledLinks((prev) =>
                      prev.filter((entry) => !(entry.kind === link.kind && entry.targetID === link.targetID)),
                    );
                    requestAnimationFrame(() => effectiveRef.current?.focus());
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ))}
            {visibleExtraChips.map((chip) => {
              if (chip.render) {
                return (
                  <span key={`extra:${chip.id}`} className="tasks-quick-add-extra-chip" data-extra-chip={chip.id}>
                    {chip.render()}
                  </span>
                );
              }
              const activeValue = chip.options?.length
                ? (selectedExtraChipOptions[chip.id] ?? chip.defaultOptionValue ?? chip.options[0]!.value)
                : undefined;
              const activeOption = chip.options?.find((opt) => opt.value === activeValue) ?? chip.options?.[0];
              const displayLabel = activeOption?.label ?? chip.label;
              return (
                <span
                  key={`extra:${chip.id}`}
                  className="task-chip tasks-quick-add-chip"
                  data-kind="extra"
                  data-extra-chip={chip.id}
                  data-testid={`tasks-quick-add-extra-${chip.id}`}
                >
                  {chip.options?.length ? (
                    <select
                      className="tasks-quick-add-chip-select"
                      aria-label={chip.ariaLabel ?? chip.label}
                      data-testid={`tasks-quick-add-extra-${chip.id}-select`}
                      value={activeValue}
                      onChange={(event) => {
                        const nextVal = event.currentTarget.value;
                        setSelectedExtraChipOptions((prev) => ({ ...prev, [chip.id]: nextVal }));
                      }}
                    >
                      {chip.options.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span>{displayLabel}</span>
                  )}
                  {chip.removable && (
                    <button
                      type="button"
                      className="task-chip-remove"
                      aria-label={`Remove ${displayLabel}`}
                      data-testid={`tasks-quick-add-extra-${chip.id}-remove`}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        setDismissedExtraChipIDs((prev) => [...prev, chip.id]);
                        chip.onRemove?.();
                        requestAnimationFrame(() => effectiveRef.current?.focus());
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </span>
              );
            })}
            {previewChips.map((chip) => {
              const label =
                chip.kind === 'due' && chip.dueDate
                  ? `${formatDueDate(chip.dueDate, today)}${chip.dueTime ? ` ${formatTaskTime(chip.dueTime, timeFormat)}` : ''}`
                  : chip.label;
              return (
                <span
                  key={`${chip.kind}:${chip.start}:${chip.label}`}
                  className="task-chip tasks-quick-add-chip"
                  data-kind={chip.kind}
                >
                  {chip.kind === 'due' && <Calendar size={11} aria-hidden="true" />}
                  {chip.kind === 'contact' && <ContactRound size={11} aria-hidden="true" />}
                  {chip.kind === 'link' &&
                    (chip.linkKind ? (
                      <TaskLinkIcon kind={chip.linkKind} size={11} />
                    ) : (
                      <Link2 size={11} aria-hidden="true" />
                    ))}
                  <span>{label}</span>
                  <button
                    type="button"
                    className="task-chip-remove"
                    aria-label={`Remove ${label}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleRemoveChip(chip)}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
          </div>
        );
      })()}

      {tokenOnlyNotice && (
        <p className="tasks-quick-add-hint" role="status" data-testid="tasks-quick-add-token-only">
          Add a task title before saving.
        </p>
      )}
    </form>
  );
}
