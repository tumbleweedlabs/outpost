import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { apiClient } from '../api/client';
import { instanceQuery } from '../api/queries';
import { requireData } from '../api/result';
import { ActionError, useAction } from '../account/controls';
import { ConfirmButton } from '../account/modal';
import { useStepUp } from '../account/step-up';

export function AdminNotices({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const { data: instance } = useQuery(instanceQuery);
  const queryKey = ['admin', 'master-key-backup', userID];
  const backup = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/admin/master-key/backup-notice', { signal })),
  });
  const action = useAction();
  const stepUp = useStepUp();

  return (
    <>
      {instance?.insecure_http_warning && <aside className="shell-notice" aria-label="Insecure HTTP" data-testid="insecure-http-notice">
        <TriangleAlert size={18} aria-hidden="true" />
        <div><strong>Insecure HTTP</strong><p>Outpost is using unencrypted HTTP on a non-loopback address. Configure an HTTPS public URL to protect credentials and sessions in transit.</p></div>
      </aside>}
      {backup.data?.show_warning && <aside className="shell-notice" aria-label="Master Key backup" data-testid="master-key-notice">
        <TriangleAlert size={18} aria-hidden="true" />
        <div>
          <strong>Back up the Master Key</strong>
          <p>Store a secure copy of the generated key file separately from database backups. You need it to restore encrypted data.</p>
          {backup.data.key_file_path && <p><code>{backup.data.key_file_path}</code></p>}
          <ActionError error={action.error} />
        </div>
        <ConfirmButton title="Confirm Master Key backup" description="Confirm that you have saved a secure copy of the Master Key."
          disabled={action.pending} confirm={() => void action.run(() => stepUp(async () => {
            const notice = requireData(await apiClient.POST('/api/v1/admin/master-key/backup-notice/confirm'));
            await queryClient.cancelQueries({ queryKey });
            queryClient.setQueryData(queryKey, notice);
          }))}>I backed up the key</ConfirmButton>
      </aside>}
    </>
  );
}
