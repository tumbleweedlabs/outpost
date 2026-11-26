import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { DateTime, ListStatus, useCursorList } from '../account/pagination';

export function SecurityActivity({ userID }: { userID: string }) {
  const list = useCursorList(['settings', 'security-activity', userID], async (cursor, signal) =>
    requireData(await apiClient.GET('/api/v1/me/security/activity', { signal, params: { query: { cursor, limit: 25 } } })));

  return (
    <section className="settings-group" aria-labelledby="activity-title" data-testid="security-activity">
      <h2 id="activity-title">Security activity</h2>
      <ul className="account-list">
        {list.items.map((event) => (
          <li key={event.id} className="account-row">
            <div>
              <strong className="event-label">{event.action.replace(/^(auth|admin)\./u, '').replace(/[_.]/gu, ' ')}</strong>
              {event.client_ip && <p className="muted">{event.client_ip}</p>}
            </div>
            <DateTime value={event.created_at} />
          </li>
        ))}
      </ul>
      <ListStatus list={list} empty="No security activity yet." />
    </section>
  );
}
