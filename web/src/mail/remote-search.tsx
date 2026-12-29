import { useMutation } from '@tanstack/react-query';
import { CloudDownload } from 'lucide-react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { useDateTimePreferences } from '../lib/date-time';

type RemoteSearchAccount = components['schemas']['MailRemoteSearchAccount'];
type RemoteSearchResult = components['schemas']['MailRemoteSearchResult'];

async function searchServerRequest(body: {
  q: string;
  timezone: string;
}): Promise<RemoteSearchResult> {
  return requireData(await apiClient.POST('/api/v1/mail/search/remote', { body }));
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** The sentence under the button once a server search has finished. */
function summary(result: RemoteSearchResult): string {
  if (result.matched === 0) return 'Nothing else on the server matches this search.';
  const found = `The server found ${plural(result.matched, 'match', 'matches')}.`;
  let detail: string;
  if (result.hydrated > 0) {
    detail = `Downloaded ${plural(result.hydrated, 'older message', 'older messages')} into Outpost.`;
  } else if (result.already_local >= result.matched) {
    detail = 'They were already here.';
  } else {
    detail = 'None of the other matches could be downloaded.';
  }
  if (result.limited) {
    return `${found} ${detail} Each server search brings in at most ${result.limit}, newest first. Narrow the search to find the rest.`;
  }
  return `${found} ${detail}`;
}

function accountProblem(account: RemoteSearchAccount): string | null {
  switch (account.status) {
    case 'searched':
      return null;
    case 'auth_failed':
      return `${account.account_name}: sign-in failed. Reconnect the account in Settings.`;
    case 'charset_unsupported':
      return `${account.account_name}: this server can only search English letters and numbers.`;
    default:
      return `${account.account_name}: ${account.message || 'could not search this account.'}`;
  }
}

/**
 * "Search older mail on server", shown at the end of the Email search results.
 * Local search only sees mail Outpost has stored; this asks each mail server
 * for the same search and stores what it finds, then refreshes the results.
 */
export function MailRemoteSearch({ query, onFound }: { query: string; onFound: () => void }) {
  const { timezone } = useDateTimePreferences();
  const search = useMutation({
    mutationKey: ['mail', 'search-remote', query, timezone],
    mutationFn: () => searchServerRequest({ q: query, timezone }),
    onSuccess: (result) => {
      if (result.hydrated > 0) onFound();
    },
  });
  const problems = (search.data?.accounts ?? [])
    .map((account) => ({ id: account.account_id, text: accountProblem(account) }))
    .filter((item): item is { id: string; text: string } => item.text !== null);
  const showSummary =
    search.isSuccess &&
    (search.data.accounts.length === 0 ||
      search.data.accounts.some((account) => account.status === 'searched'));
  return (
    <div className="mail-remote-search" data-testid="mail-remote-search">
      <button
        type="button"
        className="secondary-button"
        disabled={search.isPending}
        aria-busy={search.isPending || undefined}
        onClick={() => search.mutate()}
      >
        <CloudDownload size={14} aria-hidden="true" />
        {search.isPending ? 'Searching the server…' : 'Search older mail on server'}
      </button>
      {search.isPending && (
        <progress className="mail-remote-search-progress" aria-label="Searching the server" />
      )}
      <div role="status" className="mail-remote-search-status">
        {showSummary && <p>{summary(search.data)}</p>}
        {problems.map((problem) => (
          <p key={problem.id} className="mail-remote-search-problem">
            {problem.text}
          </p>
        ))}
      </div>
      {search.isError && (
        <p role="alert" className="mail-remote-search-problem">
          {search.error instanceof APIError && search.error.status === 422
            ? search.error.message
            : 'Could not search the server. Try again.'}
        </p>
      )}
    </div>
  );
}
