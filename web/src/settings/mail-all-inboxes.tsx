import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { SwitchRow } from '../components/ui/switch-row';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { type MailAccount, mailConversationsKey, mailMessagesKey } from '../mail/api';
import { mailAccountsKey } from '../mail/accounts-query';
import './mail-all-inboxes.css';

/**
 * The "include in All Inboxes" switch for one Mail Account. A noisy or
 * archive account can stay out of All Inboxes and still show in its own
 * Inbox and the other unified views. It saves as soon as it changes.
 */
export function MailAllInboxesSwitch({
  userID,
  account,
}: {
  userID: string;
  account: MailAccount;
}) {
  const client = useQueryClient();
  const action = useAction();
  // The switch shows the new position while it saves, then the saved one.
  const [saving, setSaving] = useState<boolean | null>(null);

  function save(next: boolean) {
    setSaving(next);
    void action.run(async () => {
      try {
        requireData(
          await apiClient.PATCH('/api/v1/mail/accounts/{id}', {
            params: { path: { id: account.id }, header: { 'If-Match': account.etag } },
            body: { include_in_all_inboxes: next },
          }),
        );
        // Drop the cached All Inboxes lists, so Mail never shows the old list
        // while it loads the new one.
        for (const queryKey of [
          mailMessagesKey(userID, { view: 'all_inboxes' }),
          mailMessagesKey(userID, { view: 'all_inboxes', sort: 'newest' }),
          mailConversationsKey(userID, { view: 'all_inboxes' }),
        ]) {
          client.removeQueries({ queryKey, exact: true });
        }
      } finally {
        // Reload on success, and on a stale ETag (412) so the next try uses the current one.
        await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
        setSaving(null);
      }
    });
  }

  return (
    <div className="mail-all-inboxes">
      <SwitchRow
        label="Include in All Inboxes"
        description={
          <>
            When this is off, mail from this account stays out of All Inboxes and its unread count.
            It still shows in the account&rsquo;s own Inbox and in Starred, Drafts, Sent and All
            Mail.
          </>
        }
        checked={saving ?? account.include_in_all_inboxes}
        busy={action.pending}
        onChange={save}
      />
      <ActionError error={action.error} />
    </div>
  );
}
