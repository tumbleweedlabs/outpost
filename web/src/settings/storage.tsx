import { useDriveCapabilities } from '../drive/uploads';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { TriangleAlert } from 'lucide-react';
import { ActionError } from '../account/controls';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { formatSize } from '../drive/views';
import '../drive/drive.css';
import './settings.css';

type Usage = components['schemas']['StorageUsage'];
type Category = components['schemas']['StorageCategory'];

const categoryLabels: Record<Category['category'], string> = {
  files: 'Files',
  photos: 'Photos',
  music: 'Music',
  videos: 'Videos',
  notes: 'Notes',
  trash: 'Trash',
  root: 'At the Workspace root',
  custom: 'Other folders',
};

export function useStorageUsage(userID: string) {
  return useQuery({
    queryKey: ['storage-usage', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/storage/usage', { signal })),
    // Instance policy updates have no Workspace change cursor.
    refetchInterval: 15_000,
  });
}

export function UsageCategories({ categories, showHidden = false }: {
  categories: Category[] | null;
  showHidden?: boolean;
}) {
  const visible: Category[] = [];
  let otherBytes = 0;
  for (const row of categories ?? []) {
    if (row.category === 'custom' && (!row.folder_name || (!showHidden && row.folder_name.startsWith('.')))) {
      otherBytes += row.bytes;
    } else {
      visible.push(row);
    }
  }
  if (otherBytes > 0) visible.push({ category: 'custom', bytes: otherBytes });

  return (
    <dl className="storage-categories">
      {visible.map((row) => (
        <div key={row.category + '/' + (row.folder_name ?? '')}>
          <dt><bdi>{row.folder_name || categoryLabels[row.category]}</bdi></dt>
          <dd>{formatSize(row.bytes)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function UsageMeter({ usage }: { usage: Usage }) {
  return (
    <div className="storage-meter" data-status={usage.status}>
      <p>{formatSize(usage.total_bytes)} used{usage.threshold_bytes > 0 ? ' · ' + formatSize(usage.threshold_bytes) + ' threshold' : ' · Unlimited'}</p>
      {usage.threshold_bytes > 0 && (
        <meter
          aria-label="Storage used relative to soft threshold"
          aria-valuetext={formatSize(usage.total_bytes) + ' used of a ' + formatSize(usage.threshold_bytes) + ' soft threshold'}
          min={0}
          max={usage.threshold_bytes}
          value={Math.min(usage.total_bytes, usage.threshold_bytes)}
        />
      )}
    </div>
  );
}

export function DriveStorageUsage({ userID, showHidden }: { userID: string; showHidden: boolean }) {
  const { data } = useStorageUsage(userID);
  return (
    <div className="drive-storage-usage" data-testid="drive-storage-usage">
      <Link to="/settings/storage" className="text-button">Storage usage</Link>
      {data && (
        <>
          <UsageMeter usage={data} />
          <details>
            <summary>Usage by category</summary>
            <UsageCategories categories={data.categories} showHidden={showHidden} />
          </details>
        </>
      )}
    </div>
  );
}

export function UserStorageSettings({ userID }: { userID: string }) {
  const query = useStorageUsage(userID);
  const { data: capabilities } = useDriveCapabilities(userID);
  const { data: preferences } = useQuery(preferencesQuery(userID));
  return (
    <section className="settings-group" aria-labelledby="user-storage-title">
      <h2 id="user-storage-title">Storage usage</h2>
      {capabilities && <p>{capabilities.drive.backend === 's3' ? 'S3-compatible storage' : 'Local directory'} · Managed by your Admin</p>}
      <ActionError error={query.error} />
      {query.data && (
        <>
          <UsageMeter usage={query.data} />
          <UsageCategories categories={query.data.categories} showHidden={preferences?.show_hidden_files} />
        </>
      )}
    </section>
  );
}

export function WorkspaceStorageNotice({ userID }: { userID: string }) {
  const { data } = useStorageUsage(userID);
  const warning = data?.status === 'warning' || data?.status === 'exceeded';
  return (
    <div role="status" className={warning ? 'shell-notice' : 'sr-only'} data-testid="workspace-storage-notice">
      {warning && (
        <>
          <TriangleAlert size={18} aria-hidden="true" />
          <div>
            <p>{data.status === 'warning' ? 'You’re approaching your storage threshold.' : 'You’ve reached your storage threshold.'} You can continue uploading.</p>
            <Link to="/settings/storage" className="text-button">Review storage usage</Link>
          </div>
        </>
      )}
    </div>
  );
}
