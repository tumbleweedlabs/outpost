import { useMutation } from '@tanstack/react-query';
import { CloudDownload } from 'lucide-react';

/** One account's part of a server search. */
export interface RemoteSearchAccount {
  account_id: string;
  account_name: string;
  status: 'searched' | 'failed' | 'auth_failed' | 'charset_unsupported';
  matched: number;
  hydrated: number;
  message?: string;
}

/** What a server search found and copied into the local cache. */
export interface RemoteSearchResult {
  accounts: RemoteSearchAccount[] | null;
  matched: number;
  hydrated: number;
  already_local: number;
  limit: number;
  limited: boolean;
}

// Placeholder until the server endpoint exists: shows the screen's states.
async function searchServerRequest(_query: { q: string; timezone: string }): Promise<RemoteSearchResult> {
  await new Promise((resolve) => window.setTimeout(resolve, 900));
  return {
    accounts: [{ account_id: 'placeholder', account_name: 'Placeholder', status: 'searched', matched: 3, hydrated: 3 }],
    matched: 3,
    hydrated: 3,
    already_local: 0,
    limit: 50,
    limited: false,
  };
}

function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/** The sentence under the button once a server search has finished. */
function summary(result: RemoteSearchResult): string {
  if (result.matched === 0) return 'Nothing else on the server matches this search.';
  const added = result.hydrated === 0
    ? 'They were already here.'
    : `Added ${plural(result.hydrated, 'older message', 'older messages')} to these results.`;
  const found = `The server found ${plural(result.matched, 'match', 'matches')}.`;
  if (result.limited) {
    return `${found} ${added} Each server search brings in at most ${result.limit}, newest first. Narrow the search to find the rest.`;
  }
  return `${found} ${added}`;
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
  const search = useMutation({
    mutationKey: ['mail', 'search-remote', query],
    mutationFn: () => searchServerRequest({ q: query, timezone: browserTimezone() }),
    onSuccess: (result) => {
      if (result.hydrated > 0) onFound();
    },
  });
  const problems = (search.data?.accounts ?? []).map(accountProblem).filter((p): p is string => p !== null);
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
      {search.isPending && <progress className="mail-remote-search-progress" aria-label="Searching the server" />}
      <div role="status" className="mail-remote-search-status">
        {search.isSuccess && <p>{summary(search.data)}</p>}
        {problems.map((problem) => <p key={problem} className="mail-remote-search-problem">{problem}</p>)}
      </div>
      {search.isError && (
        <p role="alert" className="mail-remote-search-problem">Could not search the server. Try again.</p>
      )}
    </div>
  );
}
