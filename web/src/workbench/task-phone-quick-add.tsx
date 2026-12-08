import { X } from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useRef } from 'react';
import { showToast } from '../components/ui/toast';
import { useCreateTask } from '../tasks/api/mutations';
import {
  TaskQuickAdd,
  type QuickAddSubmitPayload,
  type TaskQuickAddPrefill,
} from '../tasks/quick-add';

export interface TaskPhoneQuickAddDialogProps {
  userID: string;
  open: boolean;
  seed: string;
  prefill: TaskQuickAddPrefill | null;
  today: string;
  timeFormat: '12h' | '24h';
  inboxColumnID?: string;
  onClose: () => void;
  onOpenTask: (ref: string) => void;
}

export function TaskPhoneQuickAddDialog({
  userID,
  open,
  seed,
  prefill,
  today,
  timeFormat,
  inboxColumnID,
  onClose,
  onOpenTask,
}: TaskPhoneQuickAddDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const headingID = useId();
  const pressedOutsideRef = useRef(false);
  const createTask = useCreateTask(userID);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleSubmit = useCallback(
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
        onClose();
        showToast({
          id: 'tasks-phone-quick-add',
          message: `Added to Inbox · ${created.ref}`,
          detail: created.title,
          action: {
            label: 'Open',
            run: () => onOpenTask(created.ref),
          },
        });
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
    [createTask, inboxColumnID, onClose, onOpenTask],
  );

  const isOutside = (event: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };

  return (
    <dialog
      ref={dialogRef}
      className="task-phone-quick-add-dialog"
      data-testid="task-phone-quick-add"
      aria-labelledby={headingID}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current = isOutside(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        if (pressedOutsideRef.current && isOutside(event, event.currentTarget)) {
          onClose();
        }
        pressedOutsideRef.current = false;
      }}
    >
      {open && (
        <>
          <div className="task-phone-quick-add-head">
            <h2 id={headingID}>New task</h2>
            <button
              type="button"
              className="icon-button"
              aria-label="Close"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="task-phone-quick-add-body">
            <TaskQuickAdd
              userID={userID}
              today={today}
              timeFormat={timeFormat}
              placeholder="Add to Inbox… try fri or #home"
              ariaLabel="Add a task to Inbox"
              initialValue={seed}
              prefill={prefill}
              autoFocus
              inputRef={inputRef}
              testID="task-phone-quick-add-input"
              onSubmit={handleSubmit}
              onClose={onClose}
            />
            <div className="task-phone-quick-add-footer">
              <p className="task-phone-quick-add-hint">Adds to Inbox</p>
              <button
                type="button"
                className="primary-button"
                data-testid="task-phone-quick-add-submit"
                disabled={createTask.isPending}
                onClick={() => {
                  const form = inputRef.current?.form;
                  form?.requestSubmit();
                }}
              >
                Add task
              </button>
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}
