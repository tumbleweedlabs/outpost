import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { preferencesQuery } from '../../api/queries';
import { showToast } from '../../components/ui/toast';
import { useCompose } from '../../mail/compose/store';
import { useMediaQuery } from '../../notes/use-media-query';
import { AddToTaskPickerHost, closeAddToExistingTaskPicker } from '../add-to-tasks';
import { useTaskColumns } from '../api/columns';
import { taskCountsQuery, useTasksTimezone } from '../api/counts';
import { useLocalToday, useTasksList } from '../api/queries';
import type { TasksView } from '../search-params';
import { TaskQuickAdd } from '../quick-add';
import { TaskSnoozeDialog } from '../snooze-menu';
import { TaskTagActionDialog } from '../tag-picker';
import { TaskDialogHost } from '../task-dialog';
import {
  getPopoutWindow,
  isTasksPath,
  NARROW_COMPOSE_MEDIA_QUERY,
  PHONE_MEDIA_QUERY,
  resolveFloatSource,
  setPopoutWindow,
  useSaveFloatPreferences,
  useTaskFloatStore,
  type TaskFloatView,
} from '../task-float-store';
import '../tasks.css';
import '../task-float.css';
import { useTaskFloatActions } from './actions';
import { FloatHeader } from './header';
import { TaskPhoneQuickAddDialog } from './phone-quick-add';
import { FloatRow } from './row';
import { useFloatQuickAdd } from './use-float-quick-add';

export interface TaskFloatSurfaceProps {
  userID: string;
  mode: 'in-tab' | 'window';
}

export function TaskFloatSurface({ userID, mode }: TaskFloatSurfaceProps) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const inTasks = isTasksPath(pathname);
  const isPhone = useMediaQuery(PHONE_MEDIA_QUERY);
  const isNarrowForCompose = useMediaQuery(NARROW_COMPOSE_MEDIA_QUERY);

  const view = useTaskFloatStore((s) => s.view);
  const setView = useTaskFloatStore((s) => s.setView);
  const expandStore = useTaskFloatStore((s) => s.expand);
  const popoutOpen = useTaskFloatStore((s) => s.popoutOpen);
  const setPopoutOpen = useTaskFloatStore((s) => s.setPopoutOpen);
  const openTaskRef = useTaskFloatStore((s) => s.openTaskRef);
  const setOpenTaskRef = useTaskFloatStore((s) => s.setOpenTaskRef);
  const shownOverride = useTaskFloatStore((s) => s.shownOverride);
  const setShownOverride = useTaskFloatStore((s) => s.setShownOverride);
  const sourceOverride = useTaskFloatStore((s) => s.sourceOverride);
  const setSourceOverride = useTaskFloatStore((s) => s.setSourceOverride);
  const requestFocusQuickAdd = useTaskFloatStore((s) => s.requestFocusQuickAdd);
  const phoneQuickAddOpen = useTaskFloatStore((s) => s.phoneQuickAddOpen);
  const phoneQuickAddSeed = useTaskFloatStore((s) => s.phoneQuickAddSeed);
  const phoneQuickAddPrefill = useTaskFloatStore((s) => s.phoneQuickAddPrefill);
  const closePhoneQuickAdd = useTaskFloatStore((s) => s.closePhoneQuickAdd);

  const composeSession = useCompose((s) => s.session);
  const composeView = useCompose((s) => s.view);

  const { data: prefs } = useQuery(preferencesQuery(userID));
  const savePrefs = useSaveFloatPreferences(userID, (err) => {
    showToast({
      message: 'Could not save Task List setting',
      detail: err instanceof Error ? err.message : undefined,
      tone: 'error',
    });
  });
  const today = useLocalToday(userID, useTasksTimezone(userID));
  const {
    toggleDone,
    snoozeTask,
    bulkTasks,
    handleToggleDone,
    handleSnoozeTask,
    handleApplyTags,
    snoozeDialog,
    setSnoozeDialog,
    tagDialog,
    setTagDialog,
    actionExtensions,
    timezone,
    weekStart,
    timeFormat,
  } = useTaskFloatActions(userID, today);

  const rootRef = useRef<HTMLElement>(null);

  // Close surface-local overlays when the route changes (TaskFloatBar clears store-level overlays).
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (mode !== 'in-tab') return;
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    closeAddToExistingTaskPicker();
    setSnoozeDialog(null);
    setTagDialog(null);
  }, [mode, pathname, setSnoozeDialog, setTagDialog]);

  const shown = mode === 'window' ? true : (shownOverride ?? prefs?.tasks_float_shown ?? true);
  const rawSource = sourceOverride ?? prefs?.tasks_float_source ?? 'today';

  const composeDockedOpen =
    mode === 'in-tab' &&
    composeSession !== null &&
    composeSession.placement === 'docked' &&
    composeView === 'docked';

  const autoFolded = mode === 'in-tab' && isNarrowForCompose && composeDockedOpen && view === 'docked';
  const effectiveView: TaskFloatView | 'window' =
    mode === 'window' ? 'window' : autoFolded ? 'minimized' : view;
  const isVisible =
    mode === 'window' || (!inTasks && !isPhone && shown && !popoutOpen);
  const isCollapsed = effectiveView === 'minimized';

  const columnsQuery = useTaskColumns(userID);
  const columns = useMemo(() => columnsQuery.data ?? [], [columnsQuery.data]);
  const inboxColumn = useMemo(() => columns.find((col) => col.role === 'inbox'), [columns]);
  const resolvedSource = useMemo(() => resolveFloatSource(rawSource, columns), [columns, rawSource]);

  const countsQuery = useQuery({
    ...taskCountsQuery(userID, timezone),
    enabled: mode === 'window' || (!inTasks && !isPhone),
  });
  const todayCount = countsQuery.data?.today_count ?? 0;

  const listViewToFetch: TasksView =
    resolvedSource.kind === 'today'
      ? 'today'
      : resolvedSource.kind === 'upcoming'
        ? 'upcoming'
        : 'board';

  const tasksQuery = useTasksList(userID, listViewToFetch, {
    enabled: isVisible && !isCollapsed,
  });

  const rows = useMemo(() => {
    const items = tasksQuery.data ?? [];
    if (resolvedSource.kind === 'column') {
      return items.filter(
        (t) => !t.parent_id && !t.deleted_at && !t.archived_at && t.column_id === resolvedSource.columnID,
      );
    }
    return items;
  }, [resolvedSource, tasksQuery.data]);

  const columnNameByID = useMemo(() => {
    const map = new Map<string, string>();
    for (const col of columns) map.set(col.id, col.name);
    return map;
  }, [columns]);

  const persistShown = useCallback(
    (nextShown: boolean) => {
      setShownOverride(nextShown);
      savePrefs.mutate({ tasks_float_shown: nextShown });
    },
    [savePrefs, setShownOverride],
  );

  const persistSource = useCallback(
    (nextSource: string) => {
      setSourceOverride(nextSource);
      savePrefs.mutate({ tasks_float_source: nextSource });
    },
    [savePrefs, setSourceOverride],
  );

  const {
    quickAddInputRef,
    quickAddSeed,
    quickAddPrefill,
    setQuickAddPrefill,
    quickAddKey,
    flash,
    clearFlash,
    focusQuickAdd,
    handleQuickAddSubmit,
  } = useFloatQuickAdd({
    userID,
    mode,
    inTasks,
    isVisible,
    isCollapsed,
    isNarrowForCompose,
    composeDockedOpen,
    prefsTasksFloatShown: prefs?.tasks_float_shown,
    inboxColumnID: inboxColumn?.id,
    resolvedSource,
    today,
    rootRef,
    persistShown,
  });

  // Move focus into the expanded sheet when entering expanded state so keyboard users stay inside the modal sheet.
  const prevEffectiveViewRef = useRef(effectiveView);
  useEffect(() => {
    const prev = prevEffectiveViewRef.current;
    prevEffectiveViewRef.current = effectiveView;
    if (isVisible && effectiveView === 'expanded' && prev !== 'expanded' && !openTaskRef) {
      focusQuickAdd();
    }
  }, [effectiveView, focusQuickAdd, isVisible, openTaskRef]);

  // Esc step-back while expanded even if focus moved outside the sheet (e.g. clicking backdrop/body).
  const handleStepBack = useCallback(() => {
    if (openTaskRef) return;
    if (effectiveView === 'expanded') {
      setView('docked', userID);
      focusQuickAdd();
      return;
    }
    if (mode === 'in-tab') {
      document.getElementById('workspace-main')?.focus();
    }
  }, [effectiveView, focusQuickAdd, mode, openTaskRef, setView, userID]);

  useEffect(() => {
    if (!isVisible || effectiveView !== 'expanded' || openTaskRef) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      handleStepBack();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [effectiveView, handleStepBack, isVisible, openTaskRef]);

  const handlePopOut = useCallback(() => {
    const popup = window.open('/tasks/float', 'outpost-tasks-float', 'popup,width=420,height=640');
    if (!popup) {
      showToast({
        message: 'Your browser blocked the new window. Allow pop-ups for Outpost and try again.',
        tone: 'error',
      });
      return;
    }
    setPopoutWindow(popup);
    setPopoutOpen(true);
    try {
      popup.addEventListener('beforeunload', () => {
        if (getPopoutWindow() === popup) setPopoutWindow(null);
        setPopoutOpen(false);
      });
    } catch {
      // BroadcastChannel handles closing if cross-context listener fails.
    }
  }, [setPopoutOpen]);

  const handleOpenBoard = useCallback(() => {
    if (mode === 'window') {
      if (window.opener && !window.opener.closed) {
        try {
          window.opener.location.href = '/tasks';
          window.opener.focus();
          return;
        } catch {
          // Fall through to opening in a tab.
        }
      }
      window.open('/tasks', '_blank');
      return;
    }
    void navigate({ to: '/tasks' });
  }, [mode, navigate]);

  const handleRestoreFromBar = useCallback(() => {
    if (isNarrowForCompose && composeDockedOpen) {
      useCompose.getState().setView('minimized');
    }
    setView('docked', userID);
    requestFocusQuickAdd();
  }, [composeDockedOpen, isNarrowForCompose, requestFocusQuickAdd, setView, userID]);

  const handleContainerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (openTaskRef) return;
      if (event.key === 'Tab' && effectiveView === 'expanded') {
        const root = rootRef.current;
        if (!root) return;
        const focusables = [
          ...root.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ].filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !root.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !root.contains(active)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) {
        return;
      }
      event.preventDefault();
      handleStepBack();
    },
    [effectiveView, handleStepBack, openTaskRef],
  );

  const dialogView: TasksView =
    resolvedSource.kind === 'today'
      ? 'today'
      : resolvedSource.kind === 'upcoming'
        ? 'upcoming'
        : 'board';

  return (
    <>
      {isVisible && effectiveView === 'expanded' && (
        <div
          className="task-float-backdrop"
          data-testid="task-float-backdrop"
          aria-hidden="true"
          onClick={() => setView('docked', userID)}
        />
      )}

      {isVisible && (
        <section
          ref={rootRef}
          className="task-float"
          data-testid="task-float"
          data-view={effectiveView}
          data-folded={autoFolded ? 'true' : undefined}
          role={effectiveView === 'expanded' ? 'dialog' : undefined}
          aria-modal={effectiveView === 'expanded' ? 'true' : undefined}
          aria-label="Task List"
          onKeyDown={handleContainerKeyDown}
        >
          <FloatHeader
            userID={userID}
            mode={mode}
            isCollapsed={isCollapsed}
            autoFolded={autoFolded}
            effectiveView={effectiveView}
            todayCount={todayCount}
            resolvedSourceValue={resolvedSource.value}
            columns={columns}
            hasInboxColumn={Boolean(inboxColumn)}
            onRestoreFromBar={handleRestoreFromBar}
            onSelectSource={persistSource}
            onMinimize={() => setView('minimized', userID)}
            onShrink={() => setView('docked', userID)}
            onExpand={() => expandStore(userID)}
            onPopOut={handlePopOut}
            onOpenBoard={handleOpenBoard}
            onHide={() => persistShown(false)}
          />

          {!isCollapsed && (
            <div className="task-float-body" data-testid="task-float-body">
              <TaskQuickAdd
                key={quickAddKey}
                userID={userID}
                today={today}
                timeFormat={timeFormat}
                placeholder="Add to Inbox… try fri or #home"
                ariaLabel="Add a task to Inbox"
                initialValue={quickAddSeed}
                prefill={quickAddPrefill}
                autoFocus={false}
                inputRef={quickAddInputRef}
                testID="task-float-quick-add"
                className="task-float-quick-add"
                onSubmit={handleQuickAddSubmit}
                onPrefillConsumed={() => setQuickAddPrefill(null)}
                onClose={handleStepBack}
              />

              {flash && (
                <button
                  type="button"
                  className="task-float-flash"
                  data-testid="task-float-flash"
                  onClick={() => {
                    const targetRef = flash.ref;
                    clearFlash();
                    setOpenTaskRef(targetRef);
                  }}
                >
                  Added to Inbox · {flash.ref}
                </button>
              )}

              <ul className="task-float-rows" data-testid="task-float-rows">
                {rows.map((task) => (
                  <FloatRow
                    key={task.id}
                    task={task}
                    today={today}
                    timeFormat={timeFormat}
                    expanded={effectiveView === 'expanded'}
                    upcoming={resolvedSource.kind === 'upcoming'}
                    columnName={columnNameByID.get(task.column_id)}
                    pendingToggle={toggleDone.isPending}
                    onOpen={(clicked) => setOpenTaskRef(clicked.ref)}
                    onToggleDone={handleToggleDone}
                  />
                ))}
                {!tasksQuery.isLoading && rows.length === 0 && (
                  <li className="task-float-empty" data-testid="task-float-empty">
                    Nothing here. Enjoy it.
                  </li>
                )}
              </ul>
            </div>
          )}
        </section>
      )}

      {mode === 'in-tab' && !inTasks && (
        <>
          <TaskPhoneQuickAddDialog
            userID={userID}
            open={phoneQuickAddOpen}
            seed={phoneQuickAddSeed}
            prefill={phoneQuickAddPrefill}
            today={today}
            timeFormat={timeFormat}
            inboxColumnID={inboxColumn?.id}
            onClose={closePhoneQuickAdd}
            onOpenTask={(ref) => setOpenTaskRef(ref)}
          />
          <AddToTaskPickerHost userID={userID} />
        </>
      )}

      {(mode === 'window' || !inTasks) && (
        <>
          <TaskDialogHost
            userID={userID}
            taskRef={openTaskRef}
            view={dialogView}
            today={today}
            columns={columns}
            contextTasks={rows}
            pendingToggle={toggleDone.isPending}
            paused={Boolean(snoozeDialog) || Boolean(tagDialog)}
            onNavigateTask={(nextRef) => setOpenTaskRef(nextRef)}
            onClose={() => setOpenTaskRef(null)}
            onToggleDone={handleToggleDone}
            actionExtensions={actionExtensions}
          />
          {tagDialog && (
            <TaskTagActionDialog
              userID={userID}
              targets={tagDialog.targets}
              pending={bulkTasks.isPending}
              onApply={(addTags, removeTags) => handleApplyTags(tagDialog.targets, addTags, removeTags)}
              onClose={() => setTagDialog(null)}
            />
          )}
          {snoozeDialog && (
            <TaskSnoozeDialog
              task={snoozeDialog.task}
              initialMode={snoozeDialog.mode}
              today={today}
              timezone={timezone}
              weekStart={weekStart}
              timeFormat={timeFormat}
              pending={snoozeTask.isPending}
              onSnooze={(dueDate, dueTime) => handleSnoozeTask(snoozeDialog.task, dueDate, dueTime)}
              onClose={() => setSnoozeDialog(null)}
            />
          )}
        </>
      )}
    </>
  );
}
