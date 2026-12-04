import { useDriveCapabilities } from '../drive/uploads';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { ActionError } from '../account/controls';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { formatSize } from '../drive/views';
import '../drive/drive.css';
import './settings.css';
import './storage.css';

type Usage = components['schemas']['StorageUsage'];
type Category = components['schemas']['StorageCategory'];

const categoryLabels: Record<Category['category'], string> = {
  files: 'Files',
  photos: 'Photos',
  music: 'Music',
  videos: 'Videos',
  notes: 'Notes',
  trash: 'Trash',
  root: 'Files outside folders',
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

/** The rows to show: hidden and unnamed folders fold into "Other folders", biggest first. */
function usageRows(categories: Category[] | null, showHidden: boolean) {
  const rows: Category[] = [];
  let otherBytes = 0;
  for (const row of categories ?? []) {
    if (row.category === 'custom' && (!row.folder_name || (!showHidden && row.folder_name.startsWith('.')))) {
      otherBytes += row.bytes;
    } else {
      rows.push(row);
    }
  }
  if (otherBytes > 0) rows.push({ category: 'custom', bytes: otherBytes });
  return rows.sort((a, b) => b.bytes - a.bytes);
}

const rowKey = (row: Category) => row.category + '/' + (row.folder_name ?? '');
const rowLabel = (row: Category) => row.folder_name || categoryLabels[row.category];

/** Each category with its size, biggest first. Empty ones wait behind "Show all". */
export function UsageCategories({ categories, showHidden = false }: {
  categories: Category[] | null;
  showHidden?: boolean;
}) {
  const [showAll, setShowAll] = useState(false);
  const rows = usageRows(categories, showHidden);
  const empty = rows.filter((row) => row.bytes === 0).length;
  const shown = showAll ? rows : rows.filter((row) => row.bytes > 0);

  return (
    <div className="storage-breakdown">
      {shown.length > 0 && <dl className="storage-categories">
        {shown.map((row) => (
          <div key={rowKey(row)}>
            <dt><span className="storage-dot storage-swatch" data-category={row.category} aria-hidden="true" /><bdi>{rowLabel(row)}</bdi></dt>
            <dd>
              {row.category === 'trash' && row.bytes > 0 &&
                <Link to="/drive" search={{ view: 'trash' }} className="text-button">Open Trash</Link>}
              {formatSize(row.bytes)}
            </dd>
    </div>
        ))}
      </dl>}
      {shown.length === 0 && <p className="muted">Nothing stored yet.</p>}
      {empty > 0 && (
        <button type="button" className="text-button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Hide empty' : `Show all (${empty} empty)`}
        </button>
      )}
    </div>
  );
}

/** One bar split by category, biggest first, on a scale of the threshold when there is one. */
export function UsageBar({ usage, showHidden = false }: { usage: Usage; showHidden?: boolean }) {
  const rows = usageRows(usage.categories, showHidden).filter((row) => row.bytes > 0);
  const scale = Math.max(usage.total_bytes, usage.threshold_bytes, 1);
  if (rows.length === 0) return null;
  return (
    <div className="storage-bar" data-status={usage.status} data-scaled={usage.threshold_bytes > 0 || undefined}
      role="img" aria-label={rows.map((row) => `${rowLabel(row)} ${formatSize(row.bytes)}`).join(', ')}>
      {rows.map((row) => (
        <span key={rowKey(row)} className="storage-swatch" data-category={row.category} title={`${rowLabel(row)}: ${formatSize(row.bytes)}`}
          style={{ inlineSize: `${(row.bytes / scale) * 100}%` }} />
      ))}
    </div>
  );
}

export function UsageMeter({ usage }: { usage: Usage }) {
  return (
    <div className="storage-meter" data-status={usage.status}>
      <p><strong>{formatSize(usage.total_bytes)}</strong> used
        {usage.threshold_bytes > 0 && <> of a {formatSize(usage.threshold_bytes)} warning limit</>}</p>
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
  const usage = query.data;
  return (
    <section className="settings-group storage-settings" aria-labelledby="user-storage-title" data-testid="storage-settings">
      <h2 id="user-storage-title">Storage</h2>
      <ActionError error={query.error} />
      {usage && (
        <>
          <p className="storage-total" data-testid="storage-total"><strong>{formatSize(usage.total_bytes)}</strong> used
            <span className="muted">{usage.threshold_bytes > 0 ? ` of ${formatSize(usage.threshold_bytes)}` : ' · Unlimited'}</span></p>
          <UsageBar usage={usage} showHidden={preferences?.show_hidden_files} />
          {usage.status === 'warning' && <p className="storage-warning">You’re close to your storage limit. You can keep uploading.</p>}
          {usage.status === 'exceeded' && <p className="storage-warning">You’ve reached your storage limit. You can keep uploading.</p>}
          <UsageCategories categories={usage.categories} showHidden={preferences?.show_hidden_files} />
        </>
      )}
      {capabilities && <p className="muted storage-backend">
        Stored in {capabilities.drive.backend === 's3' ? 'S3-compatible storage' : 'a folder on the server'} · Managed by your Admin
      </p>}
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
