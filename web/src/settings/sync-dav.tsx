import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { ActionError, Field, submit, useAction, value } from '../account/controls';
import { CopyValue } from '../account/secret';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { newIdempotencyKey } from '../notes/api';
import { AccountDetails, accountKinds, ConnectCalendarAccount, OAuthApplications, refreshSynced } from './sync-accounts';
import '../calendar/calendar.css';
import './settings.css';

const connectionsPath = '/api/v1/sync/connections' as const;
const feedPath = '/api/v1/sync/connections/calendar-feed' as const;
const disconnectPath = '/api/v1/sync/connections/{id}/disconnect' as const;
const syncSettingsPath = '/api/v1/admin/settings/sync' as const;

type Connection = components['schemas']['SyncConnectionResource'];

export const syncConnectionsKey = (userID: string) => ['calendar', userID, 'sync-connections'];

export function useSyncConnections(userID: string) {
  return useQuery({
    queryKey: syncConnectionsKey(userID),
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: Connection[] = [];
      do {
        const result = await apiClient.GET(connectionsPath, { signal, params: { query: { after } } });
        const page = requireData(result);
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
    // Catch job transitions when the event stream is reconnecting.
    refetchInterval: ({ state }) => state.data?.some(isSyncing) ? 2500 : false,
  });
}

function isSyncing(connection: Connection) {
  return connection.job_status === 'queued' || connection.job_status === 'running';
}

export function syncConnectionStatus(connection: Connection) {
  if (connection.job_status === 'queued') return 'Queued';
  if (connection.job_status === 'running') return 'Syncing…';
  if (connection.state === 'reauthorization_required') return 'Reauthorize to resume sync';
  if (connection.state === 'empty_guard') return 'Empty feed · events kept';
  if (connection.state === 'error' || connection.job_status === 'failed') return 'Sync failed';
  if (connection.state === 'ready') return 'Up to date';
  return 'Waiting for first sync';
}

export function SyncNowButton({ connection, userID }: { connection: Connection; userID: string }) {
  const client = useQueryClient();
  const action = useAction();
  // After Master Key recovery the feed URL or credentials are gone; the
  // status explains what to do.
  if (!connection.refreshable || connection.state === 'reauthorization_required') return null;
  return <>
    <button type="button" className="secondary-button" disabled={action.pending || isSyncing(connection)}
      aria-label={'Sync now for ' + connection.name} onClick={() => void action.run(async () => {
        requireData(await apiClient.POST('/api/v1/sync/connections/{id}/refresh', {
          params: { path: { id: connection.id } },
        }));
        await client.invalidateQueries({ queryKey: syncConnectionsKey(userID) });
      })}>Sync now</button>
    <ActionError error={action.error} />
  </>;
}

export function SyncDAVSettings({ userID, admin }: { userID: string; admin: boolean }) {
  const connections = useSyncConnections(userID);
  const [disconnect, setDisconnect] = useState<Connection>();
  const [notice, setNotice] = useState('');
  const accountsHeading = useRef<HTMLHeadingElement>(null);
  const feedsHeading = useRef<HTMLHeadingElement>(null);
  const dav = useQuery({
    queryKey: ['dav-setup', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/me/dav', { signal })),
  });
  const card = (connection: Connection) => (
    <article className="settings-group" key={connection.id} aria-label={connection.name}>
      <h4>{connection.name}</h4>
      <p>{connection.origin} · {connection.kind === 'caldav' && !connection.read_only ? 'Two-way sync' : 'Read only'}</p>
      <p role="status">{syncConnectionStatus(connection)}
        {!isSyncing(connection) && connection.detail && <>. {connection.detail}</>}
      </p>
      {connection.last_success_at && <p>Last successful sync <time dateTime={connection.last_success_at}>
        {new Date(connection.last_success_at).toLocaleString()}
      </time></p>}
      {accountKinds.includes(connection.kind) && <AccountDetails {...{ connection, userID }} />}
      <div className="calendar-event-actions">
        <SyncNowButton {...{ connection, userID }} />
        <button type="button" className="secondary-button" onClick={() => setDisconnect(connection)}>Disconnect</button>
      </div>
    </article>
  );
  const status = <>
    {connections.isPending && <p role="status">Loading connections…</p>}
    {connections.isError && <p role="alert">Could not load Sync Connections.</p>}
  </>;
  return <>
    <section className="settings-group" aria-labelledby="sync-title">
      <h2 id="sync-title">Sync &amp; DAV</h2>
      <p role="status">{notice}</p>
      <h3 id="accounts-title" ref={accountsHeading} tabIndex={-1}>Calendar and contacts accounts</h3>
      <ConnectCalendarAccount userID={userID} />
      {status}
      {connections.data?.filter(({ kind }) => accountKinds.includes(kind)).map(card)}
      <h3 id="subscriptions-title" ref={feedsHeading} tabIndex={-1}>Calendar subscriptions</h3>
      <div id="calendar-subscription"><SubscribeForm userID={userID} /></div>
      {status}
      {connections.data?.filter(({ kind }) => !accountKinds.includes(kind)).map(card)}
    </section>
    <section id="dav-address" className="settings-group" aria-labelledby="dav-setup-title">
      <h3 id="dav-setup-title">DAV client setup</h3>
      {dav.isError && <p role="alert">Could not load DAV setup details.</p>}
      {dav.data && <DAVSetupDetails userID={userID} setup={dav.data} />}
      <Link to="/settings/security">Manage App Passwords in Security</Link>
    </section>
    {admin && <SyncProviderDefaults userID={userID} />}
    {admin && <OAuthApplications userID={userID} />}
    {disconnect && <DisconnectDialog userID={userID} connection={disconnect} close={() => setDisconnect(undefined)}
      disconnected={(message) => {
        // The Disconnect button that opened the dialog no longer exists, so
        // the browser cannot return focus to it.
        setNotice(message);
        (accountKinds.includes(disconnect.kind) ? accountsHeading : feedsHeading).current?.focus();
      }} />}
  </>;
}

type DAVSetup = components['schemas']['DavSetupOutputBody'];

function DAVSetupDetails({ userID, setup }: { userID: string; setup: DAVSetup }) {
  const books = useQuery({
    // Under the Contacts key so a change to a book's DAV switch refreshes it.
    queryKey: ['contacts', userID, 'dav-setup-books'],
    queryFn: async ({ signal }) => {
      let cursor: string | undefined;
      const items: components['schemas']['AddressBook'][] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/address-books', { signal, params: { query: { cursor } } }));
        items.push(...(page.items ?? []));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return items;
    },
  });
  return <>
    <p>Add a CalDAV account for Calendars and a CardDAV account for Contacts. Both use the same server URL and username.
      Use an App Password as the password. Apple Calendar, Apple Contacts, DAVx⁵ and Thunderbird find your Calendars and
      Address Books from the server URL.</p>
    <CopyValue label="Server URL" value={setup.server_url} />
    <CopyValue label="Username" value={setup.username} />
    <details>
      <summary>Collection URLs for clients that ask for one</summary>
      <p>These URLs stay the same when you rename a collection or change your profile. Calendars and Address Books from
        a connected account appear once you show them to DAV clients above.</p>
      <CopyValue label="Calendars URL" value={setup.calendar_home_url} />
      <CopyValue label="Address Books URL" value={setup.contacts_home_url} />
      {books.isError && <p role="alert">Could not load Address Books.</p>}
      {books.data?.filter(({ dav_exposed }) => dav_exposed).map((book) => (
        <CopyValue key={book.id} label={'Address Book URL for ' + book.name}
          value={setup.contacts_home_url + encodeURIComponent(book.slug) + '/'} />
      ))}
    </details>
  </>;
}

function SubscribeForm({ userID }: { userID: string }) {
  const client = useQueryClient();
  const [tested, setTested] = useState<number>();
  const [urlError, setURLError] = useState(false);
  const [added, setAdded] = useState(false);
  const urlID = useId();
  const action = useAction();
  const formRef = useRef<HTMLFormElement>(null);
  const retryKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!urlError || action.pending) return;
    const field = formRef.current?.elements.namedItem('url');
    if (field instanceof HTMLInputElement) field.focus();
  }, [urlError, action.pending]);

  return <form ref={formRef} className="account-form" method="post" action={feedPath}
    aria-labelledby="subscriptions-title" onChange={() => { retryKey.current = undefined; setAdded(false); }}
    onSubmit={(event) => {
    const testing = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test';
    submit((data, form) => {
      const field = form.elements.namedItem('url');
      if (testing && field instanceof HTMLInputElement && !field.reportValidity()) return;
      setAdded(false);
      setTested(undefined);
      setURLError(false);
      void action.run(async () => {
        const url = value(data, 'url').trim();
        if (testing) {
          try {
            const result = requireData(await apiClient.POST('/api/v1/sync/connections/calendar-feed/test', { body: { url } }));
            setTested(result.events);
          } catch (error) {
            setURLError(true);
            throw error;
          }
          return;
        }
        requireData(await apiClient.POST(feedPath, {
          body: { url, name: value(data, 'name').trim() },
          params: { header: { 'Idempotency-Key': retryKey.current ??= newIdempotencyKey() } },
        }));
        retryKey.current = undefined;
        form.reset();
        setAdded(true);
        await client.invalidateQueries({ queryKey: ['calendar', userID] });
      });
    })(event);
  }}>
    <fieldset className="account-form" disabled={action.pending}>
      <legend className="sr-only">Subscribe to a calendar feed</legend>
      <Field label="Calendar name" name="name" autoComplete="off" required maxLength={128} />
      <Field label="iCalendar feed URL" name="url" type="url" required maxLength={4096}
        autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        aria-invalid={urlError || undefined} aria-describedby={urlError ? urlID : undefined}
        onChange={() => { setTested(undefined); setURLError(false); action.clearError(); }} />
      <div className="calendar-event-actions">
        <button className="primary-button" type="submit">Add subscription</button>
        <button className="secondary-button" type="submit" formNoValidate value="test">Test URL</button>
      </div>
    </fieldset>
    <div id={urlID}><ActionError error={action.error} /></div>
    <p role="status">{added ? 'Subscription added. First sync queued.' :
      tested === undefined ? '' : `Feed is reachable. Found ${tested} ${tested === 1 ? 'event' : 'events'}.`}</p>
  </form>;
}

/** Names what a disconnect affects, by the kinds of collection it follows. */
function affectedItems(events: number, contacts: number, follows: { calendars: boolean; books: boolean }) {
  const parts: string[] = [];
  if (follows.calendars || events || !follows.books) parts.push(`${events} ${events === 1 ? 'event' : 'events'}`);
  if (follows.books || contacts) parts.push(`${contacts} ${contacts === 1 ? 'contact' : 'contacts'}`);
  return parts.join(' and ');
}

function DisconnectDialog({ connection, userID, close, disconnected }: {
  connection: Connection; userID: string; close: () => void; disconnected: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const client = useQueryClient();
  const action = useAction();
  const params = { path: { id: connection.id } };
  const follows = {
    books: !!connection.collections?.some(({ pillar, followed }) => pillar === 'contacts' && followed),
    calendars: !accountKinds.includes(connection.kind) ||
      !!connection.collections?.some(({ pillar, followed }) => pillar !== 'contacts' && followed),
  };
  const local = !accountKinds.includes(connection.kind) ? 'a local Calendar' : follows.books && follows.calendars
    ? 'local Calendars and Address Books' : follows.books ? 'local Address Books' : 'local Calendars';
  const count = useQuery({
    queryKey: ['sync-disconnect', userID, connection.id],
    staleTime: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(disconnectPath, { params, signal })),
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  return <dialog ref={dialog} className="calendar-event-dialog" aria-labelledby={titleID}
    onCancel={(event) => { if (action.pending) event.preventDefault(); }} onClose={close}>
    <h2 id={titleID}>Disconnect {connection.name}?</h2>
    {count.isPending && <p role="status">Counting affected items…</p>}
    {count.isError && <p role="alert">Could not count affected items.</p>}
    <form className="account-form" method="post" aria-labelledby={titleID} action={disconnectPath.replace('{id}', connection.id)}
      onSubmit={submit((form) => void action.run(async () => {
        if (!count.data) return;
        const { events, contacts } = count.data;
        const keep = value(form, 'copies') === 'keep';
        try {
          checkResponse(await apiClient.POST(disconnectPath, { params, body: {
            expected_events: events, expected_contacts: contacts, keep_copies: keep,
          } }));
        } catch (error) {
          if (error instanceof APIError && error.code === 'disconnect_count_changed') await count.refetch();
          throw error;
        }
        await refreshSynced(client, userID);
        dialog.current?.close();
        const affected = affectedItems(events, contacts, follows);
        disconnected(`Disconnected ${connection.name}. ` +
          (keep ? `Kept ${affected} as ${local}.` : `Removed the synced copies of ${affected}.`));
      }))}>
      {/* A background refresh of the count leaves the choice open: the backend
          refuses a Disconnect whose counts are out of date, and the refetch
          after that refusal runs inside the pending action. */}
      {count.data && <fieldset disabled={action.pending}>
        <legend>{affectedItems(count.data.events, count.data.contacts, follows)} affected</legend>
        <label><input type="radio" name="copies" value="remove" defaultChecked /> Remove synced copies from Outpost</label>
        <label><input type="radio" name="copies" value="keep" /> Keep as {local}</label>
      </fieldset>}
      {follows.books && <p>Removing also deletes the Contact Groups imported with these Address Books.</p>}
      <p>The provider keeps its data either way.</p>
      <ActionError error={action.error} />
      {action.pending && <p role="status">Disconnecting…</p>}
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" autoFocus disabled={action.pending} onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="primary-button" type="submit" disabled={action.pending || !count.data}>Disconnect</button>
      </div>
    </form>
  </dialog>;
}

function SyncProviderDefaults({ userID }: { userID: string }) {
  const client = useQueryClient();
  const action = useAction();
  const stepUp = useStepUp();
  const [saved, setSaved] = useState(false);
  const queryKey = ['admin', 'sync', userID];
  const settings = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(syncSettingsPath, { signal })),
  });
  const current = settings.data;
  return <section className="settings-group" aria-labelledby="sync-defaults-title">
    <h3 id="sync-defaults-title">Instance sync settings</h3>
    {settings.isPending && <p role="status">Loading sync settings…</p>}
    {settings.isError && <p role="alert">Could not load Instance sync settings.</p>}
    {current && <form className="account-form" method="post" action={syncSettingsPath} aria-labelledby="sync-defaults-title"
      key={current.etag} onSubmit={submit((form, element) => {
        const webhooks = element.elements.namedItem('google_webhooks');
        setSaved(false);
        void action.run(() => stepUp(async () => {
          let updated: typeof current;
          try {
            updated = requireData(await apiClient.PUT(syncSettingsPath, {
              params: { header: { 'If-Match': current.etag } },
              body: {
                feed_poll_minutes: Number(value(form, 'feed_poll_minutes')),
                active_poll_minutes: Number(value(form, 'active_poll_minutes')),
                idle_poll_minutes: Number(value(form, 'idle_poll_minutes')),
                private_origins: value(form, 'private_origins').split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
                // A disabled box is left out, which keeps the stored value.
                ...(webhooks instanceof HTMLInputElement && !webhooks.disabled ? { google_webhooks: webhooks.checked } : {}),
              },
            }));
          } catch (error) {
            if (error instanceof APIError && error.status === 412) await settings.refetch();
            throw error;
          }
          client.setQueryData(queryKey, updated);
          setSaved(true);
        }));
      })}>
      <fieldset className="account-form" disabled={action.pending}>
        <legend className="sr-only">Provider defaults</legend>
        <Field label="Feed polling interval (minutes)" name="feed_poll_minutes" type="number" min={5} max={1440}
          required defaultValue={current.feed_poll_minutes} />
        <Field label="Account polling while a User has Outpost open (minutes)" name="active_poll_minutes" type="number"
          min={1} max={60} required defaultValue={current.active_poll_minutes} />
        <Field label="Account polling while a User is away (minutes)" name="idle_poll_minutes" type="number"
          min={5} max={240} required defaultValue={current.idle_poll_minutes} />
        <label className="account-field">Approved private origins
          <small>One named HTTP(S) origin per line, including its port if needed.</small>
          <textarea name="private_origins" rows={4} defaultValue={(current.private_origins ?? []).join('\n')}
            autoCorrect="off" autoCapitalize="none" spellCheck={false} />
        </label>
        <GoogleWebhooksField settings={current} />
        <button className="primary-button" type="submit">Save sync settings</button>
      </fieldset>
      <ActionError error={action.error} />
      <p role="status">{saved ? 'Sync settings saved.' : ''}</p>
    </form>}
  </section>;
}

type SyncSettings = components['schemas']['SyncProviderSettingsOutputBody'];

/** The opt-in for Google Calendar notifications, disabled with the reason
 * when Google cannot reach this Instance. */
function GoogleWebhooksField({ settings }: { settings: SyncSettings }) {
  const hintID = useId();
  // Turning webhooks off stays possible after the public URL changed.
  const locked = !settings.google_webhooks_available && !settings.google_webhooks;
  return <div className="account-field">
    <label className="check-field">
      <input type="checkbox" name="google_webhooks" defaultChecked={settings.google_webhooks} disabled={locked}
        aria-describedby={hintID} />
      {' '}Instant updates from Google Calendar
    </label>
    <small id={hintID}>
      {settings.google_webhooks_available
        ? <>Google tells Outpost when a Calendar changes, at {settings.google_webhook_url}. Outpost still checks on the polling schedule above.</>
        : <>Can&apos;t be turned on: {settings.google_webhooks_unavailable_reason} Google accounts keep checking on the polling schedule above.</>}
    </small>
  </div>;
}
