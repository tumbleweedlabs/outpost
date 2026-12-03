import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActionError, Field, submit, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { newIdempotencyKey } from '../notes/api';
import '../calendar/calendar.css';
import './settings.css';

type Connection = components['schemas']['SyncConnectionResource'];
type Collection = components['schemas']['SyncCollectionResource'];
type Discovered = components['schemas']['DiscoveredCalendar'];
type Conflict = components['schemas']['SyncConflictResource'];
type ConflictDocument = components['schemas']['SyncConflictDocument'];
type ConflictPolicyName = components['schemas']['SetSyncConflictPolicyRequest']['conflict_policy'];
type Calendar = components['schemas']['CalendarResource'];
type AddressBook = components['schemas']['AddressBook'];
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
    guide: 'Sign in with your Google account and choose the calendars and contacts to follow. Calendar edits, ' +
      'invitations and your answers to them go back to Google, and Google emails the guests as usual. Contacts are ' +
      'read only.',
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
  if (provider === 'microsoft365') return 'Microsoft 365';
  return providers.find(({ id }) => id === provider)?.name ?? 'CalDAV';
}

/** Account kinds listed under Calendar accounts rather than subscriptions. */
export const accountKinds = ['caldav', 'google'];

export type OAuthReturn = { grant: string; provider: Provider | ''; reauthorized: string; error: string };

/** Reads and clears the OAuth callback result from the address bar once. */
export function useOAuthReturn(): OAuthReturn {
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

/** What the page says after a provider sign-in that did not end in the Add account dialog. */
export function oauthReturnNotice(returned: OAuthReturn) {
  if (returned.error) return oauthMessages[returned.error] ?? 'The provider sign-in failed. Try again.';
  return returned.reauthorized ? 'Signed in again. Sync resumed.' : '';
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

/**
 * The Add account dialog's body: choose a provider and sign in, then choose
 * the calendars and address books to follow.
 */
export function ConnectAccountForm({ userID, grant, grantProvider, connected }: {
  userID: string; grant: string; grantProvider: Provider | ''; connected: (name: string) => void;
}) {
  const client = useQueryClient();
  const choices = useOAuthChoices();
  const [provider, setProvider] = useState<Provider>(grantProvider || 'icloud');
  const [chosenMethod, setMethod] = useState<string>(grant ? 'oauth' : 'password');
  const [found, setFound] = useState<{
    calendars: Discovered[]; books: DiscoveredBook[]; account: Record<string, string>; google: boolean;
    contactsAccess?: ContactsAccess; contactsDetail?: string;
  }>();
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

  // The sign-in form stays mounted behind the picker, so Back keeps what was typed.
  return <>
    <form className="account-form sync-connect-form" method="post" action={discoverPath} aria-label="Connect an account"
      hidden={!!found}
      onSubmit={submit((data) => {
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
      <p>Follow calendars and address books from iCloud, Google, Fastmail, or another CalDAV or CardDAV server.
        Changes you make in Outpost go back to the provider unless you make them read only.</p>
      <fieldset className="sync-provider-choices" disabled={action.pending}>
        <legend>Provider</legend>
        {providers.map((choice) => <label key={choice.id}>
          <input type="radio" name="provider" value={choice.id} checked={provider === choice.id}
            aria-describedby={guideID} onChange={() => { setProvider(choice.id); setMethod('password'); }} /> {choice.name}
        </label>)}
      </fieldset>
      <p id={guideID} className="muted">{guide.guide}</p>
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
        await refreshSynced(client, userID);
        connected(found.account.username || providerName(found.google ? 'google' : provider));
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

/** Local changes still on their way to the provider. */
function pendingSummary(connection: Connection) {
  const pending = connection.pending_changes ?? 0;
  const failed = connection.failed_changes ?? 0;
  return pending > 0 ? plural(pending, 'change', 'changes') + ' waiting to send' + (failed > 0 ? ` (${failed} retrying)` : '') : '';
}

/** Whether the account has unsent local changes or conflicts to show. */
export function hasSyncChanges(connection: Connection) {
  return (connection.pending_changes ?? 0) > 0 || (connection.conflicts ?? 0) > 0;
}

/**
 * The live change count of an account. The conflict count is a button that
 * opens the conflict drawer.
 */
export function SyncChanges({ connection, userID }: { connection: Connection; userID: string }) {
  const [open, setOpen] = useState(false);
  const pending = pendingSummary(connection);
  const conflicts = connection.conflicts ?? 0;
  return <>
    {pending}
    {pending && conflicts > 0 && ' · '}
    {conflicts > 0 && <button type="button" className="text-button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {plural(conflicts, 'conflict')} to review
    </button>}
    {/* A dialog may not sit inside the paragraph that holds this count. */}
    {open && createPortal(<ConflictDrawer {...{ connection, userID }} close={() => setOpen(false)} />, document.body)}
  </>;
}

function collectionAccess(connection: Connection, collection: Collection) {
  if (!collection.remote_writable) return 'Read only on the provider';
  if (connection.needs_write_access) return 'Read only until you reauthorize';
  if (connection.read_only) return 'Read only for this account';
  return collection.read_only ? 'Read only' : 'Two-way sync';
}

const readOnlyCopy = 'Outpost stops sending changes. Changes already saved are still sent.';
const davExposureCopy = 'Followed Calendars and Address Books stay hidden from apps such as Apple Calendar, Apple Contacts and DAVx⁵ ' +
  'that connect to Outpost with an App Password. Turn one on to use it there. Read-only ones stay read only in those apps.';

function webhookCopy(connection: Connection) {
  switch (connection.webhooks) {
    case 'active': return 'Instant updates are on: Google tells Outpost when these Calendars change.';
    case 'pending': return 'Instant updates start with the next sync.';
    default: return ['Instant updates are not working, so Outpost checks on its regular schedule.', connection.webhooks_detail]
      .filter(Boolean).join(' ');
  }
}

/** The followed and available calendars of one account, plus reauthorization. */
export function AccountDetails({ connection, userID }: { connection: Connection; userID: string }) {
  const [reauthorizing, setReauthorizing] = useState(connection.state === 'reauthorization_required');
  const [unfollow, setUnfollow] = useState<Collection>();
  const client = useQueryClient();
  const action = useAction();
  const refresh = () => refreshSynced(client, userID);
  const collections = connection.collections ?? [];
  // Shows the requested value until the refreshed account arrives.
  const [requested, setRequested] = useState<{ key: string; on: boolean }>();
  const switchedOn = (key: string, on: boolean) => requested?.key === key ? requested.on : on;
  const flip = (key: string, on: boolean, send: () => Promise<Parameters<typeof checkResponse>[0]>) => {
    setRequested({ key, on });
    void action.run(async () => {
      try {
        checkResponse(await send());
        await refresh();
      } finally {
        setRequested(undefined);
      }
    });
  };
  const setReadOnly = (path: '/api/v1/sync/connections/{id}/read-only' | '/api/v1/sync/collections/{id}/read-only', id: string, readOnly: boolean) =>
    flip(id, readOnly, () => apiClient.POST(path, { params: { path: { id } }, body: { read_only: readOnly } }));
  const setDAVExposed = (id: string, exposed: boolean) =>
    flip(id + ':dav', exposed, () => apiClient.POST('/api/v1/sync/collections/{id}/dav-exposure', {
      params: { path: { id } }, body: { dav_exposed: exposed },
    }));
  const lists = [
    { label: 'Calendars in ', items: collections.filter(({ pillar }) => pillar !== 'contacts') },
    { label: 'Address Books in ', items: collections.filter(({ pillar }) => pillar === 'contacts') },
  ].filter(({ items }) => items.length > 0);
  // A Google account signed in with read-only access has no switches until
  // it is reauthorized.
  const twoWay = connection.kind === 'caldav' || (connection.kind === 'google' && !connection.needs_write_access);
  const contactsHint = connectionContactsHint(connection.contacts_access);
  return <>
    <p role="status"><SyncChanges {...{ connection, userID }} /></p>
    {contactsHint && <p>{contactsHint}</p>}
    {twoWay && <>
      <ConflictPolicy {...{ connection, userID }} />
      <label>
        <input type="checkbox" role="switch" checked={switchedOn(connection.id, !!connection.read_only)} disabled={action.pending}
          aria-describedby={connection.id + '-read-only'}
          onChange={(event) => setReadOnly('/api/v1/sync/connections/{id}/read-only', connection.id, event.currentTarget.checked)} />
        {' '}Make every Calendar and Address Book in {connection.name} read only
      </label>
      <small id={connection.id + '-read-only'}>{readOnlyCopy}</small>
    </>}
    {connection.kind === 'google' && connection.webhooks && connection.webhooks !== 'off' &&
      <p>{webhookCopy(connection)}</p>}
    {collections.some(({ followed }) => followed) &&
      <p id={connection.id + '-dav'}>{davExposureCopy}</p>}
    {lists.map(({ label, items }) => <ul key={label} aria-label={label + connection.name}>
      {items.map((collection) => <li key={collection.id}>
        <strong>{collection.name}</strong> · {collectionStatus(collection)}
        {collection.followed && <> · {collectionAccess(connection, collection)}</>}
        {collection.detail && <p>{collection.detail}</p>}
        {twoWay && collection.followed && collection.remote_writable && <label>
          <input type="checkbox" role="switch" checked={switchedOn(collection.id, collection.read_only)} disabled={action.pending || !!connection.read_only}
            onChange={(event) => setReadOnly('/api/v1/sync/collections/{id}/read-only', collection.id, event.currentTarget.checked)} />
          {' '}Read only: {collection.name}
        </label>}
        {collection.followed && <label>
          <input type="checkbox" role="switch" checked={switchedOn(collection.id + ':dav', collection.dav_exposed)} disabled={action.pending}
            aria-describedby={connection.id + '-dav'}
            onChange={(event) => setDAVExposed(collection.id, event.currentTarget.checked)} />
          {' '}Show {collection.name} to DAV clients
        </label>}
        <div className="calendar-event-actions">
          {!collection.followed && collection.available && (collection.pillar !== 'contacts' || !contactsHint) && <button type="button" className="secondary-button" disabled={action.pending}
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
    {connection.kind === 'google' && twoWay && !connection.read_only && <NewGoogleCalendar {...{ connection, userID }} />}
    {connection.needs_write_access && <p id={connection.id + '-write-access'}>
      {connection.name} was signed in with read-only access, so Outpost can only read it. To edit its events and answer
      invitations, reauthorize and allow Outpost to see, edit, share and delete your Google calendars.
    </p>}
    {reauthorizing ? <ReauthorizeForm {...{ connection, userID }} done={() => setReauthorizing(false)} /> :
      <button type="button" className="secondary-button" onClick={() => setReauthorizing(true)}
        aria-describedby={connection.needs_write_access ? connection.id + '-write-access' : undefined}>Reauthorize</button>}
    {unfollow && <UnfollowDialog collection={unfollow} userID={userID} close={() => setUnfollow(undefined)} />}
  </>;
}

/** Creates a Calendar on Google. Google assigns its ID, so this waits for Google. */
function NewGoogleCalendar({ connection, userID }: { connection: Connection; userID: string }) {
  const client = useQueryClient();
  const action = useAction();
  const titleID = useId();
  return <form className="account-form" method="post" aria-labelledby={titleID}
    action={`/api/v1/sync/connections/${connection.id}/calendars`}
    onSubmit={submit((data, form) => void action.run(async () => {
      requireData(await apiClient.POST('/api/v1/sync/connections/{id}/calendars', {
        params: { path: { id: connection.id } }, body: { name: value(data, 'name').trim() },
      }));
      form.reset();
      await refreshSynced(client, userID);
    }))}>
    <h5 id={titleID}>New Calendar in {connection.name}</h5>
    <fieldset className="account-form" disabled={action.pending}>
      <legend className="sr-only">Calendar details</legend>
      <Field label="Calendar name" name="name" required maxLength={128} autoComplete="off" />
    </fieldset>
    <ActionError error={action.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="submit" disabled={action.pending}>Create on Google</button>
    </div>
  </form>;
}

const policyChoices: { id: ConflictPolicyName; label: string; hint: string }[] = [
  { id: 'review', label: 'Ask me to review it', hint: 'The provider\'s version shows, and your edit waits in the conflict list.' },
  { id: 'remote_wins', label: 'Keep the provider\'s version', hint: 'Your edit is dropped without asking.' },
  {
    id: 'local_wins', label: 'Send my edit again',
    hint: 'Outpost sends your edit over the provider\'s version. If the provider keeps changing it, or the Calendar or Address Book is read only, you review it instead.',
  },
];

/** What Outpost does when a local edit and a provider change collide. */
function ConflictPolicy({ connection, userID }: { connection: Connection; userID: string }) {
  const client = useQueryClient();
  const action = useAction();
  const [requested, setRequested] = useState<ConflictPolicyName>();
  const current = requested ?? connection.conflict_policy ?? 'review';
  const choose = (policy: ConflictPolicyName) => {
    setRequested(policy);
    void action.run(async () => {
      try {
        checkResponse(await apiClient.POST('/api/v1/sync/connections/{id}/conflict-policy', {
          params: { path: { id: connection.id } }, body: { conflict_policy: policy },
        }));
        await refreshSynced(client, userID);
      } finally {
        setRequested(undefined);
      }
    });
  };
  return <fieldset className="sync-conflict-policy" disabled={action.pending}>
    <legend>When your edit and a provider change collide in {connection.name}</legend>
    {policyChoices.map((choice) => <div key={choice.id}>
      <label>
        <input type="radio" name={connection.id + '-conflict-policy'} value={choice.id} checked={current === choice.id}
          aria-describedby={connection.id + '-policy-' + choice.id} onChange={() => choose(choice.id)} />
        {' '}{choice.label}
      </label>
      <small id={connection.id + '-policy-' + choice.id}>{choice.hint}</small>
    </div>)}
    <p>Changing this leaves conflicts already listed as they are. Edits the provider refuses outright are always listed.</p>
    <ActionError error={action.error} />
  </fieldset>;
}

const conflictReasons: Record<Conflict['reason'], string> = {
  changed_remotely: 'Changed on the provider first',
  deleted_remotely: 'Deleted on the provider first',
  rejected: 'The provider refused the change',
};

const conflictFallbacks: Record<Conflict['kind'], string> = {
  event: 'Untitled event',
  contact: 'Unnamed Contact',
  group: 'Unnamed Contact Group',
};

const conflictNouns: Record<Conflict['kind'], string> = {
  event: 'event',
  contact: 'Contact',
  group: 'Contact Group',
};

const untitled = (conflict: Conflict) => conflict.summary || conflictFallbacks[conflict.kind];

/**
 * Local changes the provider did not take, in one drawer. The provider's copy
 * is already live; each edit waits here until the User picks a side.
 */
function ConflictDrawer({ connection, userID, close }: { connection: Connection; userID: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const confirmID = useId();
  const client = useQueryClient();
  const bulk = useAction();
  const [confirming, setConfirming] = useState(false);
  const [notice, setNotice] = useState('');
  const conflicts = useQuery({
    // Under the Calendar key, so a sync or a resolution refreshes the list.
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
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);
  const items = conflicts.data ?? [];
  const last = items.at(-1);
  return <dialog ref={dialog} className="calendar-event-dialog sync-conflict-drawer" aria-labelledby={titleID}
    onCancel={(event) => { if (bulk.pending) event.preventDefault(); }} onClose={close}>
    <h2 id={titleID}>Conflicts in {connection.name}</h2>
    <p>The provider's version is showing in Outpost. Your edit is saved here until you choose what to keep.</p>
    <p role="status">{notice}</p>
    {conflicts.isPending && <p role="status">Loading conflicts…</p>}
    {conflicts.isError && <p role="alert">Could not load conflicts.</p>}
    {conflicts.isSuccess && items.length === 0 && <p>Nothing left to review.</p>}
    {items.length > 0 && <div className="sync-conflict-list">
      {items.map((conflict) => <ConflictItem key={conflict.id} {...{ conflict, userID }} resolved={setNotice} />)}
    </div>}
    {confirming && last && <div className="sync-conflict-confirm" role="group" aria-labelledby={confirmID}>
      <p id={confirmID}>Discard your {plural(items.length, 'edit')} and keep the provider's version of each?
        Conflicts that arrive after this list loaded stay.</p>
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" disabled={bulk.pending} onClick={() => setConfirming(false)}>Cancel</button>
        <button className="primary-button" type="button" disabled={bulk.pending} onClick={() => void bulk.run(async () => {
          const result = requireData(await apiClient.POST('/api/v1/sync/connections/{id}/conflicts/keep-remote', {
            params: { path: { id: connection.id } }, body: { through_id: last.id },
          }));
          setConfirming(false);
          const noun = items.every(({ kind }) => kind === 'event') ? 'event' : 'item';
          setNotice(`Kept the provider's version of ${plural(result.resolved, noun)}.`);
          await refreshSynced(client, userID);
        })}>Keep remote for all {items.length}</button>
      </div>
    </div>}
    <ActionError error={bulk.error} />
    <div className="calendar-event-actions">
      <button className="secondary-button" type="button" autoFocus disabled={bulk.pending} onClick={() => dialog.current?.close()}>Close</button>
      {items.length > 1 && !confirming && <button className="secondary-button" type="button" onClick={() => setConfirming(true)}>
        Keep remote for all
      </button>}
    </div>
  </dialog>;
}

function ConflictItem({ conflict, userID, resolved }: { conflict: Conflict; userID: string; resolved: (notice: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  return <details className="sync-conflict" onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary><strong>{untitled(conflict)}</strong> · {conflictReasons[conflict.reason]}</summary>
    {expanded && <ConflictDetail {...{ conflict, userID, resolved }} />}
  </details>;
}

/** Writable Calendars that can hold a duplicated edit. */
function useWritableCalendars(userID: string) {
  return useQuery({
    // The agenda reads the same list under this key.
    queryKey: ['calendar', userID, 'calendars'],
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: Calendar[] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/calendars', { signal, params: { query: { after } } }));
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items.sort((a, b) => a.order - b.order);
    },
    select: (calendars) => calendars.filter((calendar) => !calendar.read_only),
  });
}

/** Writable Address Books that can hold a duplicated Contact. */
function useWritableAddressBooks(userID: string, enabled: boolean) {
  return useQuery({
    queryKey: ['contacts', userID, 'address-books', 'writable'],
    enabled,
    queryFn: async ({ signal }) => {
      let cursor: string | undefined;
      const items: AddressBook[] = [];
      do {
        const page = requireData(await apiClient.GET('/api/v1/address-books', { signal, params: { query: { cursor } } }));
        items.push(...(page.items ?? []));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return items.filter((book) => book.writable);
    },
  });
}

function ConflictDetail({ conflict, userID, resolved }: { conflict: Conflict; userID: string; resolved: (notice: string) => void }) {
  const client = useQueryClient();
  const action = useAction();
  const targetID = useId();
  const params = { path: { id: conflict.id } };
  const versions = useQuery({
    queryKey: ['calendar', userID, 'sync-conflict', conflict.id],
    staleTime: 0,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/sync/conflicts/{id}', { params, signal })),
  });
  const event = conflict.kind === 'event';
  const noun = conflictNouns[conflict.kind];
  const calendars = useWritableCalendars(userID);
  const books = useWritableAddressBooks(userID, conflict.kind === 'contact');
  const [chosen, setChosen] = useState<string>();
  // One retry key per copy request, so a resent click never makes two copies.
  const [copyKey, setCopyKey] = useState(newIdempotencyKey);
  const doc = versions.data;
  const writable: { id: string; name: string }[] = (event ? calendars.data : books.data) ?? [];
  const home = event ? doc?.calendar_id : doc?.address_book_id;
  const target = chosen ?? (writable.find(({ id }) => id === home) ?? writable[0])?.id;
  const deleted = conflict.local_op === 'delete';
  // A Contact Group cannot be copied: a second group with the same name collides.
  const copyable = !deleted && conflict.kind !== 'group';
  const finish = async (notice: string) => {
    resolved(notice);
    await refreshSynced(client, userID);
  };
  return <div className="sync-conflict-detail">
    {conflict.detail && <p>{conflict.detail}</p>}
    {versions.isPending && <p role="status">Loading both versions…</p>}
    {versions.isError && <p role="alert">Could not load the versions.</p>}
    {doc && <>
      <ChangedFields conflict={doc} />
      <details>
        <summary>{event ? 'Raw iCalendar' : 'Raw vCard'}</summary>
        <h3>Provider version (showing in Outpost)</h3>
        {doc.remote_icalendar
          ? <pre className="sync-conflict-raw" tabIndex={0} aria-label="Provider version">{doc.remote_icalendar}</pre>
          : <p>The provider deleted this {noun}.</p>}
        <h3>{deleted ? 'Your version (you deleted it)' : 'Your version (not sent)'}</h3>
        <pre className="sync-conflict-raw" tabIndex={0} aria-label="Your version">{doc.local_icalendar}</pre>
      </details>
      {!doc.writable && <p>Outpost may not change this provider {event ? 'Calendar' : 'Address Book'}, so it cannot overwrite
        the provider's version. Allow changes to the {event ? 'Calendar' : 'Address Book'}
        {copyable ? <>, or keep your edit as a separate {noun}.</> : '.'}</p>}
      {copyable && writable.length > 0 && <label className="sync-conflict-target" htmlFor={targetID}>
        {event ? 'Calendar' : 'Address Book'} for the copy
        <select id={targetID} value={target} disabled={action.pending} onChange={(event) => {
          setChosen(event.currentTarget.value);
          setCopyKey(newIdempotencyKey());
        }}>
          {writable.map((choice) => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select>
      </label>}
      <ActionError error={action.error} />
      <div className="calendar-event-actions">
        <button className="secondary-button" type="button" disabled={action.pending} onClick={() => void action.run(async () => {
          checkResponse(await apiClient.POST('/api/v1/sync/conflicts/{id}/keep-remote', { params }));
          await finish(`Kept the provider's version of ${untitled(conflict)}.`);
        })}>Keep remote</button>
        <button className="secondary-button" type="button" disabled={action.pending || !doc.writable} onClick={() => void action.run(async () => {
          try {
            checkResponse(await apiClient.POST('/api/v1/sync/conflicts/{id}/overwrite', {
              params: { ...params, header: { 'If-Match': doc.etag } },
            }));
          } catch (error) {
            // A newer provider copy arrived: show it before trying again.
            if (error instanceof APIError && error.status === 412) await versions.refetch();
            throw error;
          }
          await finish(deleted ? `Deleting ${untitled(conflict)} on the provider.` : `Sending your edit of ${untitled(conflict)} to the provider.`);
        })}>Overwrite remote with my edit</button>
        {copyable && <button className="secondary-button" type="button" disabled={action.pending || !target}
          onClick={() => void action.run(async () => {
            const request = { params: { ...params, header: { 'Idempotency-Key': copyKey } }, body: { target_id: target } };
            if (event) requireData(await apiClient.POST('/api/v1/sync/conflicts/{id}/duplicate', request));
            else requireData(await apiClient.POST('/api/v1/sync/conflicts/{id}/duplicate-contact', request));
            await finish(`Saved your edit of ${untitled(conflict)} as a separate ${noun}.`);
          })}>Duplicate as a separate item</button>}
      </div>
    </>}
  </div>;
}

/** The event, Contact or Contact Group fields that differ, side by side. */
function ChangedFields({ conflict }: { conflict: ConflictDocument }) {
  const captionID = useId();
  const changes = conflict.changes ?? [];
  if (changes.length === 0) {
    return <p>{conflict.kind === 'event' ? 'No event fields differ. Compare the raw iCalendar below.'
      : 'No Contact fields differ. Compare the raw vCard below.'}</p>;
  }
  return <div className="sync-conflict-table" role="region" tabIndex={0} aria-labelledby={captionID}>
    <table>
      <caption id={captionID}>What changed</caption>
      <thead>
        <tr><th scope="col">Field</th><th scope="col">Provider (showing)</th><th scope="col">Yours (not sent)</th></tr>
      </thead>
      <tbody>
        {changes.map((change) => <tr key={change.field}>
          <th scope="row">{change.label}</th>
          <td>{change.remote || <span className="sync-conflict-empty">{conflict.remote_icalendar ? 'Not set' : 'Deleted'}</span>}</td>
          <td>{change.local || <span className="sync-conflict-empty">{conflict.local_op === 'delete' ? 'Deleted' : 'Not set'}</span>}</td>
        </tr>)}
      </tbody>
    </table>
  </div>;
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
    <p>Register Outpost with Google, Microsoft 365, or a CalDAV provider that supports OAuth, then enter its details here.
      Users can then sign in instead of creating an app password. Google calendars and Microsoft 365 mail can only connect this way.</p>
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
  scopes: 'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/contacts',
};

// Microsoft's "common" endpoints accept work, school and personal accounts.
// Mail Accounts ask for IMAP and SMTP access when Users sign in.
const microsoftDefaults = {
  name: 'Microsoft 365', authorization_url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  token_url: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  scopes: 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access',
};

function OAuthApplicationForm({ app, queryKey, close }: { app?: OAuthApp; queryKey: string[]; close: () => void }) {
  const client = useQueryClient();
  const action = useAction();
  const stepUp = useStepUp();
  const titleID = useId();
  const [provider, setProvider] = useState(app?.provider ?? 'fastmail');
  const defaults: Partial<typeof googleDefaults> = app ?? (provider === 'google' ? googleDefaults :
    provider === 'microsoft365' ? microsoftDefaults : { name: provider === 'fastmail' ? 'Fastmail' : '' });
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
        <label><input type="radio" name="provider" value="microsoft365" checked={provider === 'microsoft365'}
          onChange={() => setProvider('microsoft365')} /> Microsoft 365</label>
        <label><input type="radio" name="provider" value="fastmail" checked={provider === 'fastmail'}
          onChange={() => setProvider('fastmail')} /> Fastmail</label>
        <label><input type="radio" name="provider" value="generic" checked={provider === 'generic'}
          onChange={() => setProvider('generic')} /> Other CalDAV server</label>
      </fieldset>}
      {/* Switching provider on a new application refills its defaults. */}
      <Fragment key={app ? app.id : provider}>
      {provider === 'google' && <p>In Google Cloud, enable the Google Calendar API and the People API, then create an OAuth
        client of type Web application and add the callback URL below. Paste its client ID and secret here. Gmail accounts
        sign in through the same application: add the https://mail.google.com/ scope to its consent screen.</p>}
      {provider === 'microsoft365' && <p>In Microsoft Entra, register an application for accounts in any organization and
        personal Microsoft accounts, add the callback URL below as a Web redirect URI, and create a client secret. Under API
        permissions, add IMAP.AccessAsUser.All, SMTP.Send and offline_access. Paste the application (client) ID and secret here.</p>}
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
        hint={provider === 'google' ? 'Separate scopes with spaces. Keep contacts to offer Google Contacts, or use contacts.readonly ' +
          'to keep them read-only. Users who connected before choose Reauthorize to add or edit their contacts.' : 'Separate scopes with spaces.'} />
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
