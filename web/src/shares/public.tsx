import { useQuery } from '@tanstack/react-query';
import { Download, File } from 'lucide-react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { Standalone } from '../account/standalone';
import { formatSize } from '../drive/views';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function PublicShareUnavailable() {
  return (
    <Standalone title="This link is no longer available">
      <p data-testid="public-share-unavailable">
        This Share Link may have expired, been revoked, or been removed.
      </p>
    </Standalone>
  );
}

export function PublicSharePage({ token }: { token: string }) {
  const query = useQuery({
    queryKey: ['public-share', token],
    retry: false,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/public/shares/{token}', {
      signal,
      params: { path: { token } },
    })),
  });

  if (query.isPending) {
    return <Standalone title="Opening shared file…"><p role="status">Loading…</p></Standalone>;
  }

  if (query.isError) {
    if (query.error instanceof APIError && query.error.status === 429) {
      return (
        <Standalone title="Too many requests">
          <p role="alert">{query.error.message}</p>
        </Standalone>
      );
    }
    return <PublicShareUnavailable />;
  }

  const share = query.data;
  return (
    <Standalone title={share.name}>
      <div className="public-share-card" data-testid="public-share-view">
        <p className="public-share-meta">
          <File size={18} aria-hidden="true" />
          <span>{formatSize(share.size_bytes)}</span>
          <span aria-hidden="true">·</span>
          <span>Shared via {share.instance_name}</span>
        </p>
        <dl className="profile-details public-share-details">
          <div><dt>File type</dt><dd>{share.content_type}</dd></div>
          <div><dt>Modified</dt><dd><time dateTime={share.modified_at}>{dateFormat.format(new Date(share.modified_at))}</time></dd></div>
          {share.expires_at && (
            <div><dt>Expires</dt><dd><time dateTime={share.expires_at}>{dateFormat.format(new Date(share.expires_at))}</time></dd></div>
          )}
        </dl>
        <a className="primary-button share-download-button" href={share.download_url}
          download={share.name} referrerPolicy="no-referrer">
          <Download size={16} aria-hidden="true" />Download file
        </a>
      </div>
    </Standalone>
  );
}
