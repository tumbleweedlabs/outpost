import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ActionError, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { mailMessageHTMLPrefix, mailRemoteImageSendersKey } from '../mail/html-body';
import { mailSenderPhotosPrefix } from '../mail/sender-avatar';

type AllowedSender = components['schemas']['MailRemoteImageSenderResource'];

const sendersPath = '/api/v1/mail/remote-image-senders' as const;

function useAllowedSenders(userID: string) {
  return useQuery({
    queryKey: mailRemoteImageSendersKey(userID),
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: AllowedSender[] = [];
      do {
        const page = requireData(await apiClient.GET(sendersPath, { signal, params: { query: { after, limit: 200 } } }));
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
}

// MailRemoteImageSenders lists the senders whose remote images always load,
// with a way to stop each one.
export function MailRemoteImageSenders({ userID }: { userID: string }) {
  const senders = useAllowedSenders(userID);
  const items = senders.data ?? [];

  return (
    <div className="mail-accounts-block" aria-labelledby="mail-remote-senders-heading" data-testid="mail-remote-senders">
      <h3 id="mail-remote-senders-heading">Senders whose images always load</h3>
      <p className="muted">
        Outpost blocks remote images in mail until you load them, so senders can’t tell when you open a message.
        Choose “Always load images” on a message to add its sender here.
      </p>
      {senders.isPending && <p role="status">Loading senders…</p>}
      {senders.isError && <p role="alert" className="inline-error">Could not load the senders.</p>}
      {senders.isSuccess && items.length === 0 && <p className="muted">No senders yet.</p>}
      {items.length > 0 && (
        <ul className="account-list" aria-label="Senders whose images always load">
          {items.map((sender) => <AllowedSenderRow key={sender.id} userID={userID} sender={sender} />)}
        </ul>
      )}
    </div>
  );
}

function AllowedSenderRow({ userID, sender }: { userID: string; sender: AllowedSender }) {
  const client = useQueryClient();
  const action = useAction();
  return (
    <li className="account-list-item" data-testid="mail-remote-sender">
      <div className="account-row">
        <strong>{sender.address}</strong>
        <div className="account-actions">
          <button type="button" className="secondary-button" disabled={action.pending}
            aria-label={'Stop always loading images from ' + sender.address}
            onClick={() => void action.run(async () => {
              checkResponse(await apiClient.DELETE('/api/v1/mail/remote-image-senders/{id}', { params: { path: { id: sender.id } } }));
              await Promise.all([
                client.invalidateQueries({ queryKey: mailRemoteImageSendersKey(userID) }),
                client.invalidateQueries({ queryKey: mailMessageHTMLPrefix(userID) }),
                client.resetQueries({ queryKey: mailSenderPhotosPrefix(userID) }),
              ]);
            })}>Remove</button>
        </div>
      </div>
      <ActionError error={action.error} />
    </li>
  );
}
