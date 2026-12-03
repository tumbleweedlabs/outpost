import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Info, Mail, Plus, ShieldAlert } from 'lucide-react';
import { type ChangeEvent, type CSSProperties, useId, useRef, useState } from 'react';
import { ActionError, Field, submit, useAction, value } from '../account/controls';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { newIdempotencyKey } from '../notes/api';
import { MailAllInboxesSwitch } from './mail-all-inboxes';
import { MailPlainTextDefault } from './mail-plain-text';
import { MailFolderRoles } from './mail-folder-roles';
import { MailIdentities } from './mail-identities';
import { MailLocalCopy } from './mail-local-copy';
import { MailPOP3Retention } from './mail-pop3-retention';
import {
  MailOAuthReturn,
  MailSignInMethod,
  isOAuthProvider,
  oauthCompany,
  startMailOAuth,
  useMailOAuthApplications,
} from './mail-oauth';
import { MailReconnect } from './mail-reconnect';
import { MailRemoveAccount } from './mail-remove';
import { MailRemoteImageSenders } from './mail-remote-images';
import { UndoSendSetting } from '../mail/outbox/undo-send-setting';
import './settings.css';

type MailAccount = components['schemas']['MailAccountResource'];
type ProviderPreset = components['schemas']['ProviderPreset'];
type SecurityMode = MailAccount['imap_security'];
type ProviderID = ProviderPreset['id'];

const mailAccountsPath = '/api/v1/mail/accounts' as const;
const mailAccountsTestPath = '/api/v1/mail/accounts/test' as const;
const mailProvidersPath = '/api/v1/mail/providers' as const;

const defaultProviderPresets: ProviderPreset[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'imap.gmail.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.gmail.com',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'oauth',
    app_password_required: true,
    auth_guidance:
      'Sign in with Google when your Admin has set it up. Otherwise turn on 2-Step Verification in your Google Account and create an App Password for Mail, using your full Gmail address as the username.',
    saves_sent_mail: true,
  },
  {
    id: 'microsoft365',
    name: 'Microsoft 365',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'outlook.office365.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.office365.com',
    smtp_port: 587,
    smtp_security: 'starttls',
    recommended_auth: 'oauth',
    app_password_required: false,
    auth_guidance:
      'Microsoft 365 and Outlook.com need Sign in with Microsoft for IMAP and SMTP, which your Admin sets up once for the Instance. Server settings are pre-filled below.',
    saves_sent_mail: true,
  },
  {
    id: 'fastmail',
    name: 'Fastmail',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'imap.fastmail.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.fastmail.com',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'app_password',
    app_password_required: true,
    auth_guidance:
      'Requires a Fastmail app password. In Fastmail, open Settings → Privacy & Security → Integrations → App passwords and create one with IMAP and SMTP access. Use your Fastmail email address as the username.',
    saves_sent_mail: true,
  },
  {
    id: 'icloud',
    name: 'iCloud',
    protocol: 'imap',
    enabled: true,
    incoming_host: 'imap.mail.me.com',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: 'smtp.mail.me.com',
    smtp_port: 587,
    smtp_security: 'starttls',
    recommended_auth: 'app_password',
    app_password_required: true,
    auth_guidance:
      'Requires an Apple app-specific password. Sign in at account.apple.com, open Sign-In and Security → App-Specific Passwords, and generate a password for Outpost. Use your Apple Account email as the username.',
    saves_sent_mail: false,
  },
  {
    id: 'generic',
    name: 'Generic IMAP/SMTP',
    protocol: 'imap',
    enabled: true,
    incoming_host: '',
    incoming_port: 993,
    incoming_security: 'tls',
    smtp_host: '',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'password',
    app_password_required: false,
    auth_guidance:
      'Enter the IMAP and optional SMTP server settings from your mail provider. Use an app password if your provider has two-factor authentication enabled.',
    saves_sent_mail: false,
  },
  {
    id: 'pop3',
    name: 'POP3/SMTP',
    protocol: 'pop3',
    enabled: true,
    incoming_host: '',
    incoming_port: 995,
    incoming_security: 'tls',
    smtp_host: '',
    smtp_port: 465,
    smtp_security: 'tls',
    recommended_auth: 'password',
    app_password_required: false,
    auth_guidance:
      'Enter the POP3 and optional SMTP server settings from your mail provider. Outpost downloads your mail into its own folders, and leaves it on the server unless you choose otherwise.',
    saves_sent_mail: false,
  },
];

function providerSummary(preset: ProviderPreset): string {
  if (!preset.enabled) {
    return preset.disabled_reason ?? 'Coming soon';
  }
  switch (preset.recommended_auth) {
    case 'oauth':
      return `Sign in with ${oauthCompany(preset.id)}`;
    case 'app_password':
      return 'App password required';
    default:
      return 'Custom IMAP & SMTP servers';
  }
}

function providerLabel(id: ProviderID, presets: ProviderPreset[]): string {
  return presets.find((p) => p.id === id)?.name ?? id;
}

function formatFingerprint(sha256Hex: string): string {
  const clean = sha256Hex.trim().toUpperCase();
  if (clean.length <= 16) return clean;
  return clean.match(/.{1,2}/g)?.join(':') ?? clean;
}

export function useMailProviders() {
  return useQuery({
    queryKey: ['mail', 'providers'],
    queryFn: async ({ signal }) => {
      const res = requireData(await apiClient.GET(mailProvidersPath, { signal }));
      return res.items ?? [];
    },
    placeholderData: defaultProviderPresets,
    staleTime: 5 * 60 * 1000,
  });
}

export const mailAccountsKey = (userID: string) => ['mail', userID, 'accounts'];

const accountColorPresets = [
  { label: 'Blue', value: '#3b82f6' },
  { label: 'Emerald', value: '#10b981' },
  { label: 'Amber', value: '#f59e0b' },
  { label: 'Rose', value: '#f43f5e' },
  { label: 'Violet', value: '#8b5cf6' },
  { label: 'Cyan', value: '#06b6d4' },
];

function securityLabel(mode: SecurityMode) {
  switch (mode) {
    case 'tls':
      return 'TLS';
    case 'starttls':
      return 'STARTTLS';
    case 'local_bridge':
      return 'Local bridge (plain, loopback only)';
  }
}

function defaultIMAPPort(mode: SecurityMode, protocol: ProviderPreset['protocol'] = 'imap') {
  const pop3 = protocol === 'pop3';
  switch (mode) {
    case 'tls':
      return pop3 ? '995' : '993';
    case 'starttls':
      return pop3 ? '110' : '143';
    case 'local_bridge':
      return pop3 ? '1110' : '1143';
  }
}

function defaultSMTPPort(mode: SecurityMode) {
  switch (mode) {
    case 'tls':
      return '465';
    case 'starttls':
      return '587';
    case 'local_bridge':
      return '1025';
  }
}

function swatchStyle(color: string): CSSProperties {
  return { '--mail-account-color': color } as CSSProperties;
}

function plural(n: number, singular: string, many = singular + 's') {
  return `${n} ${n === 1 ? singular : many}`;
}

export function useMailAccounts(userID: string) {
  return useQuery({
    queryKey: mailAccountsKey(userID),
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: MailAccount[] = [];
      do {
        const page = requireData(
          await apiClient.GET(mailAccountsPath, { signal, params: { query: { after } } }),
        );
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
}

export function MailSettings({ userID }: { userID: string }) {
  const accountsQuery = useMailAccounts(userID);
  const providersQuery = useMailProviders();
  const [editingID, setEditingID] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  const accounts = accountsQuery.data ?? [];
  const presets = providersQuery.data ?? defaultProviderPresets;

  return (
    <section className="settings-group mail-settings-section" aria-labelledby="mail-settings-title" data-testid="mail-settings">
      <div className="mail-settings-header">
        <h2 id="mail-settings-title">Mail</h2>
        <p className="muted">
          Connect IMAP and SMTP Mail Accounts to read and send mail in Outpost.
        </p>
      </div>

      <p role="status" className="mail-settings-status">{notice}</p>
      <MailOAuthReturn
        userID={userID}
        onNotice={setNotice}
        onCreated={(created) => setNotice(`Added ${created.name} (${created.email}).`)}
      />

      <div className="mail-accounts-block" aria-labelledby="mail-connected-heading">
        <h3 id="mail-connected-heading">Connected accounts</h3>
        {accountsQuery.isPending && <p role="status">Loading Mail Accounts…</p>}
        {accountsQuery.isError && <p role="alert" className="inline-error">Could not load Mail Accounts.</p>}
        {accountsQuery.isSuccess && accounts.length === 0 && (
          <p className="muted">No Mail Accounts connected yet. Add one below to get started.</p>
        )}
        {accounts.length > 0 && (
          <ul className="account-list mail-account-list" aria-label="Connected Mail Accounts">
            {accounts.map((account) => (
              <li key={account.id} className="account-list-item mail-account-card" data-testid={`mail-account-${account.id}`}>
                <MailAccountCard
                  userID={userID}
                  account={account}
                  presets={presets}
                  editing={editingID === account.id}
                  onEdit={() => {
                    setNotice('');
                    setEditingID(account.id);
                  }}
                  onCancel={() => setEditingID(null)}
                  onSaved={(updated) => {
                    setEditingID(null);
                    setNotice(`Saved changes to ${updated.name}.`);
                  }}
                  onRemoved={(removed) =>
                    setNotice(`Removed ${removed.name} from Outpost. Your mailbox at the provider was not changed.`)
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <div id="add-mail-account"><AddMailAccountForm
        userID={userID}
        presets={presets}
        onCreated={(created) => {
          setNotice(`Added ${created.name} (${created.email}).`);
        }}
      /></div>
      <div id="remote-images"><MailRemoteImageSenders userID={userID} /></div>
      <div id="undo-send"><UndoSendSetting userID={userID} /></div>
    </section>
  );
}

function MailAccountCard({
  userID,
  account,
  presets,
  editing,
  onEdit,
  onCancel,
  onSaved,
  onRemoved,
}: {
  userID: string;
  account: MailAccount;
  presets: ProviderPreset[];
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSaved: (updated: MailAccount) => void;
  onRemoved: (removed: MailAccount) => void;
}) {
  const client = useQueryClient();
  const action = useAction();
  const [draftName, setDraftName] = useState(account.name);
  const [draftColor, setDraftColor] = useState(account.color);
  const [draftSavesSentMail, setDraftSavesSentMail] = useState(account.saves_sent_mail);
  const [draftPinnedCertAction, setDraftPinnedCertAction] = useState<'keep' | 'replace' | 'clear'>('keep');
  const [draftPinnedCertPEM, setDraftPinnedCertPEM] = useState('');
  const formHeadingID = useId();
  const colorID = useId();
  const editCertID = useId();

  return (
    <article aria-label={account.name} className="mail-account-article">
      <div className="account-row">
        <div className="mail-account-identity">
          <span className="mail-account-swatch" style={swatchStyle(account.color)} aria-hidden="true" />
          <div className="mail-account-meta">
            <strong>{account.name}</strong>
            <span className="muted">{account.email}</span>
          </div>
        </div>
        {!editing && (
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setDraftName(account.name);
              setDraftColor(account.color);
              setDraftSavesSentMail(account.saves_sent_mail);
              setDraftPinnedCertAction('keep');
              setDraftPinnedCertPEM('');
              action.clearError();
              onEdit();
            }}
          >
            Rename &amp; color
          </button>
        )}
      </div>

      <dl className="mail-account-details">
        <div>
          <dt>Provider</dt>
          <dd>
            {providerLabel(account.provider, presets)} ·{' '}
            {account.saves_sent_mail ? 'Provider saves sent mail' : 'Outpost saves to Sent'}
          </dd>
        </div>
        <div>
          <dt>Incoming ({account.protocol === 'pop3' ? 'POP3' : 'IMAP'})</dt>
          <dd>
            <code>{account.imap_host}:{account.imap_port}</code> · {securityLabel(account.imap_security)}
          </dd>
        </div>
        <div>
          <dt>Outgoing (SMTP)</dt>
          <dd>
            {account.has_smtp && account.smtp_host ? (
              <>
                <code>{account.smtp_host}:{account.smtp_port}</code> · {securityLabel(account.smtp_security ?? 'tls')}
              </>
            ) : (
              <span className="muted">Not configured (receive only)</span>
            )}
          </dd>
        </div>
        {account.has_pinned_cert && (
          <div>
            <dt>Pinned certificate</dt>
            <dd>
              {account.tls_pinned_cert_subject && <span>{account.tls_pinned_cert_subject} · </span>}
              {account.tls_pinned_cert_sha256 && (
                <code className="mail-cert-fingerprint">SHA-256 {formatFingerprint(account.tls_pinned_cert_sha256)}</code>
              )}
              {account.tls_pinned_cert_not_after && (
                <span className="muted">
                  {' '}
                  · Expires{' '}
                  <time dateTime={account.tls_pinned_cert_not_after}>
                    {new Date(account.tls_pinned_cert_not_after).toLocaleDateString()}
                  </time>
                </span>
              )}
            </dd>
          </div>
        )}
        <div>
          <dt>Last synced</dt>
          <dd>
            {account.last_synced_at ? (
              <time dateTime={account.last_synced_at}>{new Date(account.last_synced_at).toLocaleString()}</time>
            ) : (
              <span className="muted">Not synced yet</span>
            )}
          </dd>
        </div>
      </dl>

      {!editing && <MailReconnect userID={userID} account={account} />}
      {account.last_error && account.state !== 'reauthorization_required' && (
        <p className="mail-account-error">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{account.last_error}</span>
        </p>
      )}

      {!editing && account.protocol !== 'pop3' && <MailFolderRoles userID={userID} account={account} />}
      {!editing && account.protocol !== 'pop3' && <MailLocalCopy userID={userID} account={account} />}
      {!editing && account.protocol === 'pop3' && <MailPOP3Retention userID={userID} account={account} />}
      {!editing && <MailAllInboxesSwitch userID={userID} account={account} />}
      {!editing && <MailPlainTextDefault userID={userID} account={account} />}
      {!editing && <MailIdentities userID={userID} account={account} />}
      {!editing && <MailRemoveAccount userID={userID} account={account} onRemoved={onRemoved} />}

      {editing && (
        <form
          className="account-form mail-account-edit-form"
          aria-labelledby={formHeadingID}
          onSubmit={submit(() => {
            const trimmed = draftName.trim();
            if (!trimmed) return;
            void action.run(async () => {
              let updated: MailAccount;
              const patchBody: {
                name: string;
                color: string;
                saves_sent_mail: boolean;
                tls_pinned_cert_pem?: string;
              } = {
                name: trimmed,
                color: draftColor,
                saves_sent_mail: draftSavesSentMail,
              };
              if (draftPinnedCertAction === 'clear') {
                patchBody.tls_pinned_cert_pem = '';
              } else if (draftPinnedCertAction === 'replace') {
                const trimmedPEM = draftPinnedCertPEM.trim();
                if (!trimmedPEM) {
                  throw new Error('Paste a PEM certificate before saving, or choose Keep current.');
                }
                patchBody.tls_pinned_cert_pem = trimmedPEM;
              }
              try {
                updated = requireData(
                  await apiClient.PATCH('/api/v1/mail/accounts/{id}', {
                    params: {
                      path: { id: account.id },
                      header: { 'If-Match': account.etag },
                    },
                    body: patchBody,
                  }),
                );
              } catch (error) {
                if (error instanceof APIError && error.status === 412) {
                  await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
                }
                throw error;
              }
              await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
              onSaved(updated);
            });
          })}
        >
          <h4 id={formHeadingID} className="sr-only">Edit {account.name}</h4>
          <fieldset className="account-form" disabled={action.pending}>
            <legend className="sr-only">Account display settings</legend>
            <Field
              label="Account name"
              name="name"
              required
              maxLength={128}
              value={draftName}
              onChange={(e) => setDraftName(e.currentTarget.value)}
            />
            <div className="account-field">
              <label htmlFor={colorID}>Account color</label>
              <div className="mail-color-controls">
                <input
                  id={colorID}
                  name="color"
                  type="color"
                  className="mail-color-input"
                  value={draftColor}
                  onChange={(e) => setDraftColor(e.currentTarget.value)}
                />
                <div className="mail-color-presets" role="group" aria-label="Preset colors">
                  {accountColorPresets.map((preset) => (
                    <button
                      key={preset.value}
                      type="button"
                      className="mail-color-preset"
                      style={swatchStyle(preset.value)}
                      aria-label={preset.label}
                      aria-pressed={draftColor.toLowerCase() === preset.value}
                      onClick={() => setDraftColor(preset.value)}
                    />
                  ))}
                </div>
              </div>
            </div>
            <label className="check-field">
              <input
                type="checkbox"
                name="saves_sent_mail"
                checked={draftSavesSentMail}
                onChange={(e) => setDraftSavesSentMail(e.currentTarget.checked)}
              />
              <span>Provider saves sent mail automatically</span>
            </label>
            {account.imap_security !== 'local_bridge' && (
              <details className="mail-advanced-disclosure">
                <summary>Advanced TLS certificate</summary>
                <div className="mail-advanced-body">
                  <label className="check-field">
                    <input
                      type="radio"
                      name={`cert_action_${account.id}`}
                      checked={draftPinnedCertAction === 'keep'}
                      onChange={() => setDraftPinnedCertAction('keep')}
                    />
                    <span>{account.has_pinned_cert ? 'Keep current pinned certificate' : 'Use standard verified TLS'}</span>
                  </label>
                  <label className="check-field">
                    <input
                      type="radio"
                      name={`cert_action_${account.id}`}
                      checked={draftPinnedCertAction === 'replace'}
                      onChange={() => setDraftPinnedCertAction('replace')}
                    />
                    <span>{account.has_pinned_cert ? 'Replace pinned certificate' : 'Pin a custom certificate'}</span>
                  </label>
                  {account.has_pinned_cert && (
                    <label className="check-field">
                      <input
                        type="radio"
                        name={`cert_action_${account.id}`}
                        checked={draftPinnedCertAction === 'clear'}
                        onChange={() => setDraftPinnedCertAction('clear')}
                      />
                      <span>Remove pinned certificate (return to standard verified TLS)</span>
                    </label>
                  )}
                  {draftPinnedCertAction === 'replace' && (
                    <div className="mail-cert-field">
                      <label htmlFor={editCertID}>Custom TLS certificate (PEM)</label>
                      <textarea
                        id={editCertID}
                        name="tls_pinned_cert_pem"
                        className="mail-cert-textarea"
                        rows={4}
                        maxLength={16384}
                        placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----"
                        value={draftPinnedCertPEM}
                        onChange={(e) => setDraftPinnedCertPEM(e.currentTarget.value)}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                    </div>
                  )}
                </div>
              </details>
            )}
            <ActionError error={action.error} />
            <div className="account-actions">
              <button type="submit" className="primary-button" disabled={action.pending}>
                {action.pending ? 'Saving…' : 'Save changes'}
              </button>
              <button type="button" className="secondary-button" disabled={action.pending} onClick={onCancel}>
                Cancel
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </article>
  );
}

function AddMailAccountForm({
  userID,
  presets,
  onCreated,
}: {
  userID: string;
  presets: ProviderPreset[];
  onCreated: (account: MailAccount) => void;
}) {
  const client = useQueryClient();
  const action = useAction();
  const formRef = useRef<HTMLFormElement>(null);
  const retryKey = useRef<string | undefined>(undefined);

  const [provider, setProvider] = useState<ProviderID>('generic');
  const [imapHost, setIMAPHost] = useState('');
  const [imapSecurity, setIMAPSecurity] = useState<SecurityMode>('tls');
  const [imapPort, setIMAPPort] = useState('993');
  const [imapPortTouched, setIMAPPortTouched] = useState(false);
  const [smtpHost, setSMTPHost] = useState('');
  const [smtpSecurity, setSMTPSecurity] = useState<SecurityMode>('tls');
  const [smtpPort, setSMTPPort] = useState('465');
  const [smtpPortTouched, setSMTPPortTouched] = useState(false);
  const [savesSentMail, setSavesSentMail] = useState(false);
  const [usePinnedCert, setUsePinnedCert] = useState(false);
  const [pinnedCertPEM, setPinnedCertPEM] = useState('');
  const [certReadError, setCertReadError] = useState('');
  const [color, setColor] = useState('#3b82f6');
  const [showIMAPPassword, setShowIMAPPassword] = useState(false);
  const [showSMTPPassword, setShowSMTPPassword] = useState(false);
  const [testResult, setTestResult] = useState('');
  const [testingNow, setTestingNow] = useState(false);
  const [signInMethod, setSignInMethod] = useState<'oauth' | 'password'>('oauth');
  const oauthApps = useMailOAuthApplications(userID);
  const oauthApp = isOAuthProvider(provider) ? oauthApps.data?.find((app) => app.provider === provider) : undefined;
  // Gmail and Microsoft 365 sign in on the provider's page when an Admin set it up.
  const oauthMode = oauthApp !== undefined && signInMethod === 'oauth';

  const providerGuideID = useId();
  const colorID = useId();
  const imapPassID = useId();
  const smtpPassID = useId();
  const pinnedCertID = useId();
  const pinnedCertHintID = useId();
  const pinnedCertFileID = useId();

  const genericFallback = defaultProviderPresets.find((p) => p.id === 'generic')!;
  const selectedPreset = presets.find((p) => p.id === provider) ?? presets.find((p) => p.id === 'generic') ?? genericFallback;
  const incoming = selectedPreset.protocol === 'pop3' ? 'POP3' : 'IMAP';

  function selectProvider(nextID: ProviderID) {
    const preset = presets.find((p) => p.id === nextID);
    if (!preset || !preset.enabled) return;
    setProvider(preset.id);
    setIMAPHost(preset.incoming_host ?? '');
    setIMAPSecurity(preset.incoming_security ?? 'tls');
    setIMAPPort(String(preset.incoming_port ?? 993));
    setIMAPPortTouched(false);
    setSMTPHost(preset.smtp_host ?? '');
    setSMTPSecurity(preset.smtp_security ?? 'tls');
    setSMTPPort(String(preset.smtp_port ?? 465));
    setSMTPPortTouched(false);
    setSavesSentMail(preset.saves_sent_mail);
    setSignInMethod('oauth');
    retryKey.current = undefined;
    setTestResult('');
    action.clearError();
  }

  function selectIMAPSecurity(next: SecurityMode) {
    setIMAPSecurity(next);
    if (!imapPortTouched) {
      setIMAPPort(defaultIMAPPort(next, selectedPreset.protocol));
    }
    if (next === 'local_bridge') {
      setUsePinnedCert(false);
      setPinnedCertPEM('');
      setCertReadError('');
    }
    retryKey.current = undefined;
    setTestResult('');
    action.clearError();
  }

  function selectSMTPSecurity(next: SecurityMode) {
    setSMTPSecurity(next);
    if (!smtpPortTouched) {
      setSMTPPort(defaultSMTPPort(next));
    }
    retryKey.current = undefined;
    action.clearError();
  }

  function handleCertFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    setCertReadError('');
    if (file.size > 16 * 1024) {
      setCertReadError('Certificate file is larger than 16 KB. Choose a single PEM certificate file.');
      return;
    }
    void file.text().then(
      (text) => {
        setPinnedCertPEM(text.trim());
        retryKey.current = undefined;
        setTestResult('');
        action.clearError();
      },
      () => {
        setCertReadError('Could not read the selected certificate file.');
      },
    );
  }

  return (
    <form
      ref={formRef}
      className="account-form mail-add-form"
      method="post"
      action={mailAccountsPath}
      aria-labelledby="mail-add-heading"
      onChange={() => {
        retryKey.current = undefined;
        setTestResult('');
        action.clearError();
      }}
      onSubmit={(event) => {
        const testing = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test';
        submit((data, form) => {
          setTestResult('');
          const trimmedIMAPHost = imapHost.trim();
          const parsedIMAPPort = Number(imapPort);
          if (oauthMode && isOAuthProvider(provider)) {
            const email = value(data, 'email').trim();
            const pinned = usePinnedCert && imapSecurity !== 'local_bridge' ? pinnedCertPEM.trim() : '';
            void action.run(() =>
              startMailOAuth(
                { provider, application_id: oauthApp.id, login_hint: email },
                {
                  name: value(data, 'name').trim(),
                  email,
                  color,
                  provider,
                  imap_host: trimmedIMAPHost,
                  imap_port: parsedIMAPPort,
                  imap_security: imapSecurity,
                  imap_username: email,
                  saves_sent_mail: savesSentMail,
                  ...(pinned ? { tls_pinned_cert_pem: pinned } : {}),
                  ...(smtpHost.trim()
                    ? {
                        smtp_host: smtpHost.trim(),
                        smtp_port: Number(smtpPort) || Number(defaultSMTPPort(smtpSecurity)),
                        smtp_security: smtpSecurity,
                      }
                    : {}),
                },
              ),
            );
            return;
          }
          const imapUsername = value(data, 'imap_username').trim();
          const imapPassword = value(data, 'imap_password');

          const trimmedPinnedPEM = usePinnedCert && imapSecurity !== 'local_bridge' ? pinnedCertPEM.trim() : '';

          if (testing) {
            if (!trimmedIMAPHost || !Number.isInteger(parsedIMAPPort) || parsedIMAPPort < 1 || parsedIMAPPort > 65535 || !imapUsername || !imapPassword) {
              void action.run(async () => {
                throw new Error(`Enter the ${incoming} host, port, username, and password before testing.`);
              });
              return;
            }
            if (usePinnedCert && imapSecurity !== 'local_bridge' && !trimmedPinnedPEM) {
              void action.run(async () => {
                throw new Error('Paste a PEM certificate or uncheck the pinned custom certificate option.');
              });
              return;
            }
            setTestingNow(true);
            void action.run(async () => {
              try {
                const res = requireData(
                  await apiClient.POST(mailAccountsTestPath, {
                    body: {
                      provider,
                      imap_host: trimmedIMAPHost,
                      imap_port: parsedIMAPPort,
                      imap_security: imapSecurity,
                      imap_username: imapUsername,
                      imap_password: imapPassword,
                      ...(trimmedPinnedPEM ? { tls_pinned_cert_pem: trimmedPinnedPEM } : {}),
                      ...(smtpHost.trim() ? {
                        smtp_host: smtpHost.trim(), smtp_port: Number(smtpPort) || Number(defaultSMTPPort(smtpSecurity)), smtp_security: smtpSecurity,
                        smtp_username: value(data, 'smtp_username').trim() || undefined, smtp_password: value(data, 'smtp_password') || undefined,
                      } : {}),
                    },
                  }),
                );
                setTestResult(
                  `Connected to ${trimmedIMAPHost}:${parsedIMAPPort}.`
                  + (incoming === 'IMAP' ? ` Found ${plural(res.mailboxes, 'mailbox', 'mailboxes')}.` : '')
                  + (res.smtp?.ok ? ` Signed in to ${smtpHost.trim()} for sending.` : ''),
                );
              } finally {
                setTestingNow(false);
              }
            });
            return;
          }

          const name = value(data, 'name').trim();
          const email = value(data, 'email').trim();
          const trimmedSMTPHost = smtpHost.trim();
          const parsedSMTPPort = Number(smtpPort);
          const smtpUsername = value(data, 'smtp_username').trim();
          const smtpPassword = value(data, 'smtp_password');

          void action.run(async () => {
            if (usePinnedCert && imapSecurity !== 'local_bridge' && !trimmedPinnedPEM) {
              throw new Error('Paste a PEM certificate or uncheck the pinned custom certificate option.');
            }
            const created = requireData(
              await apiClient.POST(mailAccountsPath, {
                params: {
                  header: { 'Idempotency-Key': (retryKey.current ??= newIdempotencyKey()) },
                },
                body: {
                  name,
                  email,
                  color,
                  provider,
                  imap_host: trimmedIMAPHost,
                  imap_port: parsedIMAPPort,
                  imap_security: imapSecurity,
                  imap_username: imapUsername,
                  imap_password: imapPassword,
                  saves_sent_mail: savesSentMail,
                  ...(trimmedPinnedPEM ? { tls_pinned_cert_pem: trimmedPinnedPEM } : {}),
                  ...(trimmedSMTPHost
                    ? {
                        smtp_host: trimmedSMTPHost,
                        smtp_port: parsedSMTPPort || Number(defaultSMTPPort(smtpSecurity)),
                        smtp_security: smtpSecurity,
                        ...(smtpUsername ? { smtp_username: smtpUsername } : {}),
                        ...(smtpPassword ? { smtp_password: smtpPassword } : {}),
                      }
                    : {}),
                },
              }),
            );
            retryKey.current = undefined;
            form.reset();
            setProvider('generic');
            setIMAPHost('');
            setIMAPSecurity('tls');
            setIMAPPort('993');
            setIMAPPortTouched(false);
            setSMTPHost('');
            setSMTPSecurity('tls');
            setSMTPPort('465');
            setSMTPPortTouched(false);
            setSavesSentMail(false);
            setUsePinnedCert(false);
            setPinnedCertPEM('');
            setCertReadError('');
            setColor('#3b82f6');
            setShowIMAPPassword(false);
            setShowSMTPPassword(false);
            setTestResult('');
            await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
            onCreated(created);
          });
        })(event);
      }}
    >
      <h3 id="mail-add-heading" className="mail-add-heading">
        <Plus size={16} aria-hidden="true" />
        <span>Add a Mail Account</span>
      </h3>

      <fieldset className="mail-fieldset" disabled={action.pending} data-testid="mail-provider-picker">
        <legend>Provider</legend>
        <div className="mail-provider-grid">
          {presets.map((preset) => (
            <label
              key={preset.id}
              className="mail-provider-option"
              data-disabled={preset.enabled ? undefined : 'true'}
            >
              <input
                type="radio"
                name="provider"
                value={preset.id}
                checked={provider === preset.id}
                disabled={!preset.enabled}
                aria-describedby={providerGuideID}
                onChange={() => selectProvider(preset.id)}
              />
              <span className="mail-provider-option-body">
                <span className="mail-provider-option-title">
                  <span>{preset.name}</span>
                  {!preset.enabled && <span className="mail-provider-badge">Coming soon</span>}
                </span>
                <span className="mail-provider-option-meta">{providerSummary(preset)}</span>
              </span>
            </label>
          ))}
        </div>

        <div id={providerGuideID} className="mail-provider-guide" role="note" data-testid="mail-provider-guide">
          <Info size={16} aria-hidden="true" />
          <div className="mail-provider-guide-body">
            <p>{selectedPreset.auth_guidance}</p>
            <p className="muted">
              {selectedPreset.saves_sent_mail
                ? `${selectedPreset.name} saves sent mail automatically, so Outpost won't append a duplicate copy to Sent.`
                : 'Outpost will save a copy of messages you send to your Sent folder.'}
            </p>
          </div>
        </div>
      </fieldset>

      {isOAuthProvider(provider) && oauthApps.isSuccess && (
        <MailSignInMethod
          provider={provider}
          available={oauthApp !== undefined}
          method={signInMethod}
          onChange={(next) => {
            setSignInMethod(next);
            setTestResult('');
            action.clearError();
          }}
          disabled={action.pending}
        />
      )}

      <fieldset className="mail-fieldset" disabled={action.pending}>
        <legend>Account</legend>
        <Field label="Account name" name="name" required maxLength={128} placeholder="Personal" autoComplete="off" />
        <Field
          label="Email address"
          name="email"
          type="email"
          inputMode="email"
          required
          maxLength={320}
          placeholder="alex@example.com"
          autoComplete="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <div className="account-field">
          <label htmlFor={colorID}>Account color</label>
          <div className="mail-color-controls">
            <input
              id={colorID}
              name="color"
              type="color"
              className="mail-color-input"
              value={color}
              onChange={(e) => setColor(e.currentTarget.value)}
            />
            <div className="mail-color-presets" role="group" aria-label="Preset account colors">
              {accountColorPresets.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className="mail-color-preset"
                  style={swatchStyle(preset.value)}
                  aria-label={preset.label}
                  aria-pressed={color.toLowerCase() === preset.value}
                  onClick={() => {
                    retryKey.current = undefined;
                    action.clearError();
                    setColor(preset.value);
                  }}
                />
              ))}
            </div>
          </div>
        </div>
      </fieldset>

      <fieldset className="mail-fieldset" disabled={action.pending}>
        <legend>Incoming mail ({incoming})</legend>
        <div className="mail-host-port">
          <Field
            label={`${incoming} host`}
            name="imap_host"
            required
            maxLength={253}
            placeholder={incoming === 'POP3' ? 'pop.example.com' : 'imap.example.com'}
            value={imapHost}
            onChange={(e) => setIMAPHost(e.currentTarget.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <Field
            label={`${incoming} port`}
            name="imap_port"
            type="number"
            min={1}
            max={65535}
            required
            value={imapPort}
            onChange={(e) => {
              setIMAPPort(e.currentTarget.value);
              setIMAPPortTouched(true);
            }}
          />
        </div>

        <fieldset className="mail-security-group">
          <legend>{incoming} security</legend>
          <label className="check-field">
            <input
              type="radio"
              name="imap_security"
              value="tls"
              checked={imapSecurity === 'tls'}
              onChange={() => selectIMAPSecurity('tls')}
            />
            <span>TLS (implicit, verified certificate)</span>
          </label>
          <label className="check-field">
            <input
              type="radio"
              name="imap_security"
              value="starttls"
              checked={imapSecurity === 'starttls'}
              onChange={() => selectIMAPSecurity('starttls')}
            />
            <span>{incoming === 'POP3' ? 'STLS' : 'STARTTLS'} (upgrade to verified TLS)</span>
          </label>

          <details className="mail-advanced-disclosure" data-testid="imap-advanced-disclosure">
            <summary>Advanced TLS &amp; local bridge</summary>
            <div className="mail-advanced-body">
              <div className="mail-advanced-section" data-testid="imap-pinned-cert-section">
                <label className="check-field">
                  <input
                    type="checkbox"
                    name="use_pinned_cert"
                    checked={usePinnedCert}
                    disabled={imapSecurity === 'local_bridge'}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setUsePinnedCert(checked);
                      if (!checked) {
                        setPinnedCertPEM('');
                        setCertReadError('');
                      }
                    }}
                  />
                  <span>Trust a pinned custom certificate for this account</span>
                </label>
                <div className="mail-security-warning" role="note">
                  <ShieldAlert size={16} aria-hidden="true" />
                  <p>
                    <strong>Warning:</strong> Pinning a custom certificate bypasses standard certificate authority
                    verification for this account only. Only trust a certificate you obtained directly from your mail
                    server. Outpost refuses any certificate that does not match this pin (or, if you pin a custom CA
                    certificate, is not signed by it for your mail server&apos;s host) until you update the pin.
                  </p>
                </div>
                {usePinnedCert && imapSecurity !== 'local_bridge' && (
                  <div className="mail-cert-field">
                    <label htmlFor={pinnedCertID}>Custom TLS certificate (PEM)</label>
                    <small id={pinnedCertHintID}>
                      Paste the server&apos;s PEM certificate (starting with <code>-----BEGIN CERTIFICATE-----</code>)
                      or choose a <code>.pem</code> or <code>.crt</code> file.
                    </small>
                    <textarea
                      id={pinnedCertID}
                      name="tls_pinned_cert_pem"
                      className="mail-cert-textarea"
                      rows={5}
                      maxLength={16384}
                      required={usePinnedCert}
                      aria-describedby={pinnedCertHintID}
                      placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----"
                      value={pinnedCertPEM}
                      onChange={(e) => {
                        setPinnedCertPEM(e.currentTarget.value);
                        setCertReadError('');
                      }}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <div className="mail-cert-actions">
                      <label htmlFor={pinnedCertFileID} className="sr-only">
                        Load PEM certificate file
                      </label>
                      <input
                        id={pinnedCertFileID}
                        type="file"
                        accept=".pem,.crt,.cer,application/x-pem-file,application/pkix-cert"
                        className="mail-cert-file-input"
                        onChange={handleCertFileChange}
                      />
                    </div>
                    {certReadError && (
                      <p role="alert" className="inline-error">
                        {certReadError}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="mail-advanced-section">
                <label className="check-field">
                  <input
                    type="radio"
                    name="imap_security"
                    value="local_bridge"
                    checked={imapSecurity === 'local_bridge'}
                    onChange={() => selectIMAPSecurity('local_bridge')}
                  />
                  <span>Local bridge (plain connection, loopback only)</span>
                </label>
                <div className="mail-security-warning" role="note">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <p>
                    <strong>Warning:</strong> Local bridge connects without TLS encryption. Use it only for a local mail
                    bridge running on this same machine (such as Proton Mail Bridge on <code>127.0.0.1</code> or{' '}
                    <code>localhost</code>). Outpost refuses any non-loopback address in this mode.
                  </p>
                </div>
              </div>
            </div>
          </details>
        </fieldset>

        {!oauthMode && (<>
        <Field
          label={`${incoming} username`}
          name="imap_username"
          required
          maxLength={320}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />

        <div className="password-field">
          <Field
            id={imapPassID}
            label={selectedPreset.app_password_required ? 'App password' : `${incoming} password or app password`}
            name="imap_password"
            type={showIMAPPassword ? 'text' : 'password'}
            required
            maxLength={1024}
            autoComplete="off"
          />
          <button
            type="button"
            className="text-button"
            aria-pressed={showIMAPPassword}
            onClick={() => setShowIMAPPassword((prev) => !prev)}
          >
            {showIMAPPassword ? 'Hide password' : 'Show password'}
          </button>
        </div>
        </>)}
      </fieldset>

      <fieldset className="mail-fieldset" disabled={action.pending}>
        <legend>Outgoing mail (SMTP, optional)</legend>
        <p className="muted">Leave blank to receive mail only. Add SMTP settings to send mail from this account.</p>
        <div className="mail-host-port">
          <Field
            label="SMTP host"
            name="smtp_host"
            maxLength={253}
            placeholder="smtp.example.com"
            value={smtpHost}
            onChange={(e) => setSMTPHost(e.currentTarget.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <Field
            label="SMTP port"
            name="smtp_port"
            type="number"
            min={1}
            max={65535}
            value={smtpPort}
            onChange={(e) => {
              setSMTPPort(e.currentTarget.value);
              setSMTPPortTouched(true);
            }}
          />
        </div>

        <fieldset className="mail-security-group">
          <legend>SMTP security</legend>
          <label className="check-field">
            <input
              type="radio"
              name="smtp_security"
              value="tls"
              checked={smtpSecurity === 'tls'}
              onChange={() => selectSMTPSecurity('tls')}
            />
            <span>TLS (implicit, verified certificate)</span>
          </label>
          <label className="check-field">
            <input
              type="radio"
              name="smtp_security"
              value="starttls"
              checked={smtpSecurity === 'starttls'}
              onChange={() => selectSMTPSecurity('starttls')}
            />
            <span>STARTTLS (upgrade to verified TLS)</span>
          </label>
          <details className="mail-advanced-disclosure" data-testid="smtp-advanced-disclosure">
            <summary>Advanced</summary>
            <div className="mail-advanced-body">
              <label className="check-field">
                <input
                  type="radio"
                  name="smtp_security"
                  value="local_bridge"
                  checked={smtpSecurity === 'local_bridge'}
                  onChange={() => selectSMTPSecurity('local_bridge')}
                />
                <span>Local bridge (plain connection, loopback only)</span>
              </label>
              <div className="mail-security-warning" role="note">
                <AlertTriangle size={16} aria-hidden="true" />
                <p>
                  <strong>Warning:</strong> Sends outgoing mail without TLS to a bridge on this machine only
                  (<code>127.0.0.1</code>, <code>::1</code>, or <code>localhost</code>). Any remote address is refused.
                </p>
              </div>
            </div>
          </details>
        </fieldset>

        {!oauthMode && (<>
        <Field
          label="SMTP username (optional)"
          name="smtp_username"
          hint={`Uses your ${incoming} username if left blank.`}
          maxLength={320}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />

        <div className="password-field">
          <Field
            id={smtpPassID}
            label="SMTP password (optional)"
            name="smtp_password"
            hint={`Uses your ${incoming} password if left blank.`}
            type={showSMTPPassword ? 'text' : 'password'}
            maxLength={1024}
            autoComplete="off"
          />
          <button
            type="button"
            className="text-button"
            aria-pressed={showSMTPPassword}
            onClick={() => setShowSMTPPassword((prev) => !prev)}
          >
            {showSMTPPassword ? 'Hide password' : 'Show password'}
          </button>
        </div>
        </>)}

        <label className="check-field">
          <input
            type="checkbox"
            name="saves_sent_mail"
            checked={savesSentMail}
            onChange={(e) => setSavesSentMail(e.currentTarget.checked)}
          />
          <span>Provider saves sent mail automatically (skip appending to Sent)</span>
        </label>
      </fieldset>

      <ActionError error={action.error} />
      {action.pending && (
        <p role="status">
          {testingNow ? 'Testing IMAP connection…' : oauthMode ? `Opening ${oauthCompany(provider)} sign-in…` : 'Adding Mail Account…'}
        </p>
      )}
      {testResult && (
        <p role="status" className="mail-test-success">
          <CheckCircle2 size={16} aria-hidden="true" />
          <span>{testResult}</span>
        </p>
      )}

      <div className="account-actions">
        {!oauthMode && (
          <button type="submit" className="secondary-button" value="test" formNoValidate disabled={action.pending}>
            <Mail size={15} aria-hidden="true" />
            <span>Test connection</span>
          </button>
        )}
        <button type="submit" className="primary-button" disabled={action.pending}>
          {oauthMode ? `Continue to ${oauthCompany(provider)} sign-in` : 'Add account'}
        </button>
      </div>
    </form>
  );
}
