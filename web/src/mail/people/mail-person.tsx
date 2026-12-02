import { BookUser, Copy, PenSquare } from 'lucide-react';
import { Fragment, useState, type ReactNode } from 'react';
import { Menu, MenuItem, MenuTrigger } from '../../components/ui/menu';
import { openCompose } from '../compose/store';
import { formatRecipient } from '../compose/recipient-suggestions';
import { AddToContactsDialog } from './add-to-contacts-dialog';
import './people.css';

export type MailPersonAddress = { name?: string | null; address?: string | null };

// MailPerson shows one sender or recipient as a button. Its menu writes to
// them, copies the address, or saves them as a Contact.
export function MailPerson({ userID, person, children }: {
  userID: string;
  person: MailPersonAddress;
  children?: ReactNode;
}) {
  const [adding, setAdding] = useState(false);
  const address = person.address?.trim() ?? '';
  const name = person.name?.trim() ?? '';
  if (!address) return <>{children ?? name}</>;
  // The recipient lines read as before, Name <address>; the sender line
  // passes its own label.
  const label = children ?? (name ? `${name} <${address}>` : address);
  return (
    <>
      <Menu side="bottom" trigger={(
        <MenuTrigger className="mail-person" data-address={address}>
          {label}
        </MenuTrigger>
      )}>
        <MenuItem className="menu-item" onClick={() => openCompose({ to: [formatRecipient({ name, address })] })}>
          <PenSquare size={15} aria-hidden="true" />Write email
        </MenuItem>
        <MenuItem className="menu-item" onClick={() => void navigator.clipboard.writeText(address)}>
          <Copy size={15} aria-hidden="true" />Copy address
        </MenuItem>
        <MenuItem className="menu-item" onClick={() => setAdding(true)}>
          <BookUser size={15} aria-hidden="true" />Add to Contacts…
        </MenuItem>
      </Menu>
      {adding && <AddToContactsDialog userID={userID} name={name} address={address} close={() => setAdding(false)} />}
    </>
  );
}

// MailPeople lists recipients as MailPerson buttons, after a label such as "To".
export function MailPeople({ userID, label, people }: {
  userID: string;
  label: string;
  people?: MailPersonAddress[] | null;
}) {
  if (!people?.length) return null;
  return (
    <span className="mail-people">
      {label}{' '}
      {people.map((person, index) => (
        <Fragment key={`${person.address ?? ''}-${index}`}>
          {index > 0 && ', '}
          <MailPerson userID={userID} person={person} />
        </Fragment>
      ))}
    </span>
  );
}
