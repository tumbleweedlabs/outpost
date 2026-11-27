import { useQuery } from '@tanstack/react-query';
import { Download, File } from 'lucide-react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { ActionError, PasswordField, SubmitButton, submit, useAction, value } from '../account/controls';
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

function ShareUnlockForm({ token, refresh }: { token: string; refresh: () => Promise<unknown> }) {
  const action = useAction();
  return (
    <Standalone title="Unlock Share Link">
      <form className="account-form" method="post" onSubmit={submit((form, element) => void action.run(async () => {
        const result = await apiClient.POST('/api/v1/public/shares/{token}/unlock', {
          params: { path: { token } },
          body: { password: value(form, 'share_unlock_password') },
        });
        if (result.response.status !== 404) checkResponse(result);
        element.reset();
        await refresh();
      }))}>
        <PasswordField name="share_unlock_password" />
        <ActionError error={action.error} />
        <SubmitButton pending={action.pending}>Unlock</SubmitButton>
      </form>
    </Standalone>
  );
}

export function PublicSharePage({ token }: { token: string }) {
  const query = useQuery({
    queryKey: ['public-share', token],
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/public/shares/{token}', {
      signal,
      params: { path: { token } },
    })),
  });

  if (query.isPending) {
    return <Standalone title="Opening shared file…"><p role="status">Loading…</p></Standalone>;
  }

  if (query.isError) {
    if (query.error instanceof APIError && query.error.code === 'share_locked') {
      return <ShareUnlockForm token={token} refresh={query.refetch} />;
    }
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
