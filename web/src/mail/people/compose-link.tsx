import { Fragment, type ReactNode } from 'react';
import { formatRecipient } from '../compose/recipient-suggestions';
import { openCompose } from '../compose/store';
import './people.css';

// ComposeLink shows an email address that opens the Outpost composer, so
// every pillar writes mail the same way instead of handing off to mailto:.
// Inside a modal dialog, pass onOpen to close it: the composer outside a
// modal dialog cannot take focus while the dialog is open.
export function ComposeLink({
  address,
  name = '',
  className = 'compose-link',
  onOpen,
  children,
}: {
  address: string;
  name?: string;
  className?: string;
  onOpen?: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={className}
      title={`Write to ${address}`}
      onClick={() => {
        onOpen?.();
        void openCompose({ to: [formatRecipient({ name, address })] });
      }}
    >
      {children ?? address}
    </button>
  );
}

// ComposeLinks lists addresses as ComposeLinks separated by commas.
export function ComposeLinks({ addresses, onOpen }: { addresses: string[]; onOpen?: () => void }) {
  return addresses.map((address, index) => (
    <Fragment key={`${address}-${index}`}>
      {index > 0 && ', '}
      <ComposeLink address={address} onOpen={onOpen} />
    </Fragment>
  ));
}
