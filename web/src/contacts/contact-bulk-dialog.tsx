import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { components } from '../api/schema';

export type AddressBook = components['schemas']['AddressBook'];
export type BulkAction = components['schemas']['BulkContactsInputBody']['action'];

export function selectionLabel(count: number) {
  return count === 1 ? '1 Contact' : `${count} Contacts`;
}

export function BulkContactDialog({ action, count, bookName, synced, destinations, moreBooks, close, confirm }: {
  action: BulkAction;
  count: number;
  /** The Address Book the Contacts are in, named when deleting. */
  bookName?: string;
  /** The source Address Book syncs with a provider, which a move or delete also changes. */
  synced?: boolean;
  destinations: AddressBook[];
  moreBooks?: { load: () => void; pending: boolean };
  close: () => void;
  confirm: (destination?: AddressBook) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingID = useId();
  const descriptionID = useId();
  const destinationID = useId();
  const [bookID, setBookID] = useState('');
  const destination = destinations.find(({ id }) => id === bookID);
  const move = action !== 'delete';
  const verb = action === 'copy' ? 'Copy' : 'Move';

  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
  }, []);

  return (
    <dialog ref={dialog} className="contact-bulk-dialog" aria-labelledby={headingID}
      aria-describedby={descriptionID} onClose={close}>
      <h2 id={headingID}>{move ? `${verb} ${selectionLabel(count)}` : `Delete ${selectionLabel(count)}${bookName ? ' from ' + bookName : ''}?`}</h2>
      <p id={descriptionID}>{action === 'copy'
        ? 'Each copy is a new, editable Contact with the same details. Group memberships are not copied.'
        : move ? 'Moving removes the selected Contacts from their Groups in this Address Book.'
          : 'The selected Contacts and their Group memberships are deleted. You can undo it for a few seconds.'}
        {synced && action !== 'copy' && ' They will also be deleted from the provider account this Address Book syncs with.'}
        {move && destination?.sync_connection_id && ` They will be added to the provider account ${destination.name} syncs with.`}</p>
      <form aria-labelledby={headingID} onSubmit={(event) => {
        event.preventDefault();
        if (move && !destination) return;
        dialog.current?.close();
        confirm(destination);
      }}>
        {move && <>
          <label htmlFor={destinationID}>Destination Address Book</label>
          <select id={destinationID} required value={bookID} onChange={(event) => setBookID(event.target.value)}>
            <option value="" disabled>Choose an Address Book</option>
            {destinations.map((book) => <option key={book.id} value={book.id}>{book.name}</option>)}
          </select>
          {moreBooks && <button type="button" disabled={moreBooks.pending} onClick={moreBooks.load}>
            More Address Books
          </button>}
        </>}
        <div className="contact-bulk-dialog-actions">
          <button type="button" onClick={() => dialog.current?.close()}>Cancel</button>
          <button type="submit" disabled={move && !destination}>
            {move ? `${verb} Contacts` : 'Delete Contacts'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
