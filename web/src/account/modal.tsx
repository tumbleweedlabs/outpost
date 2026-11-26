import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export function AccountModal({ title, testID, close, children }: {
  title: string; testID: string; close: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => { element.close(); };
  }, []);

  return (
    <dialog ref={dialog} className="account-dialog" aria-labelledby={titleID} data-testid={testID}
      onClose={(event) => { if (!event.currentTarget.open) close(); }}>
      <h1 id={titleID}>{title}</h1>
      {children}
    </dialog>
  );
}

export function ConfirmButton({ children, title, description, confirm, disabled }: {
  children: ReactNode; title: string; description: ReactNode; confirm: () => void; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="secondary-button" disabled={disabled} onClick={() => setOpen(true)}>{children}</button>
      {open && <AccountModal title={title} testID="account-confirmation" close={() => setOpen(false)}>
        <p>{description}</p>
        <div className="account-actions">
          <button type="button" className="secondary-button" autoFocus onClick={() => setOpen(false)}>Cancel</button>
          <button type="button" className="primary-button" onClick={() => {
            setOpen(false);
            confirm();
          }}>{children}</button>
        </div>
      </AccountModal>}
    </>
  );
}
