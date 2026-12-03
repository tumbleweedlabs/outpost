import { AlertTriangle, CheckCircle2, Send } from 'lucide-react';
import { useState } from 'react';
import { Field, SelectField, submit, SubmitButton, value } from '../account/controls';
import './smtp.css';

type SMTPSecurity = 'tls' | 'starttls' | 'local_bridge';
type PasswordMode = 'keep' | 'replace' | 'clear';

function defaultPortFor(mode: SMTPSecurity) {
  if (mode === 'tls') return '465';
  if (mode === 'starttls') return '587';
  return '25';
}

export function AdminSMTP({ userID: _userID, adminEmail }: { userID: string; adminEmail: string }) {
  const [host, setHost] = useState('smtp.example.test');
  const [security, setSecurity] = useState<SMTPSecurity>('starttls');
  const [port, setPort] = useState('587');
  const [portTouched, setPortTouched] = useState(false);
  const [fromAddress, setFromAddress] = useState('outpost@example.test');
  const [username, setUsername] = useState('outpost-mailer');
  const [passwordMode, setPasswordMode] = useState<PasswordMode>('keep');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [savedStatus, setSavedStatus] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  function selectSecurity(next: SMTPSecurity) {
    setSecurity(next);
    if (!portTouched) setPort(defaultPortFor(next));
    setSavedStatus('');
  }

  return (
    <>
      <section className="settings-group" aria-labelledby="smtp-title" data-testid="admin-smtp">
        <div className="admin-smtp-header">
          <h2 id="smtp-title">Outbound SMTP</h2>
          <span className="admin-smtp-badge">Placeholder data</span>
        </div>
        <p>
          Configure an outbound mail server so Outpost can send test emails and storage warnings. Invite and
          password-reset links stay copyable links.
        </p>

        <form
          className="account-form"
          method="post"
          action="/api/v1/admin/settings/smtp"
          aria-labelledby="smtp-title"
          onSubmit={submit((form) => {
            const nextHost = value(form, 'smtp_host').trim();
            const nextPort = value(form, 'smtp_port').trim();
            const nextFrom = value(form, 'smtp_from').trim();
            setHost(nextHost);
            setPort(nextPort);
            setFromAddress(nextFrom);
            setUsername(value(form, 'smtp_username').trim());
            setSavedStatus(`Saved placeholder SMTP settings for ${nextHost}:${nextPort}.`);
          })}
        >
          <div className="admin-smtp-host-port">
            <Field
              label="SMTP host"
              name="smtp_host"
              value={host}
              onChange={(event) => {
                setHost(event.currentTarget.value);
                setSavedStatus('');
              }}
              required
              maxLength={255}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              hint="Hostname or IP address of your outbound relay."
            />
            <Field
              label="Port"
              name="smtp_port"
              type="number"
              min={1}
              max={65535}
              required
              value={port}
              onChange={(event) => {
                setPort(event.currentTarget.value);
                setPortTouched(true);
                setSavedStatus('');
              }}
            />
          </div>

          <fieldset className="admin-smtp-fieldset">
            <legend>Connection security</legend>
            <label className="check-field">
              <input
                type="radio"
                name="smtp_security"
                value="tls"
                checked={security === 'tls'}
                onChange={() => selectSecurity('tls')}
              />
              <span>TLS (implicit, verified certificate)</span>
            </label>
            <label className="check-field">
              <input
                type="radio"
                name="smtp_security"
                value="starttls"
                checked={security === 'starttls'}
                onChange={() => selectSecurity('starttls')}
              />
              <span>STARTTLS (upgrade to verified TLS)</span>
            </label>
            <details className="admin-smtp-advanced" data-testid="admin-smtp-advanced">
              <summary>Advanced</summary>
              <div className="admin-smtp-advanced-body">
                <label className="check-field">
                  <input
                    type="radio"
                    name="smtp_security"
                    value="local_bridge"
                    checked={security === 'local_bridge'}
                    onChange={() => selectSecurity('local_bridge')}
                  />
                  <span>Local relay (plain connection, loopback only)</span>
                </label>
                <div className="admin-smtp-warning" role="note">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <p>
                    <strong>Warning:</strong> Sends mail without TLS to a relay on this machine only (
                    <code>127.0.0.1</code>, <code>::1</code>, or <code>localhost</code>). Any remote address is
                    refused.
                  </p>
                </div>
              </div>
            </details>
          </fieldset>

          <Field
            label="From address"
            name="smtp_from"
            type="email"
            value={fromAddress}
            onChange={(event) => {
              setFromAddress(event.currentTarget.value);
              setSavedStatus('');
            }}
            required
            maxLength={254}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            hint="Address shown in the From header on notices sent by Outpost."
          />

          <Field
            label="Username (optional)"
            name="smtp_username"
            value={username}
            onChange={(event) => {
              setUsername(event.currentTarget.value);
              setSavedStatus('');
            }}
            maxLength={320}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            hint="Leave blank for a local relay that accepts mail without a login."
          />

          <SelectField
            label="Password"
            name="smtp_password_mode"
            value={passwordMode}
            hint="Stored encrypted under the Instance key and never shown again."
            onChange={(event) => {
              setPasswordMode(event.currentTarget.value as PasswordMode);
              setSavedStatus('');
            }}
          >
            <option value="keep">Keep current password</option>
            <option value="replace">Set a new password</option>
            <option value="clear">Clear password</option>
          </SelectField>

          {passwordMode === 'replace' && (
            <div className="password-field">
              <Field
                label="New SMTP password"
                name="smtp_password"
                type={passwordVisible ? 'text' : 'password'}
                required
                autoComplete="new-password"
              />
              <button
                type="button"
                className="text-button"
                aria-pressed={passwordVisible}
                onClick={() => setPasswordVisible((visible) => !visible)}
              >
                {passwordVisible ? 'Hide password' : 'Show password'}
              </button>
            </div>
          )}

          <p className="muted">
            Changing SMTP settings will require re-entering your password once connected to the server.
          </p>

          <SubmitButton pending={false}>Save SMTP settings</SubmitButton>
          <p role="status" className={savedStatus ? 'muted' : 'sr-only'}>{savedStatus}</p>
        </form>
      </section>

      <section className="settings-group" aria-labelledby="smtp-test-title" data-testid="admin-smtp-test">
        <h2 id="smtp-test-title">Test delivery</h2>
        <p>
          Send a test email to your signed-in Admin address (<strong>{adminEmail}</strong>) and inspect the mail
          server&apos;s response.
        </p>
        <div className="account-actions">
          <button
            type="button"
            className="secondary-button admin-smtp-test-action"
            onClick={() => {
              if (!host.trim() || !fromAddress.trim()) {
                setTestResult({ ok: false, message: 'Enter an SMTP host and From address before testing.' });
                return;
              }
              setTestResult({
                ok: true,
                message: `250 2.0.0 Ok: queued for ${adminEmail} via ${host.trim()}:${port || defaultPortFor(security)} (placeholder response)`,
              });
            }}
          >
            <Send size={14} aria-hidden="true" /> Send test email
          </button>
        </div>
        {testResult && (
          <div
            role={testResult.ok ? 'status' : 'alert'}
            className={testResult.ok ? 'admin-smtp-test-result' : 'inline-error'}
          >
            {testResult.ok && <CheckCircle2 size={16} aria-hidden="true" />}
            <div>
              <code>{testResult.message}</code>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
