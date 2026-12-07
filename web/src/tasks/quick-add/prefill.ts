import type { ReactNode } from 'react';
import type { TimeFormat } from '../../calendar/dates';
import type {
  CreateTaskInput,
  TaskLinkInput,
  TaskLinkKind,
  TaskWaitingOnInput,
  TaskWaitingOnKind,
} from '../api/types';
import type { QuickAddParserExtension } from '../quick-add-parser';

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

export interface PickedLinkEntry {
  kind: TaskLinkKind;
  targetId: string;
  label: string;
}

export function initialSelectedExtraChipOptions(
  prefill: Pick<TaskQuickAddPrefill, 'extraChips'> | null | undefined,
): Record<string, string> {
  const init: Record<string, string> = {};
  for (const chip of prefill?.extraChips ?? []) {
    if (chip.options?.length) {
      init[chip.id] = chip.defaultOptionValue ?? chip.options[0]!.value;
    }
  }
  return init;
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

export function prefilledWaitingMentionRanges(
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
