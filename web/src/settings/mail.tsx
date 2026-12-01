import { AlertTriangle, CheckCircle2, Mail, Plus } from 'lucide-react';
import { type CSSProperties, useId, useRef, useState } from 'react';
import { Field, submit, value } from '../account/controls';
import './settings.css';

type SecurityMode = 'tls' | 'starttls' | 'local_bridge';

interface MailAccountView {
  id: string;
  name: string;
  email: string;
  color: string;
  imap_host: string;
  imap_port: number;
  imap_security: SecurityMode;
  imap_username: string;
  smtp_host?: string;
  smtp_port?: number;
  smtp_security?: SecurityMode;
  smtp_username?: string;
  has_smtp: boolean;
  state: 'pending' | 'ready' | 'error' | 'reauthorization_required';
  last_error?: string;
  last_synced_at?: string;
  etag: string;
}

const accountColorPresets = [
  { label: 'Blue', value: '#3b82f6' },
  { label: 'Emerald', value: '#10b981' },
  { label: 'Amber', value: '#f59e0b' },
  { label: 'Rose', value: '#f43f5e' },
  { label: 'Violet', value: '#8b5cf6' },
  { label: 'Cyan', value: '#06b6d4' },
];

const placeholderAccounts: MailAccountView[] = [
  {
    id: 'mac_placeholder_personal',
    name: 'Personal',
    email: 'alex@example.com',
    color: '#3b82f6',
    imap_host: 'imap.example.com',
    imap_port: 993,
    imap_security: 'tls',
    imap_username: 'alex@example.com',
    smtp_host: 'smtp.example.com',
    smtp_port: 465,
    smtp_security: 'tls',
    smtp_username: 'alex@example.com',
    has_smtp: true,
    state: 'ready',
    last_synced_at: '2026-11-30T18:10:00Z',
    etag: '"placeholder-1"',
  },
  {
    id: 'mac_placeholder_work',
    name: 'Work',
    email: 'alex@studio.example',
    color: '#10b981',
    imap_host: 'mail.studio.example',
    imap_port: 143,
    imap_security: 'starttls',
    imap_username: 'alex@studio.example',
    has_smtp: false,
    state: 'error',
    last_error: 'Could not sign in to mail.studio.example. Check your app password.',
    last_synced_at: '2026-11-30T16:45:00Z',
    etag: '"placeholder-2"',
  },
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

function defaultIMAPPort(mode: SecurityMode) {
  switch (mode) {
    case 'tls':
      return '993';
    case 'starttls':
      return '143';
    case 'local_bridge':
      return '1143';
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

export function MailSettings({ userID: _userID }: { userID: string }) {
  const [accounts, setAccounts] = useState<MailAccountView[]>(placeholderAccounts);
  const [editingID, setEditingID] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  return (
    <section className="settings-group mail-settings-section" aria-labelledby="mail-settings-title" data-testid="mail-settings">
      <div className="mail-settings-header">
        <h2 id="mail-settings-title">Mail</h2>
        <p className="muted">
          Connect IMAP and SMTP Mail Accounts to read and send mail in Outpost. Sample data is shown while the Mail Account backend is being wired up.
        </p>
      </div>

      <p role="status" className="mail-settings-status">{notice}</p>

      <div className="mail-accounts-block" aria-labelledby="mail-connected-heading">
        <h3 id="mail-connected-heading">Connected accounts</h3>
        {accounts.length === 0 ? (
          <p className="muted">No Mail Accounts connected yet. Add one below to get started.</p>
        ) : (
          <ul className="account-list mail-account-list" aria-label="Connected Mail Accounts">
            {accounts.map((account) => (
              <li key={account.id} className="account-list-item mail-account-card" data-testid={`mail-account-${account.id}`}>
                <MailAccountCard
                  account={account}
                  editing={editingID === account.id}
                  onEdit={() => setEditingID(account.id)}
                  onCancel={() => setEditingID(null)}
                  onSave={(name, color) => {
                    setAccounts((prev) =>
                      prev.map((item) => (item.id === account.id ? { ...item, name, color } : item)),
                    );
                    setEditingID(null);
                    setNotice(`Saved changes to ${name}.`);
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </div>

      <AddMailAccountForm
        onCreated={(created) => {
          setAccounts((prev) => [...prev, created]);
          setNotice(`Added ${created.name} (${created.email}).`);
        }}
      />
    </section>
  );
}

function MailAccountCard({
  account,
  editing,
  onEdit,
  onCancel,
  onSave,
}: {
  account: MailAccountView;
  editing: boolean;
  onEdit: () => void;
  onCancel: () => void;
  onSave: (name: string, color: string) => void;
}) {
  const [draftName, setDraftName] = useState(account.name);
  const [draftColor, setDraftColor] = useState(account.color);
  const formHeadingID = useId();
  const colorID = useId();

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
              onEdit();
            }}
          >
            Rename &amp; color
          </button>
        )}
      </div>

      <dl className="mail-account-details">
        <div>
          <dt>Incoming (IMAP)</dt>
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

      {account.last_error && (
        <p role="alert" className="mail-account-error">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{account.last_error}</span>
        </p>
      )}

      {editing && (
        <form
          className="account-form mail-account-edit-form"
          aria-labelledby={formHeadingID}
          onSubmit={submit(() => {
            const trimmed = draftName.trim();
            if (!trimmed) return;
            onSave(trimmed, draftColor);
          })}
        >
          <h4 id={formHeadingID} className="sr-only">Edit {account.name}</h4>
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
          <div className="account-actions">
            <button type="submit" className="primary-button">Save changes</button>
            <button type="button" className="secondary-button" onClick={onCancel}>Cancel</button>
          </div>
        </form>
      )}
    </article>
  );
}

function AddMailAccountForm({ onCreated }: { onCreated: (account: MailAccountView) => void }) {
  const formRef = useRef<HTMLFormElement>(null);
  const [imapSecurity, setIMAPSecurity] = useState<SecurityMode>('tls');
  const [imapPort, setIMAPPort] = useState('993');
  const [imapPortTouched, setIMAPPortTouched] = useState(false);
  const [smtpSecurity, setSMTPSecurity] = useState<SecurityMode>('tls');
  const [smtpPort, setSMTPPort] = useState('465');
  const [smtpPortTouched, setSMTPPortTouched] = useState(false);
  const [color, setColor] = useState('#3b82f6');
  const [showIMAPPassword, setShowIMAPPassword] = useState(false);
  const [showSMTPPassword, setShowSMTPPassword] = useState(false);
  const [testResult, setTestResult] = useState<string>('');
  const [formError, setFormError] = useState<string>('');

  const colorID = useId();
  const imapPassID = useId();
  const smtpPassID = useId();

  function selectIMAPSecurity(next: SecurityMode) {
    setIMAPSecurity(next);
    if (!imapPortTouched) {
      setIMAPPort(defaultIMAPPort(next));
    }
    setTestResult('');
  }

  function selectSMTPSecurity(next: SecurityMode) {
    setSMTPSecurity(next);
    if (!smtpPortTouched) {
      setSMTPPort(defaultSMTPPort(next));
    }
  }

  return (
    <form
      ref={formRef}
      className="account-form mail-add-form"
      method="post"
      action="/api/v1/mail/accounts"
      aria-labelledby="mail-add-heading"
      onChange={() => {
        setFormError('');
      }}
      onSubmit={(event) => {
        const testing = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test';
        submit((data, form) => {
          setFormError('');
          setTestResult('');
          const imapHost = value(data, 'imap_host').trim();
          const parsedIMAPPort = Number(value(data, 'imap_port'));
          const imapUsername = value(data, 'imap_username').trim();
          const imapPassword = value(data, 'imap_password');

          if (!imapHost || !parsedIMAPPort || !imapUsername || !imapPassword) {
            setFormError('Enter the IMAP host, port, username, and password.');
            return;
          }

          if (testing) {
            setTestResult(`Preview mode: connection test would verify ${imapHost}:${parsedIMAPPort} (${securityLabel(imapSecurity)}).`);
            return;
          }

          const name = value(data, 'name').trim();
          const email = value(data, 'email').trim();
          const smtpHost = value(data, 'smtp_host').trim();
          const parsedSMTPPort = Number(value(data, 'smtp_port'));
          const smtpUsername = value(data, 'smtp_username').trim();

          if (!name || !email) {
            setFormError('Enter an account name and email address.');
            return;
          }

          onCreated({
            id: `mac_placeholder_${Date.now()}`,
            name,
            email,
            color,
            imap_host: imapHost,
            imap_port: parsedIMAPPort,
            imap_security: imapSecurity,
            imap_username: imapUsername,
            smtp_host: smtpHost || undefined,
            smtp_port: smtpHost ? parsedSMTPPort || Number(defaultSMTPPort(smtpSecurity)) : undefined,
            smtp_security: smtpHost ? smtpSecurity : undefined,
            smtp_username: smtpHost ? smtpUsername || imapUsername : undefined,
            has_smtp: Boolean(smtpHost),
            state: 'pending',
            etag: `"placeholder-${Date.now()}"`,
          });

          form.reset();
          setIMAPSecurity('tls');
          setIMAPPort('993');
          setIMAPPortTouched(false);
          setSMTPSecurity('tls');
          setSMTPPort('465');
          setSMTPPortTouched(false);
          setColor('#3b82f6');
          setTestResult('');
        })(event);
      }}
    >
      <h3 id="mail-add-heading" className="mail-add-heading">
        <Plus size={16} aria-hidden="true" />
        <span>Add a Generic IMAP/SMTP account</span>
      </h3>

      <fieldset className="mail-fieldset">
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
                  onClick={() => setColor(preset.value)}
                />
              ))}
            </div>
          </div>
        </div>
      </fieldset>

      <fieldset className="mail-fieldset">
        <legend>Incoming mail (IMAP)</legend>
        <div className="mail-host-port">
          <Field
            label="IMAP host"
            name="imap_host"
            required
            maxLength={253}
            placeholder="imap.example.com"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <Field
            label="IMAP port"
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
          <legend>IMAP security</legend>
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
            <span>STARTTLS (upgrade to verified TLS)</span>
          </label>

          <details className="mail-advanced-disclosure" data-testid="imap-advanced-disclosure">
            <summary>Advanced</summary>
            <div className="mail-advanced-body">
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
          </details>
        </fieldset>

        <Field
          label="IMAP username"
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
            label="IMAP password or app password"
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
      </fieldset>

      <fieldset className="mail-fieldset">
        <legend>Outgoing mail (SMTP, optional)</legend>
        <p className="muted">Leave blank to receive mail only. Add SMTP settings to send mail from this account.</p>
        <div className="mail-host-port">
          <Field
            label="SMTP host"
            name="smtp_host"
            maxLength={253}
            placeholder="smtp.example.com"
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

        <Field
          label="SMTP username (optional)"
          name="smtp_username"
          hint="Uses your IMAP username if left blank."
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
            hint="Uses your IMAP password if left blank."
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
      </fieldset>

      {formError && <p role="alert" className="inline-error">{formError}</p>}
      {testResult && (
        <p role="status" className="mail-test-success">
          <CheckCircle2 size={16} aria-hidden="true" />
          <span>{testResult}</span>
        </p>
      )}

      <div className="account-actions">
        <button type="submit" className="secondary-button" value="test" formNoValidate>
          <Mail size={15} aria-hidden="true" />
          <span>Test connection</span>
        </button>
        <button type="submit" className="primary-button">Add account</button>
      </div>
    </form>
  );
}
