import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { preferencesQuery } from '../../api/queries';
import { showToast } from '../../components/ui/toast';
import { useCompose } from '../../mail/compose/store';
import { useCreateTask } from '../api/mutations';
import type { QuickAddSubmitPayload, TaskQuickAddPrefill } from '../quick-add';
import {
  floatChannel,
  getPopoutWindow,
  postFloatMessage,
  setPopoutWindow,
  shouldShowAddedToInboxFlash,
  toSerializablePrefill,
  useTaskFloatStore,
  type FloatChannelMessage,
  type ResolvedFloatSource,
} from '../task-float-store';

const FLASH_DURATION_MS = 5000;

export interface UseFloatQuickAddParams {
  userID: string;
  mode: 'in-tab' | 'window';
  inTasks: boolean;
  isVisible: boolean;
  isCollapsed: boolean;
  isNarrowForCompose: boolean;
  composeDockedOpen: boolean;
  prefsTasksFloatShown: boolean | undefined;
  inboxColumnID: string | undefined;
  resolvedSource: ResolvedFloatSource;
  today: string;
  rootRef: RefObject<HTMLElement | null>;
  persistShown: (nextShown: boolean) => void;
}

export function useFloatQuickAdd({
  userID,
  mode,
  inTasks,
  isVisible,
  isCollapsed,
  isNarrowForCompose,
  composeDockedOpen,
  prefsTasksFloatShown,
  inboxColumnID,
  resolvedSource,
  today,
  rootRef,
  persistShown,
}: UseFloatQuickAddParams) {
  const queryClient = useQueryClient();
  const createTask = useCreateTask(userID);

  const setView = useTaskFloatStore((s) => s.setView);
  const popoutOpen = useTaskFloatStore((s) => s.popoutOpen);
  const setPopoutOpen = useTaskFloatStore((s) => s.setPopoutOpen);
  const focusQuickAddRequest = useTaskFloatStore((s) => s.focusQuickAddRequest);
  const requestFocusQuickAdd = useTaskFloatStore((s) => s.requestFocusQuickAdd);
  const clearFocusQuickAddRequest = useTaskFloatStore((s) => s.clearFocusQuickAddRequest);
  const quickAddRequest = useTaskFloatStore((s) => s.quickAddRequest);
  const clearQuickAddRequest = useTaskFloatStore((s) => s.clearQuickAddRequest);

  const quickAddInputRef = useRef<HTMLInputElement>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);

  const [quickAddSeed, setQuickAddSeed] = useState('');
  const [quickAddPrefill, setQuickAddPrefill] = useState<TaskQuickAddPrefill | null>(null);
  const [quickAddKey, setQuickAddKey] = useState(0);
  const [flash, setFlash] = useState<{ ref: string; title: string } | null>(null);

  // Clear any pending "added to Inbox" flash timer on unmount or user change.
  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== undefined) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, [userID]);

  const clearFlash = useCallback(() => {
    setFlash(null);
    if (flashTimerRef.current !== undefined) {
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = undefined;
    }
  }, []);

  const focusQuickAdd = useCallback(() => {
    const existing =
      quickAddInputRef.current ??
      rootRef.current?.querySelector<HTMLInputElement>('.tasks-quick-add input');
    if (existing && existing.isConnected) {
      existing.focus();
      return;
    }
    requestAnimationFrame(() => {
      const input =
        quickAddInputRef.current ??
        rootRef.current?.querySelector<HTMLInputElement>('.tasks-quick-add input');
      input?.focus();
    });
  }, [rootRef]);

  // Cross-tab BroadcastChannel sync for the standalone /tasks/float pop-out window.
  // In-tab BroadcastChannel sync is owned by TaskFloatBar.
  useEffect(() => {
    const channel = floatChannel;
    if (!channel || mode !== 'window') return;
    const onMessage = (event: MessageEvent<unknown>) => {
      const msg = event.data as Partial<FloatChannelMessage> | null;
      if (!msg || typeof msg !== 'object' || msg.userID !== userID) return;
      if (msg.type === 'prefs-updated') {
        void queryClient.invalidateQueries({ queryKey: preferencesQuery(userID).queryKey });
        return;
      }
      if (msg.type === 'popout-ping') {
        postFloatMessage({ type: 'popout-pong', userID });
      } else if (msg.type === 'focus-quick-add') {
        window.focus();
        if (msg.prefill) {
          setQuickAddPrefill(msg.prefill);
          setQuickAddSeed(msg.prefill.title ?? '');
          setQuickAddKey((k) => k + 1);
        } else if (typeof msg.seed === 'string') {
          setQuickAddPrefill(null);
          setQuickAddSeed(msg.seed);
          setQuickAddKey((k) => k + 1);
        }
        focusQuickAdd();
      }
    };
    channel.addEventListener('message', onMessage);
    return () => {
      channel.removeEventListener('message', onMessage);
    };
  }, [focusQuickAdd, mode, queryClient, userID]);

  // Clear any transient quick-add seed when collapsed or hidden so remounting never resurrects stale text.
  useEffect(() => {
    if (!isVisible || isCollapsed) {
      setQuickAddSeed('');
      setQuickAddPrefill(null);
    }
  }, [isCollapsed, isVisible]);

  // Consume pending quick-add focus requests from TaskFloatBar (e.g. bar click, `]`, or `+ New` after lazy mount).
  useEffect(() => {
    if (mode !== 'in-tab' || focusQuickAddRequest === 0) return;
    if (!isVisible || isCollapsed) return;
    clearFocusQuickAddRequest(focusQuickAddRequest);
    focusQuickAdd();
  }, [clearFocusQuickAddRequest, focusQuickAdd, focusQuickAddRequest, isCollapsed, isVisible, mode]);

  // Handle `+ New` -> New task and `create:task ...` outside `/tasks`.
  useEffect(() => {
    if (mode !== 'in-tab' || !quickAddRequest) return;
    if (inTasks) {
      clearQuickAddRequest(quickAddRequest.id);
      return;
    }
    const req = quickAddRequest;
    clearQuickAddRequest(req.id);

    if (popoutOpen) {
      const popup = getPopoutWindow();
      if (popup?.closed) {
        setPopoutWindow(null);
        setPopoutOpen(false);
      } else {
        postFloatMessage({
          type: 'focus-quick-add',
          userID,
          seed: req.seed,
          prefill: toSerializablePrefill(req.prefill),
        });
        popup?.focus();
        return;
      }
    }

    const currentShown = useTaskFloatStore.getState().shownOverride ?? prefsTasksFloatShown ?? true;
    if (!currentShown) {
      persistShown(true);
    }
    const currentView = useTaskFloatStore.getState().view;
    if (currentView === 'minimized') {
      setView('docked', userID);
    }
    if (isNarrowForCompose && composeDockedOpen) {
      useCompose.getState().setView('minimized');
    }
    if (req.prefill) {
      setQuickAddPrefill(req.prefill);
      setQuickAddSeed(req.prefill.title ?? '');
      setQuickAddKey((k) => k + 1);
    } else if (req.seed) {
      setQuickAddPrefill(null);
      setQuickAddSeed(req.seed);
      setQuickAddKey((k) => k + 1);
    }
    requestFocusQuickAdd();
  }, [
    clearQuickAddRequest,
    composeDockedOpen,
    inTasks,
    isNarrowForCompose,
    mode,
    persistShown,
    popoutOpen,
    prefsTasksFloatShown,
    quickAddRequest,
    requestFocusQuickAdd,
    setPopoutOpen,
    setView,
    userID,
  ]);

  const handleQuickAddSubmit = useCallback(
    async (payload: QuickAddSubmitPayload): Promise<boolean> => {
      try {
        const created = await createTask.mutateAsync({
          ...payload.createExtras,
          title: payload.title,
          ...(inboxColumnID ? { column_id: inboxColumnID } : {}),
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          ...(payload.resolvedLinks.length > 0 ? { links: payload.resolvedLinks } : {}),
          ...(payload.waitingOn.length > 0 ? { waiting_on: payload.waitingOn } : {}),
          ...(payload.dueDate ? { due_date: payload.dueDate } : {}),
          ...(payload.dueTime ? { due_time: payload.dueTime } : {}),
        });
        setQuickAddSeed('');
        setQuickAddPrefill(null);
        if (shouldShowAddedToInboxFlash(resolvedSource, created, today)) {
          setFlash({ ref: created.ref, title: created.title });
          if (flashTimerRef.current !== undefined) window.clearTimeout(flashTimerRef.current);
          flashTimerRef.current = window.setTimeout(() => {
            setFlash(null);
            flashTimerRef.current = undefined;
          }, FLASH_DURATION_MS);
        }
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createTask, inboxColumnID, resolvedSource, today],
  );

  return {
    quickAddInputRef,
    quickAddSeed,
    quickAddPrefill,
    setQuickAddPrefill,
    quickAddKey,
    flash,
    clearFlash,
    focusQuickAdd,
    handleQuickAddSubmit,
  };
}
