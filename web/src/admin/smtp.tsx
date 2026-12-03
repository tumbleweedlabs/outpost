import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Send } from 'lucide-react';
import { useState } from 'react';
import { ActionError, Field, SelectField, submit, SubmitButton, useAction, value } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import './smtp.css';

type Settings = components['schemas']['SMTPSettingsView'];
type Patch = components['schemas']['SMTPSettingsPatch'];
type TestResult = components['schemas']['SMTPTestEmailResult'];
type SMTPSecurity = Settings['security'];
type PasswordMode = 'keep' | 'replace' | 'clear';

const lockText = 'Managed by config';

function defaultPortFor(mode: SMTPSecurity) {
  if (mode === 'tls') return '465';
  if (mode === 'starttls') return '587';
  return '25';
}

export function AdminSMTP({ userID, adminEmail }: { userID: string; adminEmail: string }) {
  const endpoint = '/api/v1/admin/settings/smtp' as const;
  const queryKey = ['admin', 'smtp', userID];
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState(false);
  const { data } = useSuspenseQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });

  return (
    <SMTPForm
      key={JSON.stringify(data)}
      settings={data}
      adminEmail={adminEmail}
      saved={saved}
      clearSaved={() => setSaved(false)}
      save={async (patch) => {
        const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData(queryKey, updated);
        setSaved(true);
      }}
    />
  );
}

function SMTPForm({
  settings,
  adminEmail,
  saved,
  clearSaved,
  save,
}: {
  settings: Settings;
  adminEmail: string;
  saved: boolean;
  clearSaved: () => void;
  save: (patch: Patch) => Promise<void>;
}) {
  const action = useAction();
  const testAction = useAction();
  const stepUp = useStepUp();

  const [host, setHost] = useState(settings.host);
  const [security, setSecurity] = useState<SMTPSecurity>(settings.security);
  const [port, setPort] = useState(String(settings.port));
  const [portTouched, setPortTouched] = useState(settings.host !== '');
  const [advancedOpen, setAdvancedOpen] = useState(settings.security === 'local_bridge');
  const [fromAddress, setFromAddress] = useState(settings.from_address);
  const [username, setUsername] = useState(settings.username);
  const [passwordMode, setPasswordMode] = useState<PasswordMode>('keep');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  const locked = (key: string) => Boolean(settings.managed_fields?.includes(key));
  const editable = ['host', 'port', 'security', 'from_address', 'username', 'password'].some((key) => !locked(key));
  const hostPresent = host.trim() !== '';

  function selectSecurity(next: SMTPSecurity) {
    setSecurity(next);
    if (!portTouched && !locked('port')) setPort(defaultPortFor(next));
    action.clearError();
    clearSaved();
  }

  return (
    <>
      <section className="settings-group" aria-labelledby="smtp-title" data-testid="admin-smtp">
        <div className="admin-smtp-header">
          <h2 id="smtp-title">Email delivery</h2>
          <span className={settings.configured ? 'admin-smtp-badge admin-smtp-badge--configured' : 'admin-smtp-badge'}>
            {settings.configured ? 'Configured' : 'Not configured'}
          </span>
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
            clearSaved();
            setTestResult(null);
            testAction.clearError();

            const patch: Patch = {};
            const nextHost = value(form, 'smtp_host').trim();
            if (!locked('host') && form.has('smtp_host') && nextHost !== settings.host) {
              patch.host = nextHost;
            }
            const nextPortRaw = value(form, 'smtp_port').trim();
            const nextPort = Number.parseInt(nextPortRaw, 10);
            if (!locked('port') && form.has('smtp_port') && Number.isInteger(nextPort) && nextPort !== settings.port) {
              patch.port = nextPort;
            }
            if (!locked('security') && security !== settings.security) {
              patch.security = security;
            }
            const nextFrom = value(form, 'smtp_from').trim();
            if (!locked('from_address') && form.has('smtp_from') && nextFrom !== settings.from_address) {
              patch.from_address = nextFrom;
            }
            const nextUser = value(form, 'smtp_username').trim();
            if (!locked('username') && form.has('smtp_username') && nextUser !== settings.username) {
              patch.username = nextUser;
            }
            if (!locked('password')) {
              if (passwordMode === 'replace') {
                patch.password = value(form, 'smtp_password');
              } else if (passwordMode === 'clear') {
                patch.password = '';
              }
            }
            if (!Object.keys(patch).length) return;
            void action.run(() => stepUp(async () => {
              await save(patch);
              setPasswordMode('keep');
              setPasswordVisible(false);
            }));
          })}
        >
          <div className="admin-smtp-host-port">
            <Field
              label="SMTP host"
              name="smtp_host"
              value={host}
              disabled={locked('host') || action.pending}
              onChange={(event) => {
                setHost(event.currentTarget.value);
                action.clearError();
                clearSaved();
              }}
              maxLength={253}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              hint={locked('host') ? lockText : 'Hostname or IP address of your outbound relay. Leave blank to disable.'}
            />
            <Field
              label="Port"
              name="smtp_port"
              type="number"
              min={1}
              max={65535}
              required={!locked('port')}
              value={port}
              disabled={locked('port') || action.pending}
              hint={locked('port') ? lockText : undefined}
              onChange={(event) => {
                setPort(event.currentTarget.value);
                setPortTouched(true);
                action.clearError();
                clearSaved();
              }}
            />
          </div>

          <fieldset className="admin-smtp-fieldset" disabled={locked('security') || action.pending}>
            <legend>Connection security</legend>
            {locked('security') && <small className="config-lock">{lockText}</small>}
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
            <details
              className="admin-smtp-advanced"
              data-testid="admin-smtp-advanced"
              open={advancedOpen}
              onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
            >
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
            disabled={locked('from_address') || action.pending}
            onChange={(event) => {
              setFromAddress(event.currentTarget.value);
              action.clearError();
              clearSaved();
            }}
            required={hostPresent && !locked('from_address')}
            maxLength={254}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            hint={locked('from_address') ? lockText : 'Address shown in the From header on notices sent by Outpost.'}
          />

          <Field
            label="Username (optional)"
            name="smtp_username"
            value={username}
            disabled={locked('username') || action.pending}
            onChange={(event) => {
              setUsername(event.currentTarget.value);
              action.clearError();
              clearSaved();
            }}
            maxLength={320}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            hint={locked('username') ? lockText : 'Leave blank for a local relay that accepts mail without a login.'}
          />

          <SelectField
            label="Password"
            name="smtp_password_mode"
            value={passwordMode}
            disabled={locked('password') || action.pending}
            hint={locked('password')
              ? lockText
              : (settings.password_set
                ? 'A password is stored encrypted under the Instance key and never shown again.'
                : 'No password is configured. Stored encrypted under the Instance key when set.')}
            onChange={(event) => {
              setPasswordMode(event.currentTarget.value as PasswordMode);
              action.clearError();
              clearSaved();
            }}
          >
            <option value="keep">{settings.password_set ? 'Keep current password' : 'No password'}</option>
            <option value="replace">{settings.password_set ? 'Set a new password' : 'Set a password'}</option>
            {settings.password_set && <option value="clear">Clear password</option>}
          </SelectField>

          {!locked('password') && passwordMode === 'replace' && (
            <div className="password-field">
              <Field
                label="New SMTP password"
                name="smtp_password"
                type={passwordVisible ? 'text' : 'password'}
                required
                disabled={action.pending}
                autoComplete="new-password"
              />
              <button
                type="button"
                className="text-button"
                aria-pressed={passwordVisible}
                disabled={action.pending}
                onClick={() => setPasswordVisible((visible) => !visible)}
              >
                {passwordVisible ? 'Hide password' : 'Show password'}
              </button>
            </div>
          )}

          <p className="muted">Changing SMTP settings requires verifying your identity.</p>

          {editable && <SubmitButton pending={action.pending}>Save SMTP settings</SubmitButton>}
          <ActionError error={action.error} />
          <p role="status" className={saved ? 'muted' : 'sr-only'}>
            {saved ? 'SMTP settings saved.' : ''}
          </p>
        </form>
      </section>

      <section className="settings-group" aria-labelledby="smtp-test-title" data-testid="admin-smtp-test">
        <h2 id="smtp-test-title">Test delivery</h2>
        <p>
          Send a test email to your signed-in Admin address (<strong>{adminEmail}</strong>) using the saved settings and
          inspect the mail server&apos;s response.
        </p>
        {!settings.configured && (
          <p className="muted">Save an SMTP host and From address before sending a test email.</p>
        )}
        <div className="account-actions">
          <button
            type="button"
            className="secondary-button admin-smtp-test-action"
            disabled={!settings.configured || testAction.pending}
            onClick={() => {
              setTestResult(null);
              void testAction.run(async () => {
                const res = requireData(await apiClient.POST('/api/v1/admin/settings/smtp/test'));
                setTestResult(res);
              });
            }}
          >
            <Send size={14} aria-hidden="true" /> {testAction.pending ? 'Sending…' : 'Send test email'}
          </button>
        </div>
        <ActionError error={testAction.error} />
        {testResult && (
          <div
            role={testResult.ok ? 'status' : 'alert'}
            className={testResult.ok ? 'admin-smtp-test-result' : 'inline-error admin-smtp-test-error'}
          >
            {testResult.ok && <CheckCircle2 size={16} aria-hidden="true" />}
            <div className="admin-smtp-test-copy">
              <p>
                {testResult.ok
                  ? `Test email accepted for ${testResult.recipient}.`
                  : (testResult.error || `Test email failed for ${testResult.recipient}.`)}
              </p>
              {testResult.server_response && <code>{testResult.server_response}</code>}
            </div>
          </div>
        )}
      </section>
    </>
  );
}
