import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';

interface DialogProps {
  title: string;
  testID: string;
  close: () => void;
  initialFocus?: React.RefObject<HTMLElement | null>;
  finalFocus?: React.RefObject<HTMLElement | null>;
  children: ReactNode;
}

export function Dialog({ title, testID, close, initialFocus, finalFocus, children }: DialogProps) {
  return (
    <BaseDialog.Root open onOpenChange={(open) => { if (!open) close(); }}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="dialog-backdrop" />
        <BaseDialog.Popup className="dialog" data-testid={testID} initialFocus={initialFocus} finalFocus={finalFocus}>
          <div className="dialog-heading">
            <BaseDialog.Title>{title}</BaseDialog.Title>
            <BaseDialog.Close className="icon-button" aria-label="Close dialog"><X aria-hidden="true" size={17} /></BaseDialog.Close>
          </div>
          {children}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
