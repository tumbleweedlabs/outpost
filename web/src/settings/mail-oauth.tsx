import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Info, KeyRound } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { ActionError, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { mailAccountsKey } from '../mail/accounts-query';
import type { MailAccount } from '../mail/api';
import { reconnectHash } from './mail-reconnect-hash';
import './mail-oauth.css';

type CreatedAccount = components['schemas']['MailAccountResource'];
type CreateBody = components['schemas']['CreateMailAccountInputBody'];
export type MailOAuthProvider = components['schemas']['OAuthApplicationChoice']['provider'];

const draftKey = 'outpost.mail-oauth-draft';

export function isOAuthProvider(provider: string): provider is MailOAuthProvider {
  return provider === 'gmail' || provider === 'microsoft365';
}

/** The company whose sign-in page a Mail provider uses. */
export function oauthCompany(provider: string) {
  return provider === 'gmail' ? 'Google' : 'Microsoft';
}

/** OAuth applications an Admin set up for Gmail and Microsoft 365. */
export function useMailOAuthApplications(userID: string) {
  return useQuery({
    queryKey: ['mail-oauth-apps', userID],
    queryFn: async ({ signal }) =>
      requireData(await apiClient.GET('/api/v1/mail/oauth-applications', { signal })).items ?? [],
  });
}

/**
 * A new account's details, kept in this tab while the User signs in at the
 * provider. The token never reaches the browser: only the grant ID comes back.
 */
export type MailOAuthDraft = Omit<
  CreateBody,
  'imap_password' | 'smtp_password' | 'oauth_grant_id'
> & {
  idempotency_key: string;
};

function saveDraft(draft: MailOAuthDraft) {
  try {
    sessionStorage.setItem(draftKey, JSON.stringify(draft));
  } catch {
    // Private windows may refuse storage; the return then asks to start over.
  }
}

function takeDraft(): MailOAuthDraft | undefined {
  try {
    const raw = sessionStorage.getItem(draftKey);
    return raw ? (JSON.parse(raw) as MailOAuthDraft) : undefined;
  } catch {
    return undefined;
  }
}

function clearDraft() {
  try {
    sessionStorage.removeItem(draftKey);
  } catch {
    // Nothing to clear.
  }
}

/** Starts a provider sign-in and leaves for the provider's page. */
export async function startMailOAuth(
  body: {
    provider?: MailOAuthProvider;
    application_id?: string;
    account_id?: string;
    login_hint?: string;
  },
  draft?: Omit<MailOAuthDraft, 'idempotency_key'>,
) {
  const started = requireData(await apiClient.POST('/api/v1/mail/oauth/authorizations', { body }));
  if (draft) saveDraft({ ...draft, idempotency_key: newIdempotencyKey() });
  window.location.assign(started.authorization_url);
}

/**
 * How a Gmail or Microsoft 365 account signs in, shown under the provider
 * picker. Gmail can still use an app password; Microsoft 365 only signs in
 * with Microsoft.
 */
export function MailSignInMethod({
  provider,
  available,
  method,
  onChange,
  disabled,
}: {
  provider: MailOAuthProvider;
  available: boolean;
  method: 'oauth' | 'password';
  onChange: (method: 'oauth' | 'password') => void;
  disabled: boolean;
}) {
  const company = oauthCompany(provider);
  if (!available) {
    return (
      <p className="mail-oauth-note" role="note" data-testid="mail-oauth-unavailable">
        <Info size={16} aria-hidden="true" />
        <span>
          Sign in with {company} is not set up on this Instance yet. Ask an admin to set it up under
          Admin → Connected accounts &amp; sync
          {provider === 'gmail' ? ', or use an app password below.' : '.'}
        </span>
      </p>
    );
  }
  return (
    <fieldset className="mail-fieldset mail-oauth-method" disabled={disabled}>
      <legend>Sign-in method</legend>
      <label className="check-field">
        <input
          type="radio"
          name="sign_in_method"
          value="oauth"
          checked={method === 'oauth'}
          onChange={() => onChange('oauth')}
        />
        <span>Sign in with {company}</span>
      </label>
      {provider === 'gmail' && (
        <label className="check-field">
          <input
            type="radio"
            name="sign_in_method"
            value="password"
            checked={method === 'password'}
            onChange={() => onChange('password')}
          />
          <span>App password</span>
        </label>
      )}
      {method === 'oauth' && (
        <p className="muted mail-oauth-hint">
          You sign in on {company}&apos;s own page. Outpost never sees your password, and it checks
          the mail server accepts the sign-in before it adds the account.
        </p>
      )}
    </fieldset>
  );
}

const returnErrors: Record<string, string> = {
  denied: 'Sign-in was cancelled, so nothing changed.',
  expired: 'That sign-in expired or was already used. Try again.',
  exchange:
    'The provider did not finish the sign-in. Try again, or ask an Admin to check the OAuth application.',
  unavailable: 'Sign-in is not available right now. Ask an Admin to check the OAuth application.',
  refused:
    'The mail server refused the new sign-in. Check that you signed in with the same account.',
  connection:
    'Outpost could not reach the mail server to check the new sign-in. Try again in a moment.',
};

/**
 * Finishes a provider sign-in when Settings → Mail loads with its result in
 * the address: creates the new account, or reports Reconnect's outcome.
 */
export function MailOAuthReturn({
  userID,
  onCreated,
  onNotice,
}: {
  userID: string;
  onCreated: (account: CreatedAccount) => void;
  onNotice: (notice: string) => void;
}) {
  const action = useAction();
  const client = useQueryClient();
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) return;
    const params = new URLSearchParams(window.location.search);
    const grant = params.get('oauth_grant');
    const provider = params.get('provider') ?? '';
    const error = params.get('oauth_error');
    const reconnected = params.get('reconnected');
    if (!grant && !error && !reconnected) return;
    handled.current = true;
    // The result is read once; a reload must not repeat it.
    window.history.replaceState(
      window.history.state,
      '',
      window.location.pathname + window.location.hash,
    );

    if (error) {
      if (!params.get('account')) clearDraft();
      void action.run(async () => {
        throw new Error(returnErrors[error] ?? returnErrors.unavailable);
      });
      return;
    }
    if (reconnected) {
      onNotice('Signed in again. Sync is starting.');
      void client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
      return;
    }
    const draft = takeDraft();
    void action.run(async () => {
      if (!draft || draft.provider !== provider) {
        throw new Error(
          'Sign-in finished, but this tab lost the account details. Add the account again.',
        );
      }
      const { idempotency_key: key, ...details } = draft;
      const created = requireData(
        await apiClient.POST('/api/v1/mail/accounts', {
          params: { header: { 'Idempotency-Key': key } },
          body: { ...details, oauth_grant_id: grant! },
        }),
      );
      clearDraft();
      await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
      onCreated(created);
    });
    // Runs once, when the page loads with a sign-in result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!action.pending && !action.error) return null;
  return (
    <div className="mail-oauth-return" data-testid="mail-oauth-return">
      {action.pending && <p role="status">Finishing sign-in and checking the mail server…</p>}
      <ActionError error={action.error} />
    </div>
  );
}

/**
 * Reconnect for an account that signs in with Google or Microsoft: the
 * provider stopped accepting Outpost's access, so the User signs in again.
 */
export function MailOAuthReconnect({ account }: { account: MailAccount }) {
  const action = useAction();
  const headingID = useId();
  const company = oauthCompany(account.provider);
  return (
    <section
      id={reconnectHash(account.id)}
      className="mail-reconnect"
      aria-labelledby={headingID}
      data-testid={`mail-reconnect-${account.id}`}
    >
      <div className="mail-reconnect-summary">
        <KeyRound size={16} aria-hidden="true" />
        <div>
          <h4 id={headingID}>Reconnect required</h4>
          <p>
            {company} no longer accepts Outpost&apos;s access to this account. Sync is paused until
            you sign in again. Mail already in Outpost stays here.
          </p>
        </div>
        <button
          type="button"
          className="primary-button"
          disabled={action.pending}
          onClick={() =>
            void action.run(() =>
              startMailOAuth({ account_id: account.id, login_hint: account.email }),
            )
          }
        >
          Sign in with {company}
        </button>
      </div>
      <ActionError error={action.error} />
    </section>
  );
}
