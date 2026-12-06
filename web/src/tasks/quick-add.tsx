import { Calendar, Hash, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { TimeFormat } from '../calendar/dates';
import { formatDueDate, formatTaskTime, useSharedTags, type SharedTag } from './api';
import {
  applyHashSuggestion,
  findActiveHashTrigger,
  normalizeTag,
  parseQuickAddInput,
  removeQuickAddChips,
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
  key: string;
  path: string;
  count?: number;
  isCreate?: boolean;
}

function buildTagSuggestions(
  prefix: string,
  items: readonly SharedTag[],
): TagSuggestionOption[] {
  const options: TagSuggestionOption[] = items.map((item) => ({
    key: `tag:${item.path}`,
    path: item.path,
    count: item.count,
  }));
  const normalized = normalizeTag(prefix);
  if (normalized && !items.some((item) => item.path === normalized)) {
    options.push({
      key: `create:${normalized}`,
      path: normalized,
      isCreate: true,
    });
  }
  return options;
}

/**
 * Reusable quick-add input for Board Columns, Inbox, and the Floating Task List (#595).
 * Parses `#tag` (with live `GET /api/v1/tags` autocomplete) and natural dates/times,
 * renders removable live preview chips, and rejects token-only input cleanly.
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
  const listboxID = useId();
  const [value, setValue] = useState(initialValue);
  const [caret, setCaret] = useState(initialValue.length);
  const [submitting, setSubmitting] = useState(false);
  const [focused, setFocused] = useState(autoFocus);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [tokenOnlyNotice, setTokenOnlyNotice] = useState(false);

  useEffect(() => {
    setValue(initialValue);
    setCaret(initialValue.length);
    setTokenOnlyNotice(false);
    setDismissedKey(null);
  }, [initialValue]);

  const parsed = useMemo(
    () => parseQuickAddInput(value, { today, extensions }),
    [extensions, today, value],
  );

  const hashTrigger = useMemo(
    () => (focused ? findActiveHashTrigger(value, caret) : null),
    [caret, focused, value],
  );
  const triggerKey = hashTrigger ? `${hashTrigger.start}:${hashTrigger.prefix}` : null;
  const autocompleteActive = Boolean(hashTrigger && dismissedKey !== triggerKey);

  const sharedTagsQuery = useSharedTags(userID, hashTrigger?.prefix ?? '', {
    enabled: autocompleteActive,
    limit: 8,
  });

  const suggestions = useMemo(
    () => (autocompleteActive && hashTrigger ? buildTagSuggestions(hashTrigger.prefix, sharedTagsQuery.data ?? []) : []),
    [autocompleteActive, hashTrigger, sharedTagsQuery.data],
  );
  const popupOpen = autocompleteActive && suggestions.length > 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [triggerKey, suggestions.length]);

  // Deduplicate tag chips for the preview strip (keeping the first occurrence of each tag).
  const previewChips = useMemo(() => {
    const seenTags = new Set<string>();
    const out: QuickAddParsedChip[] = [];
    for (const chip of parsed.chips) {
      if (chip.kind === 'tag' && chip.tag) {
        if (seenTags.has(chip.tag)) continue;
        seenTags.add(chip.tag);
      }
      out.push(chip);
    }
    return out;
  }, [parsed.chips]);

  const applySuggestion = (option: TagSuggestionOption) => {
    if (!hashTrigger) return;
    const next = applyHashSuggestion(value, hashTrigger, option.path);
    setValue(next.value);
    setCaret(next.caret);
    setDismissedKey(null);
    setTokenOnlyNotice(false);
    requestAnimationFrame(() => {
      const el = effectiveRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      }
    });
  };

  const handleRemoveChip = (chip: QuickAddParsedChip) => {
    const targets =
      chip.kind === 'tag' && chip.tag
        ? parsed.chips.filter((c) => c.kind === 'tag' && c.tag === chip.tag)
        : [chip];
    const nextValue = removeQuickAddChips(value, targets);
    setValue(nextValue);
    setCaret(nextValue.length);
    setTokenOnlyNotice(false);
    requestAnimationFrame(() => effectiveRef.current?.focus());
  };

  const handleFormSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (submitting || !value.trim()) return;
    if (parsed.tokenOnly || !parsed.title) {
      setTokenOnlyNotice(true);
      requestAnimationFrame(() => effectiveRef.current?.focus());
      return;
    }
    setSubmitting(true);
    setTokenOnlyNotice(false);
    try {
      const ok = await onSubmit({
        title: parsed.title,
        tags: parsed.tags,
        dueDate: parsed.dueDate,
        dueTime: parsed.dueTime,
        contacts: parsed.contacts,
        links: parsed.links,
        raw: value,
      });
      if (ok) {
        setValue('');
        setCaret(0);
        setDismissedKey(null);
        requestAnimationFrame(() => effectiveRef.current?.focus());
      }
    } finally {
      setSubmitting(false);
    }
  };

  const activeOption = popupOpen ? suggestions[Math.min(activeIndex, suggestions.length - 1)] : undefined;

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
                const exactTypedMatch =
                  event.key === 'Enter' &&
                  hashTrigger !== null &&
                  normalizeTag(hashTrigger.prefix) === activeOption.path;
                if (!exactTypedMatch) {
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
            aria-label="Tag suggestions"
            className="tasks-tag-suggest-list"
            data-testid="tasks-quick-add-tag-suggestions"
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
                  data-create={option.isCreate || undefined}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    applySuggestion(option);
                  }}
                  onMouseEnter={() => setActiveIndex(idx)}
                >
                  {option.isCreate ? (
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
