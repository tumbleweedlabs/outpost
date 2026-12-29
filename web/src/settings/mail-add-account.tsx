import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Info,
  Loader2,
  Search,
  ShieldAlert,
  SlidersHorizontal,
} from 'lucide-react';
import { type ChangeEvent, type RefObject, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ActionError, Field, SecretField, useAction, value } from '../account/controls';
import { apiClient } from '../api/client';
import { newIdempotencyKey } from '../api/idempotency';
import { requireData } from '../api/result';
import { Sheet } from '../components/ui/sheet';
import { mailAccountsKey, mailAccountsPath } from '../mail/accounts-query';
import {
  type MailAccount,
  type ProviderID,
  type ProviderPreset,
  type SecurityMode,
  accountColorPresets,
  defaultIMAPPort,
  defaultProviderPresets,
  defaultSMTPPort,
  mailAccountsTestPath,
  plural,
  providerSummary,
  swatchStyle,
} from './mail';
import {
  MailSignInMethod,
  isOAuthProvider,
  oauthCompany,
  startMailOAuth,
  useMailOAuthApplications,
} from './mail-oauth';
import type { components } from '../api/schema';

type MailServerDiscovery = components['schemas']['MailServerDiscovery'];

const mailDiscoverPath = '/api/v1/mail/accounts/discover' as const;

/** Address domains that belong to a preset, so "Other provider" can hand over to it. */
const domainPresets: Record<string, ProviderID> = {
  'gmail.com': 'gmail',
  'googlemail.com': 'gmail',
  'outlook.com': 'microsoft365',
  'hotmail.com': 'microsoft365',
  'live.com': 'microsoft365',
  'msn.com': 'microsoft365',
  'fastmail.com': 'fastmail',
  'fastmail.fm': 'fastmail',
  'icloud.com': 'icloud',
  'me.com': 'icloud',
  'mac.com': 'icloud',
};

function emailDomain(email: string): string | undefined {
  const match = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/.exec(email.trim());
  return match?.[1]?.toLowerCase().replace(/\.$/, '');
}

/** What the server lookup for "Other provider" has found so far. */
type Lookup =
  | { state: 'idle' }
  | { state: 'looking'; domain: string; email: string }
  | { state: 'found'; domain: string; email: string; result: MailServerDiscovery }
  | { state: 'none'; domain: string; email: string }
  | { state: 'failed'; domain: string; email: string };

/** Whether a host this server sits under belongs to the address's own domain. */
function inDomain(host: string, domain: string) {
  return host === domain || host.endsWith('.' + domain);
}

/** The presets the first step offers as tiles; the rest are behind "Other provider" and "Set up manually". */
const manualProviders: ProviderID[] = ['generic', 'pop3'];

/*
 * Add a Mail Account, as a two-step dialog: pick the provider, then sign in.
 * A provider preset fills in the servers, which stay folded under "Server
 * settings". "Other provider" looks the servers up from the email address and
 * opens them only when nothing is found; "Set up manually" shows them from the
 * start. Add tests the connection before it saves the account.
 */
export function AddMailAccountDialog({
  userID,
  presets,
  close,
  onCreated,
  finalFocus,
}: {
  userID: string;
  presets: ProviderPreset[];
  close: () => void;
  onCreated: (account: MailAccount) => void;
  finalFocus?: RefObject<HTMLElement | null>;
}) {
  const client = useQueryClient();
  const action = useAction();
  const retryKey = useRef<string | undefined>(undefined);
  const formID = useId();
  const firstField = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<'provider' | 'details'>('provider');
  const [manual, setManual] = useState(false);
  // "Other provider": look the servers up once the email address is entered.
  const [discover, setDiscover] = useState(false);
  const [lookup, setLookup] = useState<Lookup>({ state: 'idle' });
  const lookupSeq = useRef(0);
  const [imapUsername, setIMAPUsername] = useState('');
  const [smtpUsername, setSMTPUsername] = useState('');
  const [serversOpen, setServersOpen] = useState(false);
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
  const [testResult, setTestResult] = useState('');
  const [phase, setPhase] = useState<'testing' | 'adding' | null>(null);
  const [signInMethod, setSignInMethod] = useState<'oauth' | 'password'>('oauth');
  const oauthApps = useMailOAuthApplications(userID);
  const oauthApp = isOAuthProvider(provider)
    ? oauthApps.data?.find((app) => app.provider === provider)
    : undefined;
  // Gmail and Microsoft 365 sign in on the provider's page when an Admin set it up.
  const oauthMode = oauthApp !== undefined && signInMethod === 'oauth';

  const guideID = useId();
  const colorID = useId();
  const pinnedCertID = useId();
  const pinnedCertHintID = useId();
  const pinnedCertFileID = useId();

  const genericFallback = defaultProviderPresets.find((p) => p.id === 'generic')!;
  const selectedPreset =
    presets.find((p) => p.id === provider) ??
    presets.find((p) => p.id === 'generic') ??
    genericFallback;
  const incoming = selectedPreset.protocol === 'pop3' ? 'POP3' : 'IMAP';
  const tiles = presets.filter((preset) => !manualProviders.includes(preset.id));

  function resetFeedback() {
    retryKey.current = undefined;
    setTestResult('');
    action.clearError();
  }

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
    resetFeedback();
  }

  function choose(nextID: ProviderID, mode: 'preset' | 'discover' | 'manual') {
    // Render the next step now, so focus moves to its first field before the
    // dialog notices the button it was on is gone.
    // A lookup still running belongs to the choice before this one.
    lookupSeq.current++;
    flushSync(() => {
      selectProvider(nextID);
      setManual(mode !== 'preset');
      setDiscover(mode === 'discover');
      setLookup({ state: 'idle' });
      setIMAPUsername('');
      setSMTPUsername('');
      setServersOpen(mode === 'manual');
      setStep('details');
    });
    firstField.current?.focus();
  }

  /** Fills the server fields from a lookup, keeping the account's other settings. */
  function applyDiscovery(email: string, result: MailServerDiscovery) {
    const { incoming, outgoing } = result;
    if (incoming) {
      setProvider(incoming.protocol === 'pop3' ? 'pop3' : 'generic');
      setIMAPHost(incoming.host);
      setIMAPPort(String(incoming.port));
      setIMAPPortTouched(false);
      setIMAPSecurity(incoming.security);
      setIMAPUsername(
        incoming.username.toLowerCase() === email.trim().toLowerCase() ? '' : incoming.username,
      );
    }
    if (outgoing) {
      setSMTPHost(outgoing.host);
      setSMTPPort(String(outgoing.port));
      setSMTPPortTouched(false);
      setSMTPSecurity(outgoing.security);
      // Blank means "same as incoming", so only a different login is filled in.
      const incomingLogin = (incoming?.username ?? email).trim().toLowerCase();
      setSMTPUsername(
        outgoing.username.trim().toLowerCase() === incomingLogin ? '' : outgoing.username,
      );
    }
  }

  /** Clears the servers an earlier lookup filled in, unless the user has changed them since. */
  function clearDiscovery(previous: MailServerDiscovery) {
    if (previous.incoming && imapHost === previous.incoming.host) {
      setIMAPHost('');
      setIMAPUsername('');
    }
    if (previous.outgoing && smtpHost === previous.outgoing.host) {
      setSMTPHost('');
      setSMTPUsername('');
    }
  }

  /** Runs when the email address is entered under "Other provider". */
  function lookUpServers(email: string) {
    if (!discover) return;
    const domain = emailDomain(email);
    if (!domain) return;
    const trimmed = email.trim();
    if (lookup.state !== 'idle' && lookup.email === trimmed && lookup.state !== 'failed') return;
    // Servers found for another address must not be used with this one.
    let filled = { imap: imapHost.trim(), smtp: smtpHost.trim() };
    if (lookup.state === 'found') {
      clearDiscovery(lookup.result);
      filled = {
        imap: lookup.result.incoming && imapHost === lookup.result.incoming.host ? '' : filled.imap,
        smtp: lookup.result.outgoing && smtpHost === lookup.result.outgoing.host ? '' : filled.smtp,
      };
    }
    const seq = ++lookupSeq.current;
    const presetID = domainPresets[domain];
    if (presetID && presets.find((p) => p.id === presetID)?.enabled) {
      // A provider Outpost knows: use its preset and its sign-in advice.
      selectProvider(presetID);
      setManual(false);
      setDiscover(false);
      setLookup({ state: 'idle' });
      return;
    }
    // The user already typed servers in; don't overwrite them.
    if (filled.imap || filled.smtp) {
      setLookup({ state: 'idle' });
      return;
    }
    setLookup({ state: 'looking', domain, email: trimmed });
    void apiClient
      .POST(mailDiscoverPath, { body: { email: trimmed } })
      .then((response) => {
        if (seq !== lookupSeq.current) return;
        const result = requireData(response);
        if (!result.incoming && !result.outgoing) {
          setLookup({ state: 'none', domain, email: trimmed });
          setServersOpen(true);
          return;
        }
        applyDiscovery(email, result);
        setLookup({ state: 'found', domain, email: trimmed, result });
        if (!result.incoming) setServersOpen(true);
      })
      .catch(() => {
        if (seq !== lookupSeq.current) return;
        setLookup({ state: 'failed', domain, email: trimmed });
        setServersOpen(true);
      });
  }

  function selectIMAPSecurity(next: SecurityMode) {
    setIMAPSecurity(next);
    if (!imapPortTouched) setIMAPPort(defaultIMAPPort(next, selectedPreset.protocol));
    if (next === 'local_bridge') {
      setUsePinnedCert(false);
      setPinnedCertPEM('');
      setCertReadError('');
    }
    resetFeedback();
  }

  function selectSMTPSecurity(next: SecurityMode) {
    setSMTPSecurity(next);
    if (!smtpPortTouched) setSMTPPort(defaultSMTPPort(next));
    retryKey.current = undefined;
    action.clearError();
  }

  function handleCertFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    setCertReadError('');
    if (file.size > 16 * 1024) {
      setCertReadError(
        'Certificate file is larger than 16 KB. Choose a single PEM certificate file.',
      );
      return;
    }
    void file.text().then(
      (text) => {
        setPinnedCertPEM(text.trim());
        resetFeedback();
      },
      () => setCertReadError('Could not read the selected certificate file.'),
    );
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const testOnly = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test';
    const data = new FormData(event.currentTarget);
    setTestResult('');
    const email = value(data, 'email').trim();
    // Enter in the email field under "Other provider" looks the servers up
    // first; the user adds the account once they show.
    const staleLookup = lookup.state === 'found' && lookup.email !== email;
    if (
      discover &&
      (staleLookup || (!imapHost.trim() && lookup.state !== 'none' && lookup.state !== 'failed'))
    ) {
      lookUpServers(email);
      return;
    }
    const name = value(data, 'name').trim() || (manual ? email : selectedPreset.name);
    const trimmedIMAPHost = imapHost.trim();
    const parsedIMAPPort = Number(imapPort);
    const trimmedSMTPHost = smtpHost.trim();
    const smtpPortNumber = Number(smtpPort) || Number(defaultSMTPPort(smtpSecurity));
    const pinned = usePinnedCert && imapSecurity !== 'local_bridge' ? pinnedCertPEM.trim() : '';
    const smtp = trimmedSMTPHost
      ? { smtp_host: trimmedSMTPHost, smtp_port: smtpPortNumber, smtp_security: smtpSecurity }
      : {};

    if (oauthMode && isOAuthProvider(provider)) {
      void action.run(() =>
        startMailOAuth(
          { provider, application_id: oauthApp.id, login_hint: email },
          {
            name,
            email,
            color,
            provider,
            imap_host: trimmedIMAPHost,
            imap_port: parsedIMAPPort,
            imap_security: imapSecurity,
            imap_username: email,
            saves_sent_mail: savesSentMail,
            ...(pinned ? { tls_pinned_cert_pem: pinned } : {}),
            ...smtp,
          },
        ),
      );
      return;
    }

    const imapLogin = value(data, 'imap_username').trim() || email;
    const imapPassword = value(data, 'imap_password');
    const smtpLogin = smtpUsername.trim();
    const smtpPassword = value(data, 'smtp_password');
    const invalid = (message: string) => {
      setServersOpen(true);
      void action.run(async () => {
        throw new Error(message);
      });
    };
    if (
      !trimmedIMAPHost ||
      !Number.isInteger(parsedIMAPPort) ||
      parsedIMAPPort < 1 ||
      parsedIMAPPort > 65535
    ) {
      invalid(`Enter the ${incoming} server and port under Server settings.`);
      return;
    }
    if (!imapLogin || !imapPassword) {
      invalid('Enter your email address and password.');
      return;
    }
    if (usePinnedCert && imapSecurity !== 'local_bridge' && !pinned) {
      invalid('Paste a PEM certificate or uncheck the pinned custom certificate option.');
      return;
    }

    void action.run(async () => {
      setPhase('testing');
      try {
        let result;
        try {
          result = requireData(
            await apiClient.POST(mailAccountsTestPath, {
              body: {
                provider,
                imap_host: trimmedIMAPHost,
                imap_port: parsedIMAPPort,
                imap_security: imapSecurity,
                imap_username: imapLogin,
                imap_password: imapPassword,
                ...(pinned ? { tls_pinned_cert_pem: pinned } : {}),
                ...(trimmedSMTPHost
                  ? {
                      ...smtp,
                      smtp_username: smtpLogin || undefined,
                      smtp_password: smtpPassword || undefined,
                    }
                  : {}),
              },
            }),
          );
        } catch (error) {
          // A failed test usually means a server setting is wrong.
          setServersOpen(true);
          throw error;
        }
        setTestResult(
          `Connected to ${trimmedIMAPHost}:${parsedIMAPPort}.` +
            (incoming === 'IMAP'
              ? ` Found ${plural(result.mailboxes, 'mailbox', 'mailboxes')}.`
              : '') +
            (result.smtp?.ok ? ` Signed in to ${trimmedSMTPHost} for sending.` : ''),
        );
        if (testOnly) return;

        setPhase('adding');
        const created = requireData(
          await apiClient.POST(mailAccountsPath, {
            params: { header: { 'Idempotency-Key': (retryKey.current ??= newIdempotencyKey()) } },
            body: {
              name,
              email,
              color,
              provider,
              imap_host: trimmedIMAPHost,
              imap_port: parsedIMAPPort,
              imap_security: imapSecurity,
              imap_username: imapLogin,
              imap_password: imapPassword,
              saves_sent_mail: savesSentMail,
              ...(pinned ? { tls_pinned_cert_pem: pinned } : {}),
              ...(trimmedSMTPHost
                ? {
                    ...smtp,
                    ...(smtpLogin ? { smtp_username: smtpLogin } : {}),
                    ...(smtpPassword ? { smtp_password: smtpPassword } : {}),
                  }
                : {}),
            },
          }),
        );
        retryKey.current = undefined;
        await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
        onCreated(created);
      } finally {
        setPhase(null);
      }
    });
  }

  const pending = action.pending;
  const looking = lookup.state === 'looking';
  const footer =
    step === 'details' ? (
      <>
        <button
          type="button"
          className="secondary-button mail-add-back"
          disabled={pending}
          onClick={() => {
            resetFeedback();
            setStep('provider');
          }}
        >
          <ChevronLeft size={15} aria-hidden="true" />
          Back
        </button>
        {!oauthMode && (
          <button
            type="submit"
            form={formID}
            className="secondary-button"
            value="test"
            disabled={pending || looking}
          >
            Test connection
          </button>
        )}
        <button
          type="submit"
          form={formID}
          className="primary-button"
          disabled={pending || looking}
        >
          {oauthMode ? `Continue to ${oauthCompany(provider)} sign-in` : 'Add account'}
        </button>
      </>
    ) : undefined;

  // Under "Other provider" the lookup picks IMAP or POP3, so the choice sits
  // with the server fields; manual setup asks for it first.
  const protocolChoice = (
    <fieldset className="mail-security-group" disabled={pending}>
      <legend>Incoming server type</legend>
      <label className="check-field">
        <input
          type="radio"
          name="manual_protocol"
          checked={provider === 'generic'}
          onChange={() => selectProvider('generic')}
        />
        <span>IMAP (recommended: mail stays in sync with the server)</span>
      </label>
      <label className="check-field">
        <input
          type="radio"
          name="manual_protocol"
          checked={provider === 'pop3'}
          onChange={() => selectProvider('pop3')}
        />
        <span>POP3 (Outpost downloads your mail)</span>
      </label>
    </fieldset>
  );

  const serverFields = (
    <>
      {discover && protocolChoice}
      <fieldset className="mail-fieldset" disabled={pending}>
        <legend>Incoming mail ({incoming})</legend>
        <div className="mail-host-port">
          <Field
            label={`${incoming} server`}
            name="imap_host"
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
                    <strong>Warning:</strong> Pinning a custom certificate bypasses standard
                    certificate authority verification for this account only. Only trust a
                    certificate you obtained directly from your mail server. Outpost refuses any
                    certificate that does not match this pin (or, if you pin a custom CA
                    certificate, is not signed by it for your mail server&apos;s host) until you
                    update the pin.
                  </p>
                </div>
                {usePinnedCert && imapSecurity !== 'local_bridge' && (
                  <div className="mail-cert-field">
                    <label htmlFor={pinnedCertID}>Custom TLS certificate (PEM)</label>
                    <small id={pinnedCertHintID}>
                      Paste the server&apos;s PEM certificate (starting with{' '}
                      <code>-----BEGIN CERTIFICATE-----</code>) or choose a <code>.pem</code> or{' '}
                      <code>.crt</code> file.
                    </small>
                    <textarea
                      id={pinnedCertID}
                      name="tls_pinned_cert_pem"
                      className="mail-cert-textarea"
                      rows={5}
                      maxLength={16384}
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
                        className="mail-cert-file-input"
                        onChange={handleCertFileChange}
                        accept=".pem,.crt,.cer,application/x-pem-file,application/pkix-cert"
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
                    <strong>Warning:</strong> Local bridge connects without TLS encryption. Use it
                    only for a local mail bridge running on this same machine (such as Proton Mail
                    Bridge on <code>127.0.0.1</code> or <code>localhost</code>). Outpost refuses any
                    non-loopback address in this mode.
                  </p>
                </div>
              </div>
            </div>
          </details>
        </fieldset>
        {!oauthMode && (
          <Field
            label={`${incoming} username`}
            name="imap_username"
            maxLength={320}
            placeholder="Same as email address"
            value={imapUsername}
            onChange={(e) => setIMAPUsername(e.currentTarget.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        )}
      </fieldset>

      <fieldset className="mail-fieldset" disabled={pending}>
        <legend>Outgoing mail (SMTP)</legend>
        <p className="muted">Leave the server blank to receive mail only.</p>
        <div className="mail-host-port">
          <Field
            label="SMTP server"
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
                  <strong>Warning:</strong> Sends outgoing mail without TLS to a bridge on this
                  machine only (<code>127.0.0.1</code>, <code>::1</code>, or <code>localhost</code>
                  ). Any remote address is refused.
                </p>
              </div>
            </div>
          </details>
        </fieldset>
        {!oauthMode && (
          <>
            <Field
              label="SMTP username (optional)"
              name="smtp_username"
              hint={`Uses your ${incoming} username if left blank.`}
              value={smtpUsername}
              onChange={(e) => setSMTPUsername(e.currentTarget.value)}
              maxLength={320}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
            <SecretField
              label="SMTP password (optional)"
              name="smtp_password"
              hint="Uses your password if left blank."
              maxLength={1024}
              autoComplete="off"
            />
          </>
        )}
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
    </>
  );

  // When the servers have to be typed in, they come before the optional name and color.
  const serversFirst =
    manual ||
    lookup.state === 'none' ||
    lookup.state === 'failed' ||
    (lookup.state === 'found' && !lookup.result.incoming);
  const nameAndColor = (
    <fieldset key="name" className="mail-fieldset" disabled={pending}>
      <legend className="sr-only">Name and color</legend>
      <Field
        label="Account name"
        name="name"
        maxLength={128}
        placeholder={manual ? 'Personal' : selectedPreset.name}
        hint="How this account is labelled in Mail."
        autoComplete="off"
      />
      <div className="account-field">
        <span id={colorID}>Account color</span>
        <div className="mail-color-presets" role="group" aria-labelledby={colorID}>
          {accountColorPresets.map((preset) => (
            <button
              key={preset.value}
              type="button"
              className="mail-color-preset"
              style={swatchStyle(preset.value)}
              aria-label={preset.label}
              aria-pressed={color.toLowerCase() === preset.value}
              onClick={() => {
                resetFeedback();
                setColor(preset.value);
              }}
            />
          ))}
          <input
            type="color"
            className="mail-color-input"
            aria-label="Custom color"
            value={color}
            onChange={(e) => setColor(e.currentTarget.value)}
          />
        </div>
      </div>
    </fieldset>
  );
  const servers = (
    <details
      key="servers"
      className="mail-advanced-disclosure mail-add-servers"
      open={serversOpen}
      data-testid="mail-add-servers"
      onToggle={(event) => setServersOpen(event.currentTarget.open)}
    >
      <summary>Server settings</summary>
      <div className="mail-advanced-body">{serverFields}</div>
    </details>
  );

  return (
    <Sheet
      title="Add a mail account"
      testID="mail-add-dialog"
      close={close}
      size="full"
      width="wide"
      finalFocus={finalFocus}
      footer={footer}
    >
      {step === 'provider' ? (
        <div className="mail-add-providers" data-testid="mail-provider-picker">
          <p className="muted">Choose where your mail lives.</p>
          <ul className="mail-provider-tiles" aria-label="Mail providers">
            {tiles.map((preset) => (
              <li key={preset.id}>
                <button
                  type="button"
                  className="mail-provider-tile"
                  disabled={!preset.enabled}
                  onClick={() => choose(preset.id, 'preset')}
                >
                  <span className="mail-provider-option-title">{preset.name}</span>
                  <span className="mail-provider-option-meta">{providerSummary(preset)}</span>
                  <ChevronRight size={16} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="mail-provider-tile mail-provider-manual"
            onClick={() => choose('generic', 'discover')}
          >
            <Search size={16} aria-hidden="true" />
            <span className="mail-provider-option-title">Other provider</span>
            <span className="mail-provider-option-meta">
              Enter your address and Outpost finds the servers
            </span>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="text-button mail-provider-setup-manually"
            onClick={() => choose('generic', 'manual')}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            Set up manually
          </button>
        </div>
      ) : (
        <form
          id={formID}
          className="account-form mail-add-form"
          aria-label="Add a mail account"
          noValidate
          onChange={resetFeedback}
          onSubmit={onSubmit}
        >
          {!manual && (
            <div
              id={guideID}
              className="mail-provider-guide"
              role="note"
              data-testid="mail-provider-guide"
            >
              <Info size={16} aria-hidden="true" />
              <div className="mail-provider-guide-body">
                <p>
                  <strong>{selectedPreset.name}.</strong> {selectedPreset.auth_guidance}
                </p>
              </div>
            </div>
          )}
          {manual && !discover && protocolChoice}

          {isOAuthProvider(provider) && oauthApps.isSuccess && (
            <MailSignInMethod
              provider={provider}
              available={oauthApp !== undefined}
              method={signInMethod}
              disabled={pending}
              onChange={(next) => {
                setSignInMethod(next);
                resetFeedback();
              }}
            />
          )}

          <fieldset className="mail-fieldset" disabled={pending}>
            <legend className="sr-only">Account</legend>
            <Field
              ref={firstField}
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
              aria-describedby={manual ? undefined : guideID}
              onBlur={(e) => lookUpServers(e.currentTarget.value)}
            />
            {discover && lookup.state !== 'idle' && (
              <MailLookupStatus lookup={lookup} onEdit={() => setServersOpen(true)} />
            )}
            {!oauthMode && (
              <SecretField
                label={selectedPreset.app_password_required ? 'App password' : 'Password'}
                name="imap_password"
                required
                maxLength={1024}
                autoComplete="off"
              />
            )}
          </fieldset>

          {/* Keyed, so React moves these instead of rebuilding them and nothing typed is lost. */}
          {serversFirst ? [servers, nameAndColor] : [nameAndColor, servers]}

          <ActionError error={action.error} />
          {pending && (
            <p role="status">
              {phase === 'testing'
                ? 'Testing the connection…'
                : phase === 'adding'
                  ? 'Adding the account…'
                  : `Opening ${oauthCompany(provider)} sign-in…`}
            </p>
          )}
          {testResult && (
            <p role="status" className="mail-test-success">
              <CheckCircle2 size={16} aria-hidden="true" />
              <span>{testResult}</span>
            </p>
          )}
        </form>
      )}
    </Sheet>
  );
}

function MailLookupStatus({
  lookup,
  onEdit,
}: {
  lookup: Exclude<Lookup, { state: 'idle' }>;
  onEdit: () => void;
}) {
  if (lookup.state === 'looking') {
    return (
      <p role="status" className="mail-lookup" data-testid="mail-lookup">
        <Loader2 size={16} aria-hidden="true" className="mail-lookup-spinner" />
        <span>Looking up the servers for {lookup.domain}…</span>
      </p>
    );
  }
  if (lookup.state === 'found') {
    const { incoming, outgoing } = lookup.result;
    const found = [incoming?.host, outgoing?.host].filter(
      (host, i, all): host is string => !!host && all.indexOf(host) === i,
    );
    // DNS records can point anywhere; a server outside the domain is named so the user can check it.
    const elsewhere = [incoming, outgoing]
      .filter((server) => server?.source === 'srv' && !inDomain(server.host, lookup.domain))
      .map((server) => server!.host)
      .filter((host, i, all) => all.indexOf(host) === i);
    return (
      <div
        role="status"
        className="mail-lookup"
        data-tone={incoming ? 'found' : undefined}
        data-testid="mail-lookup"
      >
        {incoming ? (
          <CheckCircle2 size={16} aria-hidden="true" />
        ) : (
          <Info size={16} aria-hidden="true" />
        )}
        <p>
          Found {found.join(' and ')}.
          {incoming &&
            !outgoing &&
            ' No outgoing server, so this account will only receive mail unless you add one.'}
          {!incoming && ` Enter the incoming server for ${lookup.domain} under Server settings.`}
          {elsewhere.length > 0 &&
            ` ${elsewhere.join(' and ')} ${elsewhere.length === 1 ? "isn't" : "aren't"} at ${lookup.domain}, so check this is your mail provider before you add the account.`}
        </p>
        <button type="button" className="text-button" onClick={onEdit}>
          Edit
        </button>
      </div>
    );
  }
  return (
    <p role="status" className="mail-lookup" data-testid="mail-lookup">
      <Info size={16} aria-hidden="true" />
      <span>
        {lookup.state === 'none'
          ? `Couldn't find the servers for ${lookup.domain}. Enter them under Server settings.`
          : "Couldn't look up the servers. Enter them under Server settings."}
      </span>
    </p>
  );
}
