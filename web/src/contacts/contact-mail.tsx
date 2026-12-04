import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { formatAddressDisplay, formatShortDate } from '../mail/format';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { useMailAccounts } from '../settings/mail';

/** How many messages the card lists; the rest are one click away in Mail. */
const shown = 5;
/** A card with many addresses looks up its first few. */
const looked = 3;

const normal = (address: string) => address.trim().toLowerCase();

/**
 * RecentMail lists the last messages with a Contact, newest first: mail
 * from one of their email addresses, or sent to one in To or Cc. One search
 * covers every address. Each message opens in Mail, and "Show all in Mail"
 * runs the same search there. It shows nothing until a Mail Account is set up.
 */
export function RecentMail({ userID, name, emails }: { userID: string; name: string; emails: string[] }) {
  const accounts = useMailAccounts(userID);
  // Quotes would end the search phrase early; an address never needs them.
  const addresses = [...new Set(emails.map((email) => normal(email).replaceAll('"', '')).filter(Boolean))].slice(0, looked);
  const enabled = !!accounts.data?.length;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  // with: matches the exact address as sender, To or Cc; repeating it finds
  // mail with any of them.
  const query = addresses.map((address) => `with:"${address}"`).join(' ');
  const result = useQuery({
    queryKey: ['mail', userID, 'search', 'contact', query],
    enabled: enabled && addresses.length > 0,
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET('/api/v1/mail/search', {
        params: { query: { q: query, limit: shown, timezone } }, signal,
      })),
  });
  if (!enabled || addresses.length === 0) return null;

  const hits = [...(result.data?.items ?? [])].sort((a, b) => b.sort_at.localeCompare(a.sort_at));
  const loading = result.isPending;
  const failed = result.isError;

  return (
    <section className="contact-mail" aria-labelledby="contact-mail-heading">
      <div className="contact-mail-head">
        <h3 id="contact-mail-heading">Recent mail</h3>
        <Link to="/mail" search={{ q: query }}>Show all in Mail</Link>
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
