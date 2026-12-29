/*
 * Admin settings as rows: a label, the current value in plain words, and a
 * control. On/off and pick-one settings change in the row and save at once;
 * typed values open a small dialog with its own Save (EditSettingDialog).
 *
 *   <SettingRows title="Sharing" testID="admin-sharing">
 *     <SettingRow label="Share links expire after" value="7 days" restart={false}
 *       action={<EditButton label="Share link expiry" onClick={...} />} />
 *   </SettingRows>
 */
import { Lock, RotateCw } from 'lucide-react';
import { useId, type FormEvent, type ReactNode } from 'react';
import { ActionError, SubmitButton, useAction } from '../account/controls';
import { Dialog } from '../components/ui/dialog';

export function SettingRows({
  title,
  description,
  testID,
  children,
  headingID,
}: {
  title: string;
  description?: ReactNode;
  testID?: string;
  headingID?: string;
  children: ReactNode;
}) {
  const fallbackID = useId();
  const id = headingID ?? fallbackID;
  return (
    <section className="admin-setting-rows" aria-labelledby={id} data-testid={testID}>
      <h2 id={id}>{title}</h2>
      {description && <p className="muted">{description}</p>}
      <dl>{children}</dl>
    </section>
  );
}

export function SettingRow({
  label,
  value,
  hint,
  managed,
  restart,
  action,
  testID,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  /** Set in the server's config file or environment, so read-only here. */
  managed?: boolean;
  /** The saved value takes effect after Outpost restarts. */
  restart?: boolean;
  action?: ReactNode;
  testID?: string;
}) {
  return (
    <div className="admin-setting-row" data-testid={testID}>
      <dt>{label}</dt>
      <dd className="admin-setting-value">
        <span>{value}</span>
        {hint && <small className="muted">{hint}</small>}
        {(managed || restart) && (
          <span className="admin-setting-badges">
            {managed && (
              <span className="admin-setting-badge">
                <Lock size={12} aria-hidden="true" />
                Managed by config
              </span>
            )}
            {restart && (
              <span className="admin-setting-badge">
                <RotateCw size={12} aria-hidden="true" />
                Applies after restart
              </span>
            )}
          </span>
        )}
      </dd>
      {action && !managed && <dd className="admin-setting-action">{action}</dd>}
    </div>
  );
}

/** An Edit button that opens a setting's dialog. */
export function EditButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      className="secondary-button"
      aria-label={'Edit ' + label.toLowerCase()}
      onClick={onClick}
    >
      Edit
    </button>
  );
}

/**
 * A small dialog that edits one setting or a group. `save` runs inside the
 * identity check; the dialog closes when it resolves.
 */
export function EditSettingDialog({
  title,
  testID,
  close,
  save,
  children,
  saveLabel = 'Save',
  sensitive = true,
}: {
  title: string;
  testID: string;
  close: () => void;
  /** Resolving to `false` keeps the dialog open (a confirm step took over). */
  save: (form: FormData) => Promise<unknown>;
  children: ReactNode;
  saveLabel?: string;
  /** Says the save may ask for the admin's password first. */
  sensitive?: boolean;
}) {
  const action = useAction();
  const formID = useId();
  return (
    <Dialog variant="account" title={title} testID={testID} close={close}>
      <form
        id={formID}
        className="account-form admin-setting-form"
        noValidate={false}
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          void action.run(async () => {
            if ((await save(form)) !== false) close();
          });
        }}
      >
        {children}
        {sensitive && (
          <p className="muted admin-setting-sensitive">
            <Lock size={13} aria-hidden="true" />
            You may be asked for your password before this saves.
          </p>
        )}
        <ActionError error={action.error} />
        <div className="admin-setting-form-actions">
          <button type="button" className="secondary-button" onClick={close}>
            Cancel
          </button>
          <SubmitButton pending={action.pending}>{saveLabel}</SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}

/** "Set · Change" for a secret: whether one is stored, never its value. */
export function secretState(set: boolean) {
  return set ? 'Set' : 'Not set';
}
