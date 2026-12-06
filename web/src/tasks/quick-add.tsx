import { useQuery } from '@tanstack/react-query';
import { Calendar, ContactRound, Hash, Link2, Plus, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TimeFormat } from '../calendar/dates';
import { searchContactsRequest } from '../contacts/search';
import { useRecentItems } from '../shell/recent-items';
import {
  formatDueDate,
  formatTaskTime,
  searchWorkspaceLinks,
  toTaskLinkInputs,
  useSharedTags,
  type SharedTag,
  type TaskLinkInput,
  type TaskLinkKind,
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

export interface QuickAddSubmitPayload {
  title: string;
  tags: string[];
  dueDate?: string;
  dueTime?: string;
  contacts: string[];
  links: string[];
  resolvedLinks: TaskLinkInput[];
  raw: string;
}

export interface TaskQuickAddProps {
  userID: string;
  today: string;
  timeFormat?: TimeFormat;
  placeholder: string;
  ariaLabel: string;
  initialValue?: string;
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  testID?: string;
  className?: string;
  extensions?: QuickAddParserExtension;
  onSubmit: (payload: QuickAddSubmitPayload) => Promise<boolean>;
  onClose?: () => void;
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
  autoFocus = true,
  inputRef,
  testID = 'tasks-quick-add-input',
  className,
  extensions,
  onSubmit,
  onClose,
}: TaskQuickAddProps) {
  const localRef = useRef<HTMLInputElement>(null);
  const effectiveRef = inputRef ?? localRef;
  const pendingSelectionRef = useRef<number | null>(null);
  const submitAbortRef = useRef<AbortController | null>(null);
  const listboxID = useId();

  useEffect(() => () => {
    submitAbortRef.current?.abort();
  }, []);
  const [value, setValue] = useState(initialValue);
  const [caret, setCaret] = useState(initialValue.length);
  const [submitting, setSubmitting] = useState(false);
  const [focused, setFocused] = useState(autoFocus);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [tokenOnlyNotice, setTokenOnlyNotice] = useState(false);
  const [pickedContacts, setPickedContacts] = useState<QuickAddKnownContact[]>([]);
  const [pickedLinks, setPickedLinks] = useState<PickedLinkEntry[]>([]);

  useEffect(() => {
    setValue(initialValue);
    setCaret(initialValue.length);
    setTokenOnlyNotice(false);
    setDismissedKey(null);
    setPickedContacts([]);
    setPickedLinks([]);
  }, [initialValue]);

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
    if (!focused) return null;
    const wiki = findActiveWikiLinkTrigger(value, caret);
    if (wiki) return { mode: 'link' as const, trigger: wiki };
    const hash = findActiveHashTrigger(value, caret);
    if (hash) return { mode: 'tag' as const, trigger: hash };
    const mention = findActiveMentionTrigger(value, caret);
    if (mention) return { mode: 'contact' as const, trigger: mention };
    return null;
  }, [caret, focused, value]);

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

    const uniqueMentions: string[] = [];
    const seenMentions = new Set<string>();
    for (const m of rawValue.matchAll(/(^|\s)(@[\p{L}\p{M}\p{N}._+-]+)/gu)) {
      const start = (m.index ?? 0) + m[1]!.length;
      const rawTok = m[2]!;
      const end = start + rawTok.length;
      if (overlapsChip(start, end)) continue;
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

    const resolvedLinks = toTaskLinkInputs(
      finalParsed.chips.flatMap((chip): TaskLinkInput[] => {
        if (chip.kind === 'contact' && chip.contactId) {
          return [{ kind: 'contact', target_id: chip.contactId }];
        }
        if (chip.kind === 'link' && chip.linkKind && chip.targetId) {
          return [{ kind: chip.linkKind, target_id: chip.targetId }];
        }
        return [];
      }),
    );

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
      if (result.tokenOnly || bareSyntaxTokenOnly || !result.title) {
        setTokenOnlyNotice(true);
        requestAnimationFrame(() => effectiveRef.current?.focus());
        return;
      }
      const ok = await onSubmit({
        title: result.title,
        tags: result.tags,
        dueDate: result.dueDate,
        dueTime: result.dueTime,
        contacts: result.contacts,
        links: result.links,
        resolvedLinks,
        raw: value,
      });
      if (ok) {
        setValue('');
        setCaret(0);
        setPickedContacts([]);
        setPickedLinks([]);
        setDismissedKey(null);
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

      {previewChips.length > 0 && (
        <div className="tasks-quick-add-chips" data-testid="tasks-quick-add-chips">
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
      )}

      {tokenOnlyNotice && (
        <p className="tasks-quick-add-hint" role="status" data-testid="tasks-quick-add-token-only">
          Add a task title before saving.
        </p>
      )}
    </form>
  );
}
