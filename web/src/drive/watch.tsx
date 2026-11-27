import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';

const checkedFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

export function DriveWatch({ userID }: { userID: string }) {
  const client = useQueryClient();
  const queryKey = ['drive', userID, 'watch'];
  const status = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/drive/watch', { signal })),
    refetchInterval: (query) => query.state.data?.state === 'checking' ? 1_000 : 15_000,
  });
  const rescan = useMutation({
    mutationFn: async () => requireData(await apiClient.POST('/api/v1/drive/rescan')),
    onSuccess: async (data) => {
      client.setQueryData(queryKey, data);
      await client.invalidateQueries({ queryKey: ['drive', userID] });
    },
  });
  const { data } = status;
  const checking = rescan.isPending || data?.state === 'checking';
  return (
    <div className="drive-watch">
      {data && <span>{data.mode === 'watch' ? 'Watching for changes' : 'Polling for changes'}</span>}
      {data?.last_checked && (
        <span>Last checked <time dateTime={data.last_checked}>{checkedFormat.format(new Date(data.last_checked))}</time></span>
      )}
      <button type="button" className="secondary-button" aria-disabled={checking} aria-busy={checking}
        onClick={() => { if (!checking) rescan.mutate(); }}>
        {checking ? 'Checking storage…' : 'Rescan'}
      </button>
      <span role="status" className="drive-error">
        {rescan.isError ? 'Could not start a rescan.' : status.isError ? 'Could not load storage status.' :
          data?.state === 'failed' ? 'Could not check all Drive storage.' : null}
      </span>
    </div>
  );
}
