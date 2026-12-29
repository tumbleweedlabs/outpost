import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { RelativeTime } from '../components/ui/relative-time';

function useDriveWatch(userID: string) {
  const client = useQueryClient();
  const queryKey = ['drive', userID, 'watch'];
  const status = useQuery({
    queryKey,
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET('/api/v1/drive/watch', { signal })),
    refetchInterval: (query) => (query.state.data?.state === 'checking' ? 1_000 : false),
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
  const problem = rescan.isError
    ? 'Could not start a rescan.'
    : status.isError
      ? 'Could not load storage status.'
      : data?.state === 'failed'
        ? 'Could not check all Drive storage.'
        : undefined;
  return {
    data,
    checking,
    problem,
    rescan: () => {
      if (!checking) rescan.mutate();
    },
  };
}

function RescanButton({ checking, rescan }: { checking: boolean; rescan: () => void }) {
  return (
    <button
      type="button"
      className="secondary-button"
      aria-disabled={checking}
      aria-busy={checking}
      onClick={rescan}
    >
      {checking ? 'Checking storage…' : 'Rescan'}
    </button>
  );
}

/** Storage sync status for the Details panel: how Drive notices changes, when it last looked, and Rescan. */
export function DriveWatchDetails({ userID }: { userID: string }) {
  const { data, checking, problem, rescan } = useDriveWatch(userID);
  return (
    <section className="drive-watch" aria-label="Storage sync">
      <h4>Storage</h4>
      {data && <p>{data.mode === 'watch' ? 'Watching for changes' : 'Polling for changes'}</p>}
      {data?.last_checked && (
        <p>
          Last checked <RelativeTime value={data.last_checked} />
        </p>
      )}
      {problem && <p className="drive-error">{problem}</p>}
      <RescanButton checking={checking} rescan={rescan} />
    </section>
  );
}

/** Shows only when Drive could not check its storage, with a way to try again. */
export function DriveWatchAlert({ userID }: { userID: string }) {
  const { checking, problem, rescan } = useDriveWatch(userID);
  return (
    <div className="drive-watch-alert" role="status">
      {problem && (
        <>
          <span className="drive-error">{problem}</span>
          <RescanButton checking={checking} rescan={rescan} />
        </>
      )}
    </div>
  );
}
