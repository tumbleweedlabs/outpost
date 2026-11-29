import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { ActionError, Field, submit, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { newIdempotencyKey } from '../notes/api';

type Connection = components['schemas']['SyncConnectionResource'];
type Collection = components['schemas']['SyncCollectionResource'];
type Discovered = components['schemas']['DiscoveredCalendar'];
type Conflict = components['schemas']['SyncConflictResource'];
type DiscoveredBook = components['schemas']['DiscoveredAddressBook'];
type OAuthApp = components['schemas']['SyncOAuthApplication'];
type Provider = 'icloud' | 'google' | 'fastmail' | 'generic';

const discoverPath = '/api/v1/sync/connections/caldav/discover' as const;
const connectPath = '/api/v1/sync/connections/caldav' as const;
const googleDiscoverPath = '/api/v1/sync/connections/google/discover' as const;
const googleConnectPath = '/api/v1/sync/connections/google' as const;
const oauthAppsPath = '/api/v1/admin/sync/oauth-applications' as const;

const providers: { id: Provider; name: string; guide: string }[] = [
  {
    id: 'icloud', name: 'iCloud',
    guide: 'Sign in at account.apple.com, open Sign-In and Security, and create an app-specific password for Outpost. ' +
      'Use your Apple Account email as the username.',
  },
  {
    id: 'google', name: 'Google',
    guide: 'Sign in with your Google account and choose the calendars and contacts to follow. Outpost only reads them and ' +
      'never changes anything on Google.',
  },
  {
    id: 'fastmail', name: 'Fastmail',
    guide: 'In Fastmail, open Settings → Privacy & Security and create an app password with calendar (CalDAV) ' +
      'and contacts (CardDAV) access. ' +
      'Use your Fastmail email address as the username.',
  },
  {
    id: 'generic', name: 'Other CalDAV server',
    guide: 'Enter the CalDAV or CardDAV address your provider documents, such as https://cloud.example.com/remote.php/dav/. ' +
      'Outpost finds your calendars and address books from there.',
  },
];

export function providerName(provider?: string) {
  return providers.find(({ id }) => id === provider)?.name ?? 'CalDAV';
}

/** Account kinds listed under Calendar accounts rather than subscriptions. */
export const accountKinds = ['caldav', 'google'];

/** Reads and clears the OAuth callback result from the address bar once. */
function useOAuthReturn() {
  const [params] = useState(() => {
    const search = new URLSearchParams(window.location.search);
    const result = {
      grant: search.get('oauth_grant') ?? '', provider: (search.get('provider') ?? '') as Provider | '',
      reauthorized: search.get('reauthorized') ?? '', error: search.get('oauth_error') ?? '',
    };
    if (result.grant || result.reauthorized || result.error) {
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
    return result;
  });
  return params;
}

const oauthMessages: Record<string, string> = {
  denied: 'The provider sign-in was cancelled.',
  expired: 'The provider sign-in expired. Try again.',
  exchange: 'The provider did not accept the sign-in. Ask an Admin to check the OAuth application.',
  account: 'You signed in with a different Google account. Reauthorize with the account this connection follows, or connect the other account separately.',
};

export function ConnectCalendarAccount({ userID }: { userID: string }) {
  const returned = useOAuthReturn();
  const notice = returned.error ? (oauthMessages[returned.error] ?? 'The provider sign-in failed. Try again.') :
    returned.reauthorized ? 'Reauthorized. Sync resumed.' : '';
  return <>
    <p>Follow calendars and address books from iCloud, Google, Fastmail, or another CalDAV or CardDAV server.
      Changes you make to CalDAV Calendars in Outpost are sent back to the provider, unless you make the account or a Calendar read only.
      Google Calendars and Address Books are read only in Outpost for now. Copy a Contact to another Address Book to change it.</p>
    <p role="status">{notice}</p>
    <ConnectAccountForm userID={userID} grant={returned.grant} grantProvider={returned.provider} />
  </>;
}

function useOAuthChoices() {
  return useQuery({
    queryKey: ['sync-oauth-choices'],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/sync/oauth-applications', { signal })).items ?? [],
  });
}

async function startOAuth(applicationID: string, connectionID?: string) {
  const result = requireData(await apiClient.POST('/api/v1/sync/oauth/authorizations', {
    body: { application_id: applicationID, connection_id: connectionID },
  }));
  window.location.assign(result.authorization_url);
}

function ConnectAccountForm({ userID, grant, grantProvider }: { userID: string; grant: string; grantProvider: Provider | '' }) {
  const client = useQueryClient();
  const choices = useOAuthChoices();
  const [provider, setProvider] = useState<Provider>(grantProvider || 'icloud');
  const [chosenMethod, setMethod] = useState<string>(grant ? 'oauth' : 'password');
  const [found, setFound] = useState<{
    calendars: Discovered[]; books: DiscoveredBook[]; account: Record<string, string>; google: boolean;
    contactsAccess?: ContactsAccess; contactsDetail?: string;
  }>();
  const [added, setAdded] = useState(false);
  const action = useAction();
  const retryKey = useRef<string | undefined>(undefined);
  const guideID = useId();
  const pickedHeading = useRef<HTMLHeadingElement>(null);
  const guide = providers.find(({ id }) => id === provider)!;
  const oauthChoices = (choices.data ?? []).filter((choice) => choice.provider === provider);
  // Google only offers sign-in, so it starts on the first Google sign-in.
  const google = provider === 'google';
  const method = google && chosenMethod === 'password' ? (oauthChoices[0]?.id ?? '') : chosenMethod;

  // Returning from a provider sign-in lists the calendars right away.
  const discoveredGrant = useRef(false);
  useEffect(() => {
    if (!grant || !grantProvider || discoveredGrant.current) return;
    discoveredGrant.current = true;
    void action.run(() => grantProvider === 'google' ? discover({ oauth_grant_id: grant }, true) :
      discover({ provider: grantProvider, oauth_grant_id: grant }, false));
  });

  async function discover(account: Record<string, string>, google: boolean) {
    const result = requireData(await apiClient.POST(google ? googleDiscoverPath : discoverPath, { body: account as never }));
    setFound({
      calendars: result.calendars ?? [], books: result.address_books ?? [], account, google,
      contactsAccess: result.contacts_access, contactsDetail: result.contacts_detail,
    });
    retryKey.current = undefined;
  }
  // Move focus to the calendar list once discovery shows it.
  useEffect(() => { if (found) pickedHeading.current?.focus(); }, [found]);

  return <>
    <form className="account-form" method="post" action={discoverPath} aria-labelledby="connect-title"
      onChange={() => { setFound(undefined); setAdded(false); }}
      onSubmit={submit((data) => {
        setAdded(false);
        void action.run(async () => {
          if (method !== 'password') {
            await startOAuth(method);
            return;
          }
          await discover({
            provider, username: value(data, 'username').trim(), password: value(data, 'password'),
            ...(provider === 'generic' ? { server_url: value(data, 'server_url').trim() } : {}),
          }, false);
        });
      })}>
      <h4 id="connect-title">Connect an account</h4>
      <fieldset disabled={action.pending}>
        <legend>Provider</legend>
        {providers.map((choice) => <label key={choice.id}>
          <input type="radio" name="provider" value={choice.id} checked={provider === choice.id}
            aria-describedby={guideID} onChange={() => { setProvider(choice.id); setMethod('password'); }} /> {choice.name}
        </label>)}
      </fieldset>
      <p id={guideID}>{guide.guide}</p>
      {google && choices.isSuccess && oauthChoices.length === 0 &&
        <p role="status">Google sign-in is not set up yet. Ask an Admin to add it under Provider sign-in (OAuth).</p>}
      {oauthChoices.length > 0 && <fieldset disabled={action.pending}>
        <legend>Sign-in method</legend>
        {!google && <label><input type="radio" name="method" value="password" checked={method === 'password'}
          onChange={() => setMethod('password')} /> App password</label>}
        {oauthChoices.map((choice) => <label key={choice.id}>
          <input type="radio" name="method" value={choice.id} checked={method === choice.id}
            onChange={() => setMethod(choice.id)} /> Sign in with {choice.name}
        </label>)}
      </fieldset>}
      {method === 'password' && <fieldset className="account-form" disabled={action.pending}>
        <legend className="sr-only">Account details</legend>
        {provider === 'generic' && <Field label="Server URL" name="server_url" type="url" required maxLength={4096}
          autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />}
        <Field label="Username" name="username" required maxLength={320} autoComplete="off"
          autoCapitalize="none" autoCorrect="off" spellCheck={false} />
        <Field label="App password" name="password" type="password" required maxLength={1024} autoComplete="off" />
      </fieldset>}
      <button className="primary-button" type="submit" disabled={action.pending || !method}>
        {method === 'password' ? 'Find calendars and address books' : 'Continue to sign-in'}
      </button>
      {action.pending && <p role="status">Contacting the provider…</p>}
      {!found && <ActionError error={action.error} />}
      <p role="status">{added ? 'Account connected. First sync queued.' : ''}</p>
    </form>
    {found && <form className="account-form" method="post" action={found.google ? googleConnectPath : connectPath}
      aria-labelledby="pick-title" onSubmit={submit((data) => void action.run(async () => {
        const chosen = data.getAll('calendar');
        const books = data.getAll('address_book');
        requireData(await apiClient.POST(found.google ? googleConnectPath : connectPath, {
          body: {
            ...found.account, calendars: found.calendars.filter(({ href }) => chosen.includes(href)),
            address_books: found.books.filter(({ href }) => books.includes(href)),
          } as never,
          params: { header: { 'Idempotency-Key': retryKey.current ??= newIdempotencyKey() } },
        }));
        setFound(undefined);
        setAdded(true);
        await refreshSynced(client, userID);
      }))}>
      <h4 id="pick-title" ref={pickedHeading} tabIndex={-1}>
        Found {plural(found.calendars.length, 'calendar')}{found.books.length > 0 && ' and ' + plural(found.books.length, 'address book')}
      </h4>
      <fieldset disabled={action.pending}>
        <legend>Calendars to follow</legend>
        {found.calendars.map((calendar) => <label key={calendar.href}>
          <input type="checkbox" name="calendar" value={calendar.href} defaultChecked /> {calendar.name}
          {!calendar.writable && <small> · read only on the provider</small>}
        </label>)}
        {found.calendars.length === 0 && <p>No event calendars were found. You can still connect and follow calendars later.</p>}
      </fieldset>
      {found.books.length > 0 && <fieldset disabled={action.pending}>
        <legend>Address Books to follow</legend>
        {found.books.map((book) => <label key={book.href}>
          <input type="checkbox" name="address_book" value={book.href} defaultChecked /> {book.name}
        </label>)}
      </fieldset>}
      {found.google && found.contactsAccess && found.contactsAccess !== 'available' &&
        <p role="status">{discoveredContactsHint(found.contactsAccess, found.contactsDetail)}</p>}
      <p>Collections you leave unchecked stay available here.</p>
      <ActionError error={action.error} />
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" disabled={action.pending} onClick={() => setFound(undefined)}>Back</button>
        <button className="primary-button" type="submit" disabled={action.pending}>Connect account</button>
      </div>
    </form>}
  </>;
}

type ContactsAccess = 'available' | 'sign_in_again' | 'admin_required' | 'unavailable';

/** Why a Google sign-in did not offer its contacts, and how to add them. */
function discoveredContactsHint(access: ContactsAccess, detail?: string) {
  switch (access) {
    case 'sign_in_again': return 'Google did not let Outpost see your contacts. To add them, go Back, sign in again and ' +
      'allow Outpost to see your contacts. You can also connect now and add contacts later with Reauthorize.';
    case 'admin_required': return 'Outpost\'s Google sign-in does not ask for contacts yet, so only Calendars are listed. ' +
      'Ask an Admin to add the Contacts scope. After you connect, use Reauthorize on this account to add your contacts.';
    default: return `Google Contacts could not be reached, so only Calendars are listed. ${detail ?? ''}`.trim();
  }
}

/** How to add the contacts of a connected Google account, when they are missing. */
function connectionContactsHint(access: Connection['contacts_access']) {
  switch (access) {
    case 'sign_in_again': return 'Google is not letting Outpost see this account\'s contacts. Choose Reauthorize, sign in, ' +
      'and allow Outpost to see your contacts.';
    case 'admin_required': return 'To follow this account\'s contacts too, an Admin must first add the Contacts scope to the ' +
      'Google sign-in option under Provider sign-in (OAuth). Then choose Reauthorize.';
    default: return '';
  }
}

function plural(n: number, noun: string, many = noun + 's') {
  return `${n} ${n === 1 ? noun : many}`;
}

/** Synced Calendars and Address Books both live under these query roots. */
export async function refreshSynced(client: ReturnType<typeof useQueryClient>, userID: string) {
  await Promise.all([
    client.invalidateQueries({ queryKey: ['calendar', userID] }),
    client.invalidateQueries({ queryKey: ['contacts', userID] }),
  ]);
}

export function collectionStatus(collection: Collection) {
  const items = collection.pillar === 'contacts' ? 'contacts' : 'events';
  if (collection.state === 'empty_guard') return `Reported empty · ${items} kept`;
  if (collection.state === 'error') return 'Needs attention';
  if (!collection.available) return 'No longer on the provider · cached copy kept';
  if (collection.followed) return 'Following';
  return 'Available';
}

/** Local changes still on their way to the provider, or that it did not take. */
export function changeSummary(connection: Connection) {
  const pending = connection.pending_changes ?? 0;
  const failed = connection.failed_changes ?? 0;
  const conflicts = connection.conflicts ?? 0;
  return [
    pending > 0 && plural(pending, 'change', 'changes') + ' waiting to send' + (failed > 0 ? ` (${failed} retrying)` : ''),
    conflicts > 0 && plural(conflicts, 'conflict', 'conflicts') + ' to review',
  ].filter(Boolean).join(' · ');
}

function collectionAccess(connection: Connection, collection: Collection) {
  if (collection.pillar === 'contacts' || connection.kind === 'google') return 'Read only';
  if (!collection.remote_writable) return 'Read only on the provider';
  if (connection.read_only) return 'Read only for this account';
  return collection.read_only ? 'Read only' : 'Two-way sync';
}

const readOnlyCopy = 'Outpost stops sending changes. Changes already saved are still sent.';

/** The followed and available calendars of one account, plus reauthorization. */
export function AccountDetails({ connection, userID }: { connection: Connection; userID: string }) {
  const [reauthorizing, setReauthorizing] = useState(connection.state === 'reauthorization_required');
  const [unfollow, setUnfollow] = useState<Collection>();
  const client = useQueryClient();
  const action = useAction();
  const refresh = () => refreshSynced(client, userID);
  const collections = connection.collections ?? [];
  const changes = changeSummary(connection);
  // Shows the requested value until the refreshed account arrives.
  const [requested, setRequested] = useState<{ id: string; readOnly: boolean }>();
  const switchedOn = (id: string, readOnly: boolean) => requested?.id === id ? requested.readOnly : readOnly;
  const setReadOnly = (path: '/api/v1/sync/connections/{id}/read-only' | '/api/v1/sync/collections/{id}/read-only', id: string, readOnly: boolean) => {
    setRequested({ id, readOnly });
    void action.run(async () => {
      try {
        checkResponse(await apiClient.POST(path, { params: { path: { id } }, body: { read_only: readOnly } }));
        await refresh();
      } finally {
        setRequested(undefined);
      }
    });
  };
  const lists = [
    { label: 'Calendars in ', items: collections.filter(({ pillar }) => pillar !== 'contacts') },
    { label: 'Address Books in ', items: collections.filter(({ pillar }) => pillar === 'contacts') },
  ].filter(({ items }) => items.length > 0);
  // Google accounts are always read only, so they have no switches.
  const twoWay = connection.kind === 'caldav';
  const contactsHint = connectionContactsHint(connection.contacts_access);
  return <>
    <p role="status">{changes}</p>
    {contactsHint && <p>{contactsHint}</p>}
    {twoWay && <>
      <label>
        <input type="checkbox" role="switch" checked={switchedOn(connection.id, !!connection.read_only)} disabled={action.pending}
          aria-describedby={connection.id + '-read-only'}
          onChange={(event) => setReadOnly('/api/v1/sync/connections/{id}/read-only', connection.id, event.currentTarget.checked)} />
        {' '}Make every Calendar in {connection.name} read only
      </label>
      <small id={connection.id + '-read-only'}>{readOnlyCopy}</small>
    </>}
    {lists.map(({ label, items }) => <ul key={label} aria-label={label + connection.name}>
      {items.map((collection) => <li key={collection.id}>
        <strong>{collection.name}</strong> · {collectionStatus(collection)}
        {collection.followed && <> · {collectionAccess(connection, collection)}</>}
        {collection.detail && <p>{collection.detail}</p>}
        {twoWay && collection.followed && collection.remote_writable && collection.pillar !== 'contacts' && <label>
          <input type="checkbox" role="switch" checked={switchedOn(collection.id, collection.read_only)} disabled={action.pending || !!connection.read_only}
            onChange={(event) => setReadOnly('/api/v1/sync/collections/{id}/read-only', collection.id, event.currentTarget.checked)} />
          {' '}Read only: {collection.name}
        </label>}
        <div className="calendar-event-actions">
          {!collection.followed && collection.available && <button type="button" className="secondary-button" disabled={action.pending}
            onClick={() => void action.run(async () => {
              requireData(await apiClient.POST('/api/v1/sync/collections/{id}/follow', { params: { path: { id: collection.id } } }));
              await refresh();
            })}>Follow {collection.name}</button>}
          {collection.state === 'empty_guard' && <button type="button" className="secondary-button" disabled={action.pending}
            onClick={() => void action.run(async () => {
              requireData(await apiClient.POST('/api/v1/sync/collections/{id}/allow-empty', { params: { path: { id: collection.id } } }));
              await refresh();
            })}>Confirm empty and remove local {collection.pillar === 'contacts' ? 'contacts' : 'events'}</button>}
          {(collection.followed || !collection.available) && <button type="button" className="secondary-button"
            disabled={action.pending} onClick={() => setUnfollow(collection)}>
            {collection.available ? 'Stop following' : 'Remove'} {collection.name}
          </button>}
        </div>
      </li>)}
    </ul>)}
    <ActionError error={action.error} />
    {(connection.conflicts ?? 0) > 0 && <ConflictList {...{ connection, userID }} />}
    {reauthorizing ? <ReauthorizeForm {...{ connection, userID }} done={() => setReauthorizing(false)} /> :
      <button type="button" className="secondary-button" onClick={() => setReauthorizing(true)}>Reauthorize</button>}
    {unfollow && <UnfollowDialog collection={unfollow} userID={userID} close={() => setUnfollow(undefined)} />}
  </>;
}

const conflictReasons: Record<Conflict['reason'], string> = {
  changed_remotely: 'Changed on the provider first',
  deleted_remotely: 'Deleted on the provider first',
  rejected: 'The provider refused the change',
};

/** Local changes the provider did not take. The provider's copy is already live. */
function ConflictList({ connection, userID }: { connection: Connection; userID: string }) {
  const [open, setOpen] = useState<Conflict>();
  const conflicts = useQuery({
    // Under the Calendar key, so a sync or Keep remote refreshes the list.
    queryKey: ['calendar', userID, 'sync-conflicts', connection.id, connection.conflicts],
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: Conflict[] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/sync/connections/{id}/conflicts', {
          signal, params: { path: { id: connection.id }, query: { after } },
        }));
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
  const titleID = useId();
  return <section aria-labelledby={titleID}>
    <h5 id={titleID}>Conflicts</h5>
    <p>The provider's version is showing in Outpost. Your edit is saved here so you can compare.</p>
    {conflicts.isError && <p role="alert">Could not load conflicts.</p>}
    <ul aria-label={'Conflicts in ' + connection.name}>
      {conflicts.data?.map((conflict) => <li key={conflict.id}>
        <strong>{conflict.summary || 'Untitled event'}</strong> · {conflictReasons[conflict.reason]}
        {conflict.detail && <> · {conflict.detail}</>}
        {' '}<button type="button" className="secondary-button" onClick={() => setOpen(conflict)}>
          Compare versions of {conflict.summary || 'Untitled event'}
        </button>
      </li>)}
    </ul>
    {open && <ConflictDialog conflict={open} userID={userID} close={() => setOpen(undefined)} />}
  </section>;
}

function ConflictDialog({ conflict, userID, close }: { conflict: Conflict; userID: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const client = useQueryClient();
  const action = useAction();
  const params = { path: { id: conflict.id } };
  const versions = useQuery({
    queryKey: ['sync-conflict', userID, conflict.id],
    staleTime: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/sync/conflicts/{id}', { params, signal })),
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  const local = conflict.local_op === 'delete' ? 'Your version (you deleted it)' : 'Your version (not sent)';
  return <dialog ref={dialog} className="calendar-event-dialog calendar-event-dialog-full" aria-labelledby={titleID}
    onCancel={(event) => { if (action.pending) event.preventDefault(); }} onClose={close}>
    <h2 id={titleID}>{conflict.summary || 'Untitled event'}</h2>
    <p>{conflictReasons[conflict.reason]}{conflict.detail && <>: {conflict.detail}</>}</p>
    {versions.isPending && <p role="status">Loading both versions…</p>}
    {versions.isError && <p role="alert">Could not load the versions.</p>}
    {versions.data && <>
      <h3>Provider version (showing in Outpost)</h3>
      {versions.data.remote_icalendar
        ? <pre className="sync-conflict-raw" tabIndex={0} aria-label="Provider version">{versions.data.remote_icalendar}</pre>
        : <p>The provider deleted this event.</p>}
      <h3>{local}</h3>
      <pre className="sync-conflict-raw" tabIndex={0} aria-label="Your version">{versions.data.local_icalendar}</pre>
    </>}
    <p>Keep remote discards your version. The provider's version stays as it is.</p>
    <ActionError error={action.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="button" autoFocus disabled={action.pending} onClick={() => dialog.current?.close()}>Close</button>
      <button className="primary-button" type="button" disabled={action.pending} onClick={() => void action.run(async () => {
        checkResponse(await apiClient.POST('/api/v1/sync/conflicts/{id}/keep-remote', { params }));
        await client.invalidateQueries({ queryKey: ['calendar', userID] });
        dialog.current?.close();
      })}>Keep remote</button>
    </div>
  </dialog>;
}

function ReauthorizeForm({ connection, userID, done }: { connection: Connection; userID: string; done: () => void }) {
  const client = useQueryClient();
  const choices = useOAuthChoices();
  const action = useAction();
  const titleID = useId();
  const oauth = connection.auth_kind === 'oauth';
  const choice = (choices.data ?? []).find(({ provider }) => provider === connection.provider);
  return <form className="account-form" method="post" aria-labelledby={titleID}
    action={`/api/v1/sync/connections/${connection.id}/reauthorize`}
    onSubmit={submit((data, form) => void action.run(async () => {
      if (oauth) {
        if (!choice) throw new Error('Ask an Admin to configure the provider sign-in again.');
        await startOAuth(choice.id, connection.id);
        return;
      }
      requireData(await apiClient.POST('/api/v1/sync/connections/{id}/reauthorize', {
        params: { path: { id: connection.id } },
        body: { username: value(data, 'username').trim(), password: value(data, 'password') },
      }));
      form.reset();
      await refreshSynced(client, userID);
      done();
    }))}>
    <h5 id={titleID}>Reauthorize {connection.name}</h5>
    {!oauth && <fieldset className="account-form" disabled={action.pending}>
      <legend className="sr-only">New credentials</legend>
      <Field label="Username" name="username" required maxLength={320} defaultValue={connection.account_label}
        autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
      <Field label="New app password" name="password" type="password" required maxLength={1024} autoComplete="off" />
    </fieldset>}
    <ActionError error={action.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="button" disabled={action.pending} onClick={done}>Cancel</button>
      <button className="primary-button" type="submit" disabled={action.pending}>{oauth ? 'Sign in again' : 'Save and sync'}</button>
    </div>
  </form>;
}

function UnfollowDialog({ collection, userID, close }: { collection: Collection; userID: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const client = useQueryClient();
  const action = useAction();
  const path = '/api/v1/sync/collections/{id}/unfollow' as const;
  const params = { path: { id: collection.id } };
  const book = collection.pillar === 'contacts';
  const items = book ? 'contacts' : 'events';
  const count = useQuery({
    queryKey: ['sync-unfollow', userID, collection.id],
    staleTime: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(path, { params, signal })),
  });
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  return <dialog ref={dialog} className="calendar-event-dialog" aria-labelledby={titleID}
    onCancel={(event) => { if (action.pending) event.preventDefault(); }} onClose={close}>
    <h2 id={titleID}>{collection.available ? 'Stop following' : 'Remove'} {collection.name}?</h2>
    {count.isPending && <p role="status">Counting {items}…</p>}
    {count.isError && <p role="alert">Could not count affected {items}.</p>}
    <form className="account-form" method="post" aria-labelledby={titleID}
      onSubmit={submit((form) => void action.run(async () => {
        if (!count.data) return;
        try {
          checkResponse(await apiClient.POST(path, { params, body: {
            expected_events: count.data.events, expected_contacts: count.data.contacts,
            keep_copies: value(form, 'copies') === 'keep',
          } }));
        } catch (error) {
          if (error instanceof APIError && error.code === 'disconnect_count_changed') await count.refetch();
          throw error;
        }
        await refreshSynced(client, userID);
        dialog.current?.close();
      }))}>
      {count.data && <fieldset disabled={action.pending || count.isFetching}>
        <legend>{book ? plural(count.data.contacts, 'contact') : plural(count.data.events, 'event')} affected</legend>
        <label><input type="radio" name="copies" value="remove" defaultChecked /> Remove synced copies from Outpost</label>
        <label><input type="radio" name="copies" value="keep" /> Keep as a local {book ? 'Address Book' : 'Calendar'}</label>
      </fieldset>}
      {book && <p>Removing also deletes the Contact Groups imported with this Address Book.</p>}
      <p>The provider keeps its copy either way.</p>
      <ActionError error={action.error} />
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" autoFocus disabled={action.pending} onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="primary-button" type="submit" disabled={action.pending || count.isFetching || !count.data}>
          {collection.available ? 'Stop following' : 'Remove'}
        </button>
      </div>
    </form>
  </dialog>;
}

/** Admin configuration for provider OAuth applications. */
export function OAuthApplications({ userID }: { userID: string }) {
  const queryKey = ['admin', 'sync-oauth', userID];
  const apps = useQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(oauthAppsPath, { signal })).items ?? [],
  });
  const [editing, setEditing] = useState<OAuthApp | 'new'>();
  return <section className="settings-group" aria-labelledby="oauth-apps-title">
    <h3 id="oauth-apps-title">Provider sign-in (OAuth)</h3>
    <p>Register Outpost with Google, or with a CalDAV provider that supports OAuth, then enter its details here.
      Users can then sign in instead of creating an app password. Google accounts can only connect this way.</p>
    {apps.isError && <p role="alert">Could not load OAuth applications.</p>}
    <ul aria-label="OAuth applications">
      {apps.data?.map((app) => <li key={app.id}>
        <strong>{app.name}</strong> · {providerName(app.provider)} · {app.client_secret_set ? 'Client secret saved' : 'No client secret'}
        <button type="button" className="text-button" onClick={() => setEditing(app)}>Edit {app.name}</button>
      </li>)}
    </ul>
    {editing ? <OAuthApplicationForm app={editing === 'new' ? undefined : editing} queryKey={queryKey} close={() => setEditing(undefined)} /> :
      <button type="button" className="secondary-button" onClick={() => setEditing('new')}>Add OAuth application</button>}
  </section>;
}

// Google publishes fixed sign-in endpoints, so a new Google application only
// needs the client ID and secret from Google Cloud.
const googleDefaults = {
  name: 'Google', authorization_url: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_url: 'https://oauth2.googleapis.com/token',
  scopes: 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/contacts.readonly',
};

function OAuthApplicationForm({ app, queryKey, close }: { app?: OAuthApp; queryKey: string[]; close: () => void }) {
  const client = useQueryClient();
  const action = useAction();
  const stepUp = useStepUp();
  const titleID = useId();
  const [provider, setProvider] = useState(app?.provider ?? 'fastmail');
  const defaults: Partial<typeof googleDefaults> = app ?? (provider === 'google' ? googleDefaults : { name: provider === 'fastmail' ? 'Fastmail' : '' });
  return <form className="account-form" method="post" action={oauthAppsPath} aria-labelledby={titleID}
    onSubmit={submit((data) => void action.run(() => stepUp(async () => {
      const secret = value(data, 'client_secret');
      const body = {
        provider, name: value(data, 'name').trim(), authorization_url: value(data, 'authorization_url').trim(),
        token_url: value(data, 'token_url').trim(), client_id: value(data, 'client_id').trim(),
        scopes: value(data, 'scopes').trim(),
        server_url: provider === 'generic' || provider === 'google' ? value(data, 'server_url').trim() : undefined,
        client_secret: secret || undefined,
      };
      if (app) {
        requireData(await apiClient.PUT('/api/v1/admin/sync/oauth-applications/{id}', {
          params: { path: { id: app.id }, header: { 'If-Match': app.etag } }, body,
        }));
      } else {
        requireData(await apiClient.POST(oauthAppsPath, { body }));
      }
      await client.invalidateQueries({ queryKey });
      await client.invalidateQueries({ queryKey: ['sync-oauth-choices'] });
      close();
    })))}>
    <h4 id={titleID}>{app ? 'Edit ' + app.name : 'Add OAuth application'}</h4>
    <fieldset className="account-form" disabled={action.pending}>
      <legend className="sr-only">OAuth application</legend>
      {!app && <fieldset>
        <legend>Provider</legend>
        <label><input type="radio" name="provider" value="google" checked={provider === 'google'}
          onChange={() => setProvider('google')} /> Google</label>
        <label><input type="radio" name="provider" value="fastmail" checked={provider === 'fastmail'}
          onChange={() => setProvider('fastmail')} /> Fastmail</label>
        <label><input type="radio" name="provider" value="generic" checked={provider === 'generic'}
          onChange={() => setProvider('generic')} /> Other CalDAV server</label>
      </fieldset>}
      {/* Switching provider on a new application refills its defaults. */}
      <Fragment key={app ? app.id : provider}>
      {provider === 'google' && <p>In Google Cloud, enable the Google Calendar API and the People API, then create an OAuth
        client of type Web application and add the callback URL below. Paste its client ID and secret here.</p>}
      <Field label="Name shown to Users" name="name" required maxLength={64} defaultValue={defaults.name} />
      <Field label="Authorization URL" name="authorization_url" type="url" required maxLength={2048} defaultValue={defaults.authorization_url}
        autoComplete="off" autoCapitalize="none" spellCheck={false} hint="From the provider's developer documentation. Must use HTTPS." />
      <Field label="Token URL" name="token_url" type="url" required maxLength={2048} defaultValue={defaults.token_url}
        autoComplete="off" autoCapitalize="none" spellCheck={false} />
      <Field label="Client ID" name="client_id" required maxLength={512} defaultValue={app?.client_id}
        autoComplete="off" autoCapitalize="none" spellCheck={false} />
      <Field label="Client secret" name="client_secret" type="password" maxLength={2048} autoComplete="off"
        hint={app?.client_secret_set ? 'Saved. Leave empty to keep it.' : 'Leave empty for a public client.'} />
      <Field label="Scopes" name="scopes" maxLength={1024} defaultValue={defaults.scopes}
        autoComplete="off" autoCapitalize="none" spellCheck={false}
        hint={provider === 'google' ? 'Separate scopes with spaces. Keep contacts.readonly to offer Google Contacts. ' +
          'Users who connected before it was added choose Reauthorize to add their contacts.' : 'Separate scopes with spaces.'} />
      {provider === 'generic' && <Field label="CalDAV server URL" name="server_url" type="url" required maxLength={2048}
        defaultValue={app?.server_url} autoComplete="off" autoCapitalize="none" spellCheck={false} />}
      {provider === 'google' && <Field label="Calendar API address" name="server_url" type="url" maxLength={2048}
        defaultValue={app?.server_url} autoComplete="off" autoCapitalize="none" spellCheck={false}
        hint="Leave empty to use Google. Only change this to point Outpost at a test server." />}
      </Fragment>
      <p>Register this callback URL with the provider:{' '}
        <code>{app?.redirect_uri ?? window.location.origin + '/api/v1/sync/oauth/callback'}</code></p>
    </fieldset>
    <ActionError error={action.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="button" disabled={action.pending} onClick={close}>Cancel</button>
      {app && <button className="secondary-button" type="button" disabled={action.pending}
        onClick={() => void action.run(() => stepUp(async () => {
          checkResponse(await apiClient.DELETE('/api/v1/admin/sync/oauth-applications/{id}', { params: { path: { id: app.id } } }));
          await client.invalidateQueries({ queryKey });
          close();
        }))}>Remove {app.name}</button>}
      <button className="primary-button" type="submit" disabled={action.pending}>Save OAuth application</button>
    </div>
  </form>;
}
