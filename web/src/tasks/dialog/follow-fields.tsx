import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import type { TaskFollow } from '../api/types';
import { FOLLOW_DIALOG_LEAD_OPTIONS, followDetachPrompt, formatFollowLead } from '../follow';
import './dialog.css';

export function FollowLeadField({
  follow,
  disabled = false,
  onChange,
  footer,
}: {
  follow: TaskFollow;
  disabled?: boolean;
  onChange: (days: number) => void;
  footer?: ReactNode;
}) {
  const selectID = useId();
  const currentDays = follow.show_days_before ?? 0;
  const hasCustom =
    currentDays > 0 && !FOLLOW_DIALOG_LEAD_OPTIONS.some((opt) => opt.days === currentDays);

  return (
    <div className="task-field" data-testid="task-follow-lead-field">
      <label className="task-field-label" htmlFor={selectID}>
        Show on Board from
      </label>
      <select
        id={selectID}
        aria-label="Show on Board from"
        data-testid="task-dialog-follow-lead"
        disabled={disabled}
        value={String(currentDays)}
        onChange={(event) => {
          const parsed = Number.parseInt(event.currentTarget.value, 10);
          if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 365) {
            onChange(parsed);
          }
        }}
      >
        {FOLLOW_DIALOG_LEAD_OPTIONS.map((opt) => (
          <option key={opt.days} value={String(opt.days)}>
            {opt.label}
          </option>
        ))}
        {hasCustom && (
          <option value={String(currentDays)}>{formatFollowLead(currentDays)}</option>
        )}
      </select>
      {footer}
    </div>
  );
}

export function FollowDetachConfirmDialog({
  follow,
  onCancel,
  onProceed,
}: {
  follow: TaskFollow;
  onCancel: () => void;
  onProceed: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleID = useId();
  const bodyID = useId();
  const prompt = followDetachPrompt(follow);
  const targetKindWord = follow.kind === 'birthday' ? 'birthday' : 'event';

  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!el.open) el.showModal();
    cancelRef.current?.focus();
    return () => {
      if (el.open) el.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="task-follow-detach-dialog"
      data-testid="task-follow-detach-dialog"
      aria-labelledby={titleID}
      aria-describedby={bodyID}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      onClose={(event) => {
        event.stopPropagation();
      }}
    >
      <h2 id={titleID} className="task-follow-detach-title">
        {prompt}
      </h2>
      <p id={bodyID} className="task-follow-detach-message">
        This task will use your date and won’t move if the {targetKindWord} changes. The {targetKindWord} itself won’t be changed.
      </p>
      <div className="task-follow-detach-actions">
        <button
          ref={cancelRef}
          type="button"
          className="secondary-button"
          data-testid="task-follow-detach-cancel"
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type="button"
          className="primary-button"
          data-testid="task-follow-detach-proceed"
          onClick={onProceed}
        >
          Proceed
        </button>
      </div>
    </dialog>
  );
}
