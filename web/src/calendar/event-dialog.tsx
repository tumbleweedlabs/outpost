import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { ArrowLeft, Mail } from 'lucide-react';
import { Popover } from '../components/ui/popover';
import { Sheet } from '../components/ui/sheet';
import {
  PHONE_OVERLAY_CLASSES,
  usePhoneNativeDialog,
} from '../components/ui/use-phone-native-dialog';
import { useIsPhone } from '../lib/phone';
import { useContainerKeyDown } from '../lib/use-container-key-down';
import type { MailIdentity } from '../mail/identities';
import {
  calendarNotificationTarget,
  useReportOpenNotificationTarget,
} from '../notifications/web-push';
import { isShellNavigationEvent } from '../shell/chrome';
import type { AddToTasksQuickAddExtra } from '../tasks/add-to-tasks';
import type { CalendarResource, TimeFormat } from './dates';
import { EventConfirmationsView } from './event-confirmations-view';
import { EventDetailsActions, EventDetailsView } from './event-details-view';
import {
  buildEventConfirmationViewModel,
  buildEventDetailsBindings,
  buildEventEditorProps,
  buildQuickEditFormProps,
  deriveEventDialogMeta,
  isDialogOverlayMode,
  resolveFocusCueElement,
  useEventDialogRefs,
  type SessionDispatch,
} from './event-dialog-models';
import { EventEditorView } from './event-editor-view';
import {
  isEditorDirtyForPhoneBack,
  isQuickEditDirty,
  type CalendarEventSessionState,
  type CalendarEventSessionStore,
} from './event-session';
import { QuickEventForm } from './quick-create';

export interface EventDialogProps {
  session: CalendarEventSessionState;
  store: CalendarEventSessionStore;
  dispatch: SessionDispatch;
  userID: string;
  calendars: readonly CalendarResource[];
  senders?: readonly MailIdentity[];
  timeZones: string[];
  format: TimeFormat;
  anchor?: HTMLElement | null;
  addToTasksExtra?: AddToTasksQuickAddExtra;
  onDraftEditorOpenChange?: (open: boolean) => void;
}

export function EventDialog({
  session,
  store,
  dispatch,
  userID,
  calendars,
  senders,
  timeZones,
  format,
  anchor,
  addToTasksExtra,
  onDraftEditorOpenChange,
}: EventDialogProps) {
  const id = useId();
  const formId = `${id}-form`;
  const { active } = session;
  const isPhone = useIsPhone();
  const meta = deriveEventDialogMeta(session, calendars, format);
  const { visible, pending, selection, writable, wholeSeries, readOnly, title, activeError } = meta;

  const dialog = useRef<HTMLDialogElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const popoverContentRef = useRef<HTMLDivElement | null>(null);
  const [portalMountTick, setPortalMountTick] = useState(0);
  const keepModalOpenRef = useRef(false);
  const cancelHandledRef = useRef(false);
  const programmaticCloseCountRef = useRef(0);
  const lastFocusedSeqRef = useRef(0);
  const lastInstanceIDRef = useRef(session.activeInstanceID);
  const refs = useEventDialogRefs();

  if (lastInstanceIDRef.current !== session.activeInstanceID) {
    lastInstanceIDRef.current = session.activeInstanceID;
    refs.lastRespondedStatus.current = null;
  }

  useReportOpenNotificationTarget(
    visible && selection !== 'new'
      ? calendarNotificationTarget(selection.id, selection.recurrence_id)
      : null,
  );

  const inPopover =
    visible &&
    (active.kind === 'details' || (active.kind === 'quickForm' && active.variant === 'edit'));
  const draftEditor = visible && active.kind === 'editor';
  const full = active.kind === 'editor' && active.expanded;
  const isPhonePage = isPhone && draftEditor;
  const isPhoneSheet = isPhone && visible && !inPopover && !draftEditor;
  const useModalDialog = visible && !inPopover && (!draftEditor || isPhone);
  const inPopoverRef = useRef(inPopover);
  inPopoverRef.current = inPopover;
  const useModalDialogRef = useRef(useModalDialog);
  useModalDialogRef.current = useModalDialog;

  useEffect(() => {
    onDraftEditorOpenChange?.(!isPhone && draftEditor);
    return () => onDraftEditorOpenChange?.(false);
  }, [draftEditor, isPhone, onDraftEditorOpenChange]);

  const setPopoverContentNode = useCallback((node: HTMLDivElement | null) => {
    const wasMounted = popoverContentRef.current !== null;
    popoverContentRef.current = node;
    if (node && !wasMounted) setPortalMountTick((tick) => tick + 1);
  }, []);

  const closeProgrammatically = useCallback((element: HTMLDialogElement) => {
    if (!element.open) return;
    if (element.isConnected) programmaticCloseCountRef.current += 1;
    element.close();
  }, []);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element || !element.isConnected || !visible || inPopover) return;
    if (useModalDialog) {
      if (element.open && !element.matches(':modal')) closeProgrammatically(element);
      if (!element.open) element.showModal();
    } else {
      if (element.matches(':modal')) closeProgrammatically(element);
      if (!element.open) element.show();
    }
    return () => {
      if (element.open) closeProgrammatically(element);
    };
  }, [visible, inPopover, useModalDialog, draftEditor, isPhone, closeProgrammatically]);

  // Runs strictly after dialog show()/showModal() and after portalled Popover/Sheet content mounts,
  // consuming each monotonic focusCue seq once so subsequent field edits never steal focus.
  const focusCue = session.focusCue;
  useLayoutEffect(() => {
    if (!visible || !focusCue || focusCue.seq === lastFocusedSeqRef.current) return;
    if (focusCue.target === 'calendar-grid') {
      lastFocusedSeqRef.current = focusCue.seq;
      return;
    }
    const root: HTMLElement | null = inPopover ? popoverContentRef.current : dialog.current;
    if (!root) return;
    lastFocusedSeqRef.current = focusCue.seq;
    resolveFocusCueElement(focusCue, root, refs)?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- consume each monotonic focusCue seq once after overlay mount/transition
  }, [visible, inPopover, active.kind, portalMountTick, focusCue?.seq]);

  const dismiss = useCallback(() => {
    if (!pending) dispatch({ type: 'dismiss', reason: 'cancel' });
  }, [dispatch, pending]);

  const handlePhoneBack = useCallback((): boolean | void => {
    if (inPopover) return;
    if (pending) return false;
    if (
      active.kind === 'editor' &&
      isEditorDirtyForPhoneBack(active) &&
      active.fields.summary.trim() !== '' &&
      (active.fields.allDay || (active.inputValidity.start && active.inputValidity.end)) &&
      formRef.current &&
      !formRef.current.checkValidity()
    ) {
      formRef.current.reportValidity();
      return false;
    }
    dispatch({ type: 'phoneBack' });
    if (isDialogOverlayMode(store.getState().session.active)) return false;
  }, [active, dispatch, inPopover, pending, store]);

  const phoneOverlay = usePhoneNativeDialog({
    open: visible && !inPopover,
    dialogRef: dialog,
    phoneForm: draftEditor ? 'page' : 'sheet',
    busy: pending,
    dirty: active.kind === 'invite' ? true : undefined,
    autoCloseOnDismiss: false,
    onClose: dismiss,
    onBack: handlePhoneBack,
    onSwipeDismiss: () => {
      if (pending) return false;
      dismiss();
    },
  });

  const { setDialogRef } = phoneOverlay;
  const setDialogNode = useCallback(
    (node: HTMLDialogElement | null) => {
      setDialogRef(node);
      if (!node) {
        programmaticCloseCountRef.current = 0;
        keepModalOpenRef.current = false;
        cancelHandledRef.current = false;
      }
    },
    [setDialogRef],
  );

  const readKeyRef = useContainerKeyDown<HTMLDivElement>((key) => {
    if (
      (key.key !== 'Delete' && key.key !== 'Backspace') ||
      key.defaultPrevented ||
      key.altKey ||
      key.ctrlKey ||
      key.metaKey
    )
      return;
    if (active.kind !== 'details' || pending) return;
    if (
      key.target instanceof HTMLElement &&
      key.target.closest('input, textarea, select, [contenteditable="true"]')
    )
      return;
    key.preventDefault();
    dispatch({ type: 'pressDeleteKey' });
  }, setPopoverContentNode);

  if (!visible) return null;

  const handleSubmit = (formEvent: FormEvent<HTMLFormElement>) => {
    formEvent.preventDefault();
    if (pending) return;
    if (
      active.kind === 'editor' &&
      active.fields.summary.trim() !== '' &&
      formRef.current &&
      !formRef.current.checkValidity()
    ) {
      formRef.current.reportValidity();
      return;
    }
    dispatch({ type: 'submit' });
  };

  const handlePopoverOpenChange = (open: boolean, reason?: string, triggerEvent?: Event) => {
    if (open || pending || session.replacePrompt !== null) return;
    if (active.kind === 'quickForm' && active.variant === 'edit') {
      if (isShellNavigationEvent(reason, triggerEvent)) return;
      if (reason === 'escape-key') dispatch({ type: 'dismiss', reason: 'escape-key' });
      else dispatch({ type: 'clickAway' });
      return;
    }
    dispatch({ type: 'dismiss', reason: reason === 'escape-key' ? 'escape-key' : 'close-button' });
  };

  if (inPopover) {
    const quickForm =
      active.kind === 'quickForm' && active.variant === 'edit' ? (
        <div ref={setPopoverContentNode}>
          <QuickEventForm
            key={session.activeInstanceID}
            {...buildQuickEditFormProps({
              active,
              title,
              writable,
              format,
              pending,
              titleRef: refs.titleInput,
              dispatch,
            })}
          />
        </div>
      ) : null;

    if (isPhone && quickForm && active.kind === 'quickForm') {
      return (
        <Sheet
          title={title}
          testID="calendar-event-popover"
          phoneForm="sheet"
          dirty={pending || isQuickEditDirty(active.draft, active.before)}
          initialFocus={refs.titleInput}
          finalFocus={() => false}
          close={(reason) => {
            if (pending || session.replacePrompt !== null) return false;
            dispatch({
              type: 'dismiss',
              reason:
                reason === 'outside-press' || reason === 'swipe-down' ? 'close-button' : 'cancel',
            });
          }}
        >
          {quickForm}
        </Sheet>
      );
    }

    const { actionsProps, viewProps } = buildEventDetailsBindings({
      session,
      meta,
      dispatch,
      userID,
      calendars,
      format,
      isPhone,
      addToTasksExtra,
      refs,
      containerRef: readKeyRef,
    });
    const readActions = <EventDetailsActions {...actionsProps} />;

    if (isPhone) {
      return (
        <Sheet
          title={title}
          testID="calendar-event-popover"
          phoneForm="sheet"
          close={(reason) => handlePopoverOpenChange(false, reason)}
          initialFocus={undefined}
          finalFocus={() => false}
          trailing={readActions}
        >
          <EventDetailsView {...viewProps} />
        </Sheet>
      );
    }

    const popoverInitialFocus =
      active.kind === 'quickForm'
        ? refs.titleInput
        : focusCue?.target === 'edit-button'
          ? refs.editButton
          : focusCue?.target === 'delete-button'
            ? refs.deleteButton
            : focusCue?.target === 'propose-counter-button'
              ? refs.proposeCounterButton
              : refs.heading;

    return (
      <Popover
        label={title}
        open
        side={anchor ? 'right' : 'bottom'}
        align="start"
        anchor={() =>
          anchor?.isConnected
            ? anchor
            : (document.querySelector<HTMLElement>('.calendar-event[data-selected]') ??
              new DOMRect(window.innerWidth / 2 - 176, 96, 352, 0))
        }
        initialFocus={popoverInitialFocus}
        finalFocus={() => false}
        onOpenChange={handlePopoverOpenChange}
        className="calendar-event-popover"
        testID="calendar-event-popover"
      >
        {quickForm ? (
          <>
            <h2 id={id} ref={refs.heading} tabIndex={-1} className="sr-only">
              {title}
            </h2>
            {quickForm}
          </>
        ) : (
          <EventDetailsView
            {...viewProps}
            header={{ id, title, headingRef: refs.heading, actions: readActions }}
          />
        )}
      </Popover>
    );
  }

  const confirmationView = buildEventConfirmationViewModel({
    session,
    meta,
    dispatch,
    id,
    format,
    rawSenders: senders,
    refs,
    onCancel: dismiss,
  });
  const editorState = active.kind === 'editor' ? active : null;
  const inferredHint =
    editorState?.selection === 'new' &&
    editorState.seedInferred &&
    (editorState.variant === 'create' || editorState.variant === 'quick') ? (
      <p className="calendar-event-inferred-hint" data-testid="calendar-inferred-hint">
        <Mail size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>Suggested from email</span>
      </p>
    ) : null;

  const dialogClasses = [
    'calendar-event-dialog',
    full ? 'calendar-event-dialog-full' : '',
    isPhonePage ? PHONE_OVERLAY_CLASSES.page : isPhoneSheet ? PHONE_OVERLAY_CLASSES.sheet : '',
  ]
    .filter(Boolean)
    .join(' ');

  const dialogElement = (
    <dialog
      ref={setDialogNode}
      open={draftEditor && !isPhone ? true : undefined}
      data-draft-editor={draftEditor ? 'true' : undefined}
      data-phone-form={isPhonePage ? 'page' : isPhoneSheet ? 'sheet' : undefined}
      data-testid={active.kind === 'decline' ? 'calendar-decline-dialog' : undefined}
      className={dialogClasses}
      aria-labelledby={id}
      aria-describedby={
        active.kind === 'respondScope'
          ? `${id}-respond-desc`
          : active.kind === 'decline'
            ? `${id}-decline-desc`
            : undefined
      }
      onCancel={(cancelEvent) => {
        if (cancelEvent.target !== cancelEvent.currentTarget) return;
        cancelEvent.preventDefault();
        if (isPhone) {
          const el = cancelEvent.currentTarget;
          cancelHandledRef.current = true;
          keepModalOpenRef.current = handlePhoneBack() === false;
          queueMicrotask(() => {
            if (el.open) {
              cancelHandledRef.current = false;
              keepModalOpenRef.current = false;
            }
          });
        } else {
          dismiss();
        }
      }}
      onClose={(closeEvent) => {
        if (closeEvent.target !== closeEvent.currentTarget) return;
        if (programmaticCloseCountRef.current > 0) {
          programmaticCloseCountRef.current -= 1;
          return;
        }
        const el = closeEvent.currentTarget;
        const alreadyHandled = cancelHandledRef.current;
        cancelHandledRef.current = false;
        if (keepModalOpenRef.current) {
          keepModalOpenRef.current = false;
          if (!inPopoverRef.current && useModalDialogRef.current && !el.open) el.showModal();
          return;
        }
        if (alreadyHandled) return;
        if (isPhone && useModalDialogRef.current && handlePhoneBack() === false && !el.open) {
          el.showModal();
        }
      }}
      onPointerDown={phoneOverlay.dialogProps.onPointerDown}
      onPointerUp={phoneOverlay.dialogProps.onPointerUp}
      onKeyDown={
        draftEditor && !isPhone
          ? (keyEvent) => {
              if (
                keyEvent.key === 'Escape' &&
                !keyEvent.defaultPrevented &&
                !keyEvent.nativeEvent.isComposing
              ) {
                keyEvent.preventDefault();
                dismiss();
              }
            }
          : undefined
      }
    >
      {isPhoneSheet && (
        <div
          className={PHONE_OVERLAY_CLASSES.handle}
          aria-hidden="true"
          data-testid="calendar-event-sheet-handle"
        />
      )}
      {isPhonePage && (
        <header className={PHONE_OVERLAY_CLASSES.pageBar}>
          <button
            type="button"
            className="icon-button phone-page-back"
            aria-label="Back"
            data-testid="calendar-event-back"
            disabled={pending}
            onClick={() => {
              handlePhoneBack();
            }}
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
          <h2 id={id} ref={refs.heading} tabIndex={-1}>
            {title}
          </h2>
          <button
            type="submit"
            form={formId}
            className="primary-button"
            data-testid="calendar-event-save"
            disabled={pending || readOnly}
          >
            {wholeSeries ? 'Save series' : 'Save'}
          </button>
        </header>
      )}
      <div
        className={
          isPhonePage
            ? 'calendar-event-page-body'
            : isPhoneSheet
              ? 'calendar-event-sheet-body'
              : 'calendar-event-dialog-inner'
        }
      >
        {!isPhonePage ? (
          <div className="calendar-event-dialog-head">
            <h2 id={id} ref={refs.heading} tabIndex={-1}>
              {title}
            </h2>
            {inferredHint}
          </div>
        ) : (
          inferredHint
        )}
        {activeError && (
          <p role="alert" tabIndex={-1} ref={refs.errorMessage}>
            {activeError}
          </p>
        )}
        <form id={formId} ref={formRef} onSubmit={handleSubmit} aria-busy={pending}>
          <fieldset disabled={pending} className="calendar-event-fields" aria-label={title}>
            {confirmationView ? (
              <EventConfirmationsView view={confirmationView} cancelButtonRef={refs.cancelButton} />
            ) : (
              editorState && (
                <EventEditorView
                  key={session.activeInstanceID}
                  {...buildEventEditorProps({
                    session,
                    editorState,
                    meta,
                    dispatch,
                    userID,
                    timeZones,
                    format,
                    isPhonePage,
                    refs,
                    onCancel: dismiss,
                  })}
                />
              )
            )}
          </fieldset>
        </form>
      </div>
    </dialog>
  );

  return draftEditor && !isPhone ? (
    <div className="calendar-event-dialog-backdrop">{dialogElement}</div>
  ) : (
    dialogElement
  );
}
