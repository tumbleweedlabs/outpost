import { useEffect, useId, useLayoutEffect, useRef } from 'react';

export type DirtyDraftHostKind =
  | 'mail_composer'
  | 'note_editor'
  | 'scratchpad'
  | 'task_detail'
  | 'drive_markdown';

export interface DirtyDraftStatus {
  /** Human-readable name surfaced if reload confirmation is needed (e.g. "Mail draft", "Scratchpad"). */
  readonly label: string;
  /** True when the editor currently has unsaved, unpersisted, conflicted, or failed changes. */
  readonly dirty: boolean;
  /** Optional short reason explaining why the draft is unsaved (e.g. "Could not save draft"). */
  readonly reason?: string | null;
}

export interface DirtyDraftParticipant {
  /** Stable unique registration ID for this mounted editor instance. */
  readonly id: string;
  readonly host: DirtyDraftHostKind;
  /**
   * Optional deduplication key for mirrored hosts backed by the same underlying document
   * (e.g. Notes `ScratchpadView` and tablet Workbench `ScratchpadView` both use `'scratchpad'`).
   */
  readonly dedupeKey?: string;
  /**
   * Whether this mounted editor instance is currently visible/active (default `true`).
   * When multiple participants share a `dedupeKey`, `flushAndCollectDirtyDrafts()`
   * prefers active participants and skips inactive mirrors so a hidden instance
   * cannot race with or overwrite newer edits from the visible editor.
   */
  readonly active?: boolean;
  /** Synchronous dirty inspection without triggering network or WebView I/O. */
  readonly getStatus: () => DirtyDraftStatus;
  /**
   * Optional async pre-reload flush hook.
   * Pulls any pending debounced WebView edits and attempts to save/queue them durably,
   * returning the resulting dirty status after the attempt.
   */
  readonly flushBeforeReload?: () => Promise<DirtyDraftStatus>;
}

export interface DirtyDraftSummaryItem {
  readonly id: string;
  readonly host: DirtyDraftHostKind;
  readonly dedupeKey: string;
  readonly label: string;
  readonly reason: string | null;
}

export interface DirtyDraftRegistry {
  register(participant: DirtyDraftParticipant): () => void;
  getDirtyDrafts(): readonly DirtyDraftSummaryItem[];
  hasDirtyDrafts(): boolean;
  flushAndCollectDirtyDrafts(): Promise<readonly DirtyDraftSummaryItem[]>;
  subscribe(listener: () => void): () => void;
  reset(): void;
}

const DEFAULT_HOST_LABELS: Readonly<Record<DirtyDraftHostKind, string>> = {
  mail_composer: 'Mail draft',
  note_editor: 'Note',
  scratchpad: 'Scratchpad',
  task_detail: 'Task description',
  drive_markdown: 'Markdown file',
};

function normalizeErrorReason(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error.trim();
  }
  return 'Could not save changes';
}

function normalizeLabel(label: string | null | undefined, host: DirtyDraftHostKind): string {
  const trimmed = typeof label === 'string' ? label.trim() : '';
  return trimmed.length > 0 ? trimmed : DEFAULT_HOST_LABELS[host];
}

function normalizeReason(reason: string | null | undefined): string | null {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
}

function safeReadStatus(participant: DirtyDraftParticipant): DirtyDraftStatus {
  try {
    return participant.getStatus();
  } catch (error) {
    return {
      label: DEFAULT_HOST_LABELS[participant.host],
      dirty: true,
      reason: normalizeErrorReason(error),
    };
  }
}

function deduplicateDirtyItems(
  items: readonly DirtyDraftSummaryItem[],
): readonly DirtyDraftSummaryItem[] {
  const byKey = new Map<string, DirtyDraftSummaryItem>();
  for (const item of items) {
    const existing = byKey.get(item.dedupeKey);
    if (!existing) {
      byKey.set(item.dedupeKey, item);
    } else if (!existing.reason && item.reason) {
      byKey.set(item.dedupeKey, { ...existing, reason: item.reason });
    }
  }
  return [...byKey.values()];
}

export function createDirtyDraftRegistry(): DirtyDraftRegistry {
  const participants = new Map<string, DirtyDraftParticipant>();
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener();
      }
    }
  }

  function register(participant: DirtyDraftParticipant): () => void {
    participants.set(participant.id, participant);
    notify();
    return () => {
      if (participants.get(participant.id) === participant) {
        participants.delete(participant.id);
        notify();
      }
    };
  }

  function getDirtyDrafts(): readonly DirtyDraftSummaryItem[] {
    const dirty: DirtyDraftSummaryItem[] = [];
    for (const participant of [...participants.values()]) {
      const status = safeReadStatus(participant);
      if (!status.dirty) {
        continue;
      }
      dirty.push({
        id: participant.id,
        host: participant.host,
        dedupeKey: participant.dedupeKey ?? participant.id,
        label: normalizeLabel(status.label, participant.host),
        reason: normalizeReason(status.reason),
      });
    }
    return deduplicateDirtyItems(dirty);
  }

  function hasDirtyDrafts(): boolean {
    return getDirtyDrafts().length > 0;
  }

  async function flushParticipant(
    participant: DirtyDraftParticipant,
  ): Promise<DirtyDraftSummaryItem | null> {
    if (!participant.flushBeforeReload) {
      const status = safeReadStatus(participant);
      if (!status.dirty) {
        return null;
      }
      return {
        id: participant.id,
        host: participant.host,
        dedupeKey: participant.dedupeKey ?? participant.id,
        label: normalizeLabel(status.label, participant.host),
        reason: normalizeReason(status.reason),
      };
    }

    try {
      const status = await participant.flushBeforeReload();
      if (!status.dirty) {
        return null;
      }
      return {
        id: participant.id,
        host: participant.host,
        dedupeKey: participant.dedupeKey ?? participant.id,
        label: normalizeLabel(status.label, participant.host),
        reason: normalizeReason(status.reason),
      };
    } catch (error) {
      const fallback = safeReadStatus(participant);
      return {
        id: participant.id,
        host: participant.host,
        dedupeKey: participant.dedupeKey ?? participant.id,
        label: normalizeLabel(fallback.label, participant.host),
        reason: normalizeErrorReason(error),
      };
    }
  }

  async function flushAndCollectDirtyDrafts(): Promise<readonly DirtyDraftSummaryItem[]> {
    const snapshot = [...participants.values()];
    const groups = new Map<string, DirtyDraftParticipant[]>();
    for (const participant of snapshot) {
      const key = participant.dedupeKey ?? participant.id;
      const group = groups.get(key);
      if (group) {
        group.push(participant);
      } else {
        groups.set(key, [participant]);
      }
    }

    const groupResults = await Promise.all(
      [...groups.values()].map(async (group): Promise<readonly DirtyDraftSummaryItem[]> => {
        const activeMembers = group.filter((member) => member.active !== false);
        const targets = activeMembers.length > 0 ? activeMembers : [group[0]!];
        const dirtyInGroup: DirtyDraftSummaryItem[] = [];
        for (const target of targets) {
          const item = await flushParticipant(target);
          if (item) {
            dirtyInGroup.push(item);
          }
        }
        return dirtyInGroup;
      }),
    );

    const dirtyItems = groupResults.flat();
    return deduplicateDirtyItems(dirtyItems);
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function reset(): void {
    if (participants.size === 0) {
      return;
    }
    participants.clear();
    notify();
  }

  return {
    register,
    getDirtyDrafts,
    hasDirtyDrafts,
    flushAndCollectDirtyDrafts,
    subscribe,
    reset,
  };
}

/**
 * Default process-wide dirty-draft registry wired across all 5 mobile editor hosts
 * (`MailComposerHost`, `NoteEditorPane`, `ScratchpadView`, `TaskDetailPane`,
 * `MarkdownFilePreview`) and consumed by both the dogfood update banner (#1565)
 * and User Settings App version reload control (#1566).
 */
export const sharedDirtyDraftRegistry: DirtyDraftRegistry = createDirtyDraftRegistry();

export interface UseDirtyDraftGuardOptions {
  readonly host: DirtyDraftHostKind;
  readonly enabled?: boolean;
  readonly dedupeKey?: string;
  /** Whether this mounted editor instance is currently visible/active (default `true`). */
  readonly active?: boolean;
  readonly getStatus: () => DirtyDraftStatus;
  readonly flushBeforeReload?: () => Promise<DirtyDraftStatus>;
  readonly registry?: DirtyDraftRegistry;
}

/**
 * Registers an active editor host in the shared dirty-draft registry without
 * causing churn on re-renders. Unregisters cleanly on unmount or when `enabled` is false.
 */
export function useDirtyDraftGuard(options: UseDirtyDraftGuardOptions): void {
  const {
    host,
    enabled = true,
    dedupeKey,
    active = true,
    getStatus,
    flushBeforeReload,
    registry = sharedDirtyDraftRegistry,
  } = options;
  const instanceId = useId();
  const latestRef = useRef({ active, getStatus, flushBeforeReload });

  useLayoutEffect(() => {
    latestRef.current = { active, getStatus, flushBeforeReload };
  });

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    const participant: DirtyDraftParticipant = {
      id: `${host}:${instanceId}`,
      host,
      ...(dedupeKey ? { dedupeKey } : {}),
      get active() {
        return latestRef.current.active;
      },
      getStatus: () => latestRef.current.getStatus(),
      flushBeforeReload: async () => {
        const flush = latestRef.current.flushBeforeReload;
        if (!flush) {
          return latestRef.current.getStatus();
        }
        return flush();
      },
    };
    return registry.register(participant);
  }, [dedupeKey, enabled, host, instanceId, registry]);
}
