/*
 * Email delivery: an explanation and Set up when it is off, one dialog that
 * saves and sends a test email, and a status card when it is on.
 */
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Mail, Send } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { ActionError, Field, SecretField, useAction } from '../account/controls';
import { useStepUp } from '../account/step-up';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Dialog } from '../components/ui/dialog';
import { showToast } from '../components/ui/toast';
import { StatusCard } from './status-card';
import './smtp.css';

type Settings = components['schemas']['SMTPSettingsView'];
type Patch = components['schemas']['SMTPSettingsPatch'];
type TestResult = components['schemas']['SMTPTestEmailResult'];
type Security = Settings['security'];

const endpoint = '/api/v1/admin/settings/smtp' as const;
const lockText = 'Managed by config';
const text = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'none',
  spellCheck: false,
} as const;

const securityText: Record<Security, string> = {
  tls: 'TLS',
  starttls: 'STARTTLS',
  local_bridge: 'Local relay, no encryption',
};

function defaultPortFor(mode: Security) {
  if (mode === 'tls') return '465';
  if (mode === 'starttls') return '587';
  return '25';
}

async function sendTest() {
  return requireData(await apiClient.POST('/api/v1/admin/settings/smtp/test'));
}

export function AdminSMTP({ userID, adminEmail }: { userID: string; adminEmail: string }) {
  const queryKey = ['admin', 'smtp', userID];
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const { data: settings } = useSuspenseQuery({
    queryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET(endpoint, { signal })),
  });
  const [editing, setEditing] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const [result, setResult] = useState<TestResult>();
  const test = useAction();
  const locked = (key: string) => Boolean(settings.managed_fields?.includes(key));
  const editable = ['host', 'port', 'security', 'from_address', 'username', 'password'].some(
    (key) => !locked(key),
  );

  const save = (patch: Patch) =>
    stepUp(async () => {
      const updated = requireData(await apiClient.PATCH(endpoint, { body: patch }));
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, updated);
    });

  return (
    <section className="admin-setup" aria-labelledby="smtp-title" data-testid="admin-smtp">
      <h2 id="smtp-title">Email delivery</h2>
      {!settings.configured ? (
        <div className="admin-setup-intro" data-testid="admin-smtp-off">
          <Mail size={22} aria-hidden="true" />
          <div>
            <p>
              Outpost can send invites, password resets, 2FA resets, storage warnings, and test
              messages through a mail server you choose. Until then nothing is sent, and invite and
              reset links stay links you copy.
            </p>
            {editable ? (
              <button type="button" className="primary-button" onClick={() => setEditing(true)}>
                Set up
              </button>
            ) : (
              <p className="muted">{lockText}</p>
            )}
          </div>
        </div>
      ) : (
        <StatusCard
          testID="admin-smtp-status"
          title="Sending email"
          tone="ok"
          lines={[
            `From ${settings.from_address}`,
            `Through ${settings.host}:${settings.port} · ${securityText[settings.security]}`,
            settings.username ? `Signs in as ${settings.username}` : 'No sign-in',
          ]}
          managed={!editable}
          actions={
            <>
              {editable && (
                <button type="button" className="secondary-button" onClick={() => setEditing(true)}>
                  Edit
                </button>
              )}
              <button
                type="button"
                className="secondary-button admin-smtp-test-action"
                disabled={test.pending}
                onClick={() => {
                  setResult(undefined);
                  void test.run(async () => setResult(await sendTest()));
                }}
              >
                <Send size={14} aria-hidden="true" /> {test.pending ? 'Sending…' : 'Send test'}
              </button>
              {editable && !locked('host') && (
                <button
                  type="button"
                  className="admin-quiet-button"
                  onClick={() => setTurningOff(true)}
                >
                  Turn off
                </button>
              )}
            </>
          }
        >
          <p className="muted">
            Test emails go to you at <strong>{adminEmail}</strong>.
          </p>
          <ActionError error={test.error} />
          {result && <TestReply result={result} />}
        </StatusCard>
      )}

      {editing && (
        <SMTPDialog
          settings={settings}
          adminEmail={adminEmail}
          locked={locked}
          save={save}
          close={() => setEditing(false)}
        />
      )}
      {turningOff && (
        <ConfirmDialog
          title="Turn off email delivery?"
          confirmLabel="Turn off"
          destructive
          message={
            <p>
              Outpost stops sending invites, password resets, 2FA resets, storage warnings, and test
              messages. Invite and reset links stay links you copy. The From address, sign-in and
              password are kept, so you can turn it back on.
            </p>
          }
          onConfirm={async () => {
            await save({ host: '' });
            setResult(undefined);
            showToast({ message: 'Email delivery turned off' });
          }}
          close={() => setTurningOff(false)}
        />
      )}
    </section>
  );
}

function TestReply({ result }: { result: TestResult }) {
  return (
    <div
      role={result.ok ? 'status' : 'alert'}
      data-testid="smtp-test-reply"
      className={result.ok ? 'admin-smtp-test-result' : 'inline-error admin-smtp-test-error'}
    >
      {result.ok && <CheckCircle2 size={16} aria-hidden="true" />}
      <div className="admin-smtp-test-copy">
        <p>
          {result.ok
            ? `Test email accepted for ${result.recipient}.`
            : result.error || `Test email failed for ${result.recipient}.`}
        </p>
        {result.server_response && (
          <>
            <span className="muted">The mail server replied:</span>
            <code>{result.server_response}</code>
          </>
        )}
      </div>
    </div>
  );
}

const dialogSteps = ['server', 'sender'] as const;
type DialogStep = (typeof dialogSteps)[number];
const dialogStepTitles: Record<DialogStep, string> = {
  server: 'Mail server',
  sender: 'Sender & test',
};

/**
 * Setup in two steps: the mail server (and its sign-in, only when it needs
 * one), then the sender and a test email that saves first. Both steps stay in
 * the form, one hidden, so going Back keeps what was typed.
 */
function SMTPDialog({
  settings,
  adminEmail,
  locked,
  save,
  close,
}: {
  settings: Settings;
  adminEmail: string;
  locked: (key: string) => boolean;
  save: (patch: Patch) => Promise<unknown>;
  close: () => void;
}) {
  const action = useAction();
  const [step, setStep] = useState<DialogStep>('server');
  const [security, setSecurity] = useState<Security>(settings.security);
  const [port, setPort] = useState(
    settings.host ? String(settings.port) : defaultPortFor(settings.security),
  );
  const [portTouched, setPortTouched] = useState(settings.host !== '');
  const [signIn, setSignIn] = useState(Boolean(settings.username || settings.password_set));
  const [changePassword, setChangePassword] = useState(!settings.password_set);
  const [result, setResult] = useState<TestResult>();
  const serverStep = useRef<HTMLDivElement>(null);
  const index = dialogSteps.indexOf(step);
  const signInLocked = locked('username') && locked('password');
  const signInID = useId();

  function selectSecurity(next: Security) {
    setSecurity(next);
    if (!portTouched && !locked('port')) setPort(defaultPortFor(next));
  }

  function build(form: FormData): Patch {
    const patch: Patch = {};
    const field = (name: string) => String(form.get(name) ?? '').trim();
    if (!locked('host') && field('smtp_host') !== settings.host) patch.host = field('smtp_host');
    const nextPort = Number.parseInt(port, 10);
    if (
      !locked('port') &&
      Number.isInteger(nextPort) &&
      (nextPort !== settings.port || !settings.host)
    )
      patch.port = nextPort;
    if (!locked('security') && security !== settings.security) patch.security = security;
    if (!locked('from_address') && field('smtp_from') !== settings.from_address)
      patch.from_address = field('smtp_from');
    if (!signIn) {
      // No sign-in: clear what was saved, so the server is reached without one.
      if (!locked('username') && settings.username) patch.username = '';
      if (!locked('password') && settings.password_set) patch.password = '';
      return patch;
    }
    if (
      !locked('username') &&
      form.has('smtp_username') &&
      field('smtp_username') !== settings.username
    )
      patch.username = field('smtp_username');
    if (!locked('password') && changePassword) {
      const password = String(form.get('smtp_password') ?? '');
      if (password || settings.password_set) patch.password = password;
    }
    return patch;
  }

  function next() {
    const invalid = [
      ...(serverStep.current?.querySelectorAll<HTMLInputElement>('input') ?? []),
    ].find((input) => !input.checkValidity());
    if (invalid) {
      invalid.reportValidity();
      return;
    }
    action.clearError();
    setStep('sender');
  }

  return (
    <Dialog
      variant="account"
      title={settings.configured ? 'Email delivery' : 'Set up email delivery'}
      testID="smtp-dialog"
      close={close}
    >
      <form
        className="account-form admin-setting-form"
        noValidate={step === 'server'}
        onSubmit={(event) => {
          event.preventDefault();
          if (step === 'server') return next();
          const patch = build(new FormData(event.currentTarget));
          setResult(undefined);
          void action.run(async () => {
            if (Object.keys(patch).length) await save(patch);
            const reply = await sendTest();
            setResult(reply);
            if (reply.ok) showToast({ message: 'Email delivery saved' });
          });
        }}
      >
        <p className="admin-steps" aria-live="polite">
          Step {index + 1} of {dialogSteps.length}: {dialogStepTitles[step]}
        </p>
        <div
          className="admin-step-body"
          ref={serverStep}
          hidden={step !== 'server'}
          data-testid="smtp-server-step"
        >
          <div className="admin-smtp-host-port">
            <Field
              label="Mail server"
              name="smtp_host"
              defaultValue={settings.host}
              required={!locked('host')}
              disabled={locked('host')}
              maxLength={253}
              {...text}
              hint={locked('host') ? lockText : 'Such as smtp.example.com'}
            />
            <Field
              label="Port"
              name="smtp_port"
              type="number"
              min={1}
              max={65535}
              required={!locked('port')}
              value={port}
              disabled={locked('port')}
              hint={locked('port') ? lockText : undefined}
              onChange={(event) => {
                setPort(event.currentTarget.value);
                setPortTouched(true);
              }}
            />
          </div>
          <fieldset className="admin-smtp-fieldset" disabled={locked('security')}>
            <legend>Encryption</legend>
            {locked('security') && <small className="config-lock">{lockText}</small>}
            <label className="check-field">
              <input
                type="radio"
                name="smtp_security"
                value="tls"
                checked={security === 'tls'}
                onChange={() => selectSecurity('tls')}
              />
              <span>TLS, usually port 465</span>
            </label>
            <label className="check-field">
              <input
                type="radio"
                name="smtp_security"
                value="starttls"
                checked={security === 'starttls'}
                onChange={() => selectSecurity('starttls')}
              />
              <span>STARTTLS, usually port 587</span>
            </label>
          </fieldset>
          <div className="admin-smtp-signin">
            <label className="admin-smtp-signin-switch">
              <span>
                <span className="admin-smtp-signin-label" id={signInID + '-label'}>
                  Needs sign-in
                </span>
                <small className="muted" id={signInID + '-hint'}>
                  {signInLocked ? lockText : 'Most mail services ask for a username and password.'}
                </small>
              </span>
              <span className="admin-switch">
                <input
                  type="checkbox"
                  role="switch"
                  aria-checked={signIn}
                  checked={signIn}
                  disabled={signInLocked}
                  aria-labelledby={signInID + '-label'}
                  aria-describedby={signInID + '-hint'}
                  onChange={(event) => setSignIn(event.currentTarget.checked)}
                />
              </span>
            </label>
            {signIn && (
              <div className="admin-smtp-login">
                <Field
                  label="Username"
                  name="smtp_username"
                  defaultValue={settings.username}
                  disabled={locked('username')}
                  maxLength={320}
                  {...text}
                  hint={locked('username') ? lockText : undefined}
                />
                {locked('password') ? (
                  <p>
                    <strong>Password</strong> · {lockText}
                  </p>
                ) : settings.password_set && !changePassword ? (
                  <div className="admin-secret-row">
                    <span>
                      <strong>Password</strong> · Set
                    </span>
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => setChangePassword(true)}
                    >
                      Change
                    </button>
                  </div>
                ) : (
                  <SecretField
                    label={settings.password_set ? 'New password' : 'Password'}
                    name="smtp_password"
                    autoComplete="new-password"
                    hint={
                      settings.password_set
                        ? 'Leave blank to remove the saved password.'
                        : undefined
                    }
                  />
                )}
              </div>
            )}
          </div>
          <details
            className="admin-setting-details"
            data-testid="admin-smtp-advanced"
            open={security === 'local_bridge' || undefined}
          >
            <summary>Advanced</summary>
            <label className="check-field">
              <input
                type="radio"
                name="smtp_security"
                value="local_bridge"
                checked={security === 'local_bridge'}
                disabled={locked('security')}
                onChange={() => selectSecurity('local_bridge')}
              />
              <span>Local relay (plain connection, loopback only)</span>
            </label>
            <div className="admin-smtp-warning" role="note">
              <AlertTriangle size={16} aria-hidden="true" />
              <p>
                Sends mail without encryption to a relay on this machine only (
                <code>127.0.0.1</code>, <code>::1</code> or <code>localhost</code>). Any other
                address is refused.
              </p>
            </div>
          </details>
        </div>
        <div className="admin-step-body" hidden={step !== 'sender'} data-testid="smtp-sender-step">
          <Field
            label="Send from"
            name="smtp_from"
            type="email"
            defaultValue={settings.from_address}
            required={!locked('from_address')}
            disabled={locked('from_address')}
            maxLength={254}
            {...text}
            hint={locked('from_address') ? lockText : 'The address emails from Outpost come from.'}
          />
          <p className="muted">
            Saving sends a test email to you at <strong>{adminEmail}</strong>. You may be asked for
            your password first.
          </p>
          {result && <TestReply result={result} />}
          {result && !result.ok && (
            <p className="muted">
              The settings were saved. Change them and try again, or close this.
            </p>
          )}
        </div>
        <ActionError error={action.error} />
        <div className="admin-setting-form-actions admin-dialog-footer" data-step={step}>
          {result?.ok ? (
            <button type="button" className="primary-button" onClick={close}>
              Done
            </button>
          ) : (
            <>
              <button
                type="button"
                className="secondary-button admin-dialog-cancel"
                onClick={close}
              >
                Cancel
              </button>
              {step === 'sender' && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    action.clearError();
                    setStep('server');
                  }}
                >
                  Back
                </button>
              )}
              <button type="submit" className="primary-button" disabled={action.pending}>
                {step === 'server'
                  ? 'Next'
                  : action.pending
                    ? 'Sending…'
                    : 'Save and send test email'}
              </button>
            </>
          )}
        </div>
      </form>
    </Dialog>
  );
}
