import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { SwitchRow } from '../components/ui/switch-row';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { MailAccount } from '../mail/api';
import { mailAccountsKey } from '../mail/accounts-query';
import './mail-plain-text.css';

/**
 * The "write in plain text" switch for one Mail Account. New messages from
 * the account start in plain text; each message can still switch. It saves
 * as soon as it changes.
 */
export function MailPlainTextDefault({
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
            body: { plain_text_default: next },
          }),
        );
      } finally {
        // Reload on success, and on a stale ETag (412) so the next try uses the current one.
        await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
        setSaving(null);
      }
    });
  }

  return (
    <div className="mail-plain-text-default">
      <SwitchRow
        label="Write new messages in plain text"
        description={
          <>
            Messages from this account start without formatting or images and are sent as plain
            text. You can still switch each message in the composer.
          </>
        }
        checked={saving ?? account.plain_text_default}
        busy={action.pending}
        onChange={save}
      />
      <ActionError error={action.error} />
    </div>
  );
}
