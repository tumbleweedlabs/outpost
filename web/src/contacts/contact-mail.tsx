import { useQueries } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { formatAddressDisplay, formatShortDate } from '../mail/format';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { useMailAccounts } from '../settings/mail';

/** How many messages the card lists; the rest are one click away in Mail. */
const shown = 5;
/** A card with many addresses looks up its first few. */
const looked = 3;

type MailSearchHit = components['schemas']['MailSearchHit'];

const normal = (address?: string | null) => address?.trim().toLowerCase() ?? '';

/**
 * RecentMail lists the last messages from or to a Contact's email
 * addresses, newest first. Each opens in Mail, and "Show all in Mail" runs
 * the search there. It shows nothing until a Mail Account is set up.
 */
export function RecentMail({ userID, name, emails }: { userID: string; name: string; emails: string[] }) {
  const accounts = useMailAccounts(userID);
  // Quotes would end the search phrase early; an address never needs them.
  const addresses = [...new Set(emails.map((email) => normal(email).replaceAll('"', '')).filter(Boolean))].slice(0, looked);
  const enabled = !!accounts.data?.length;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const searches = addresses.flatMap((address) => (['from', 'to'] as const).map((field) => ({ address, field })));
  const results = useQueries({
    queries: searches.map(({ address, field }) => ({
      queryKey: ['mail', userID, 'search', 'contact', field, address],
      enabled,
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        requireData(await apiClient.GET('/api/v1/mail/search', {
          params: { query: { q: `${field}:"${address}"`, limit: shown, timezone } }, signal,
        })),
    })),
  });
  if (!enabled || addresses.length === 0) return null;

  // Search matches words, so keep only mail where the address itself is the
  // sender or a recipient.
  const byID = new Map<string, MailSearchHit>();
  results.forEach((result, index) => {
    const { address, field } = searches[index]!;
    for (const hit of result.data?.items ?? []) {
      const people = field === 'from' ? [hit.from] : hit.to ?? [];
      if (people.some((person) => normal(person?.address) === address)) byID.set(hit.id, hit);
    }
  });
  const hits = [...byID.values()].sort((a, b) => b.sort_at.localeCompare(a.sort_at)).slice(0, shown);
  const loading = results.some((result) => result.isPending);
  const failed = results.some((result) => result.isError);

  return (
    <section className="contact-mail" aria-labelledby="contact-mail-heading">
      <div className="contact-mail-head">
        <h3 id="contact-mail-heading">Recent mail</h3>
        <Link to="/mail" search={{ q: `"${addresses[0]}"` }}>Show all in Mail</Link>
      </div>
      {loading && hits.length === 0 && <p className="contact-mail-note" role="status">Looking for mail…</p>}
      {failed && <p className="contact-mail-note" role="alert">Could not load recent mail.</p>}
      {!loading && !failed && hits.length === 0 && <p className="contact-mail-note">No mail with {name} yet.</p>}
      {hits.length > 0 && <ul>
        {hits.map((hit) => (
          <li key={hit.id}>
            <Link to="/mail" search={{ message: hit.id }}>
              <span className="contact-mail-subject">{hit.subject || '(No subject)'}</span>
              <span className="contact-mail-meta">
                <span>{formatAddressDisplay(hit.from)}</span>
                <time dateTime={hit.sort_at}>{formatShortDate(hit.sort_at)}</time>
              </span>
            </Link>
          </li>
        ))}
      </ul>}
    </section>
  );
}
