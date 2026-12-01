import { CheckCircle2, CircleAlert, ExternalLink, Loader2, Maximize2, Minimize2, Minus, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { preferencesQuery } from '../../api/queries';
import { useMailAccounts } from '../../settings/mail';
import { useShellState } from '../../shell/state';
import { configuredShortcuts, type ShortcutActionId } from '../../shortcuts/registry';
import { useShortcuts } from '../../shortcuts/use-shortcuts';
import {
  deleteDraft, getOutboxEntry, isBlank, saveDraft, sendDraft, type ComposeFields, type DraftRef,
} from './drafts';
import { ComposeEditor } from './editor';
import { isValidRecipient, RecipientField } from './recipient-field';
import { announceSent, openCompose, useCompose, type ComposeSession } from './store';
import './compose.css';

export type { ComposeFields } from './drafts';

function initialFields(session: ComposeSession): ComposeFields {
  const { seed } = session;
  return {
    accountID: seed.accountID ?? '',
    to: seed.to ?? [],
    cc: seed.cc ?? [],
    bcc: seed.bcc ?? [],
    subject: seed.subject ?? '',
    bodyHTML: seed.bodyHTML ?? '',
  };
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

// useDraft keeps one stored draft in step with the sheet. Saves run one at a
// time, a save with nothing new is skipped, and an untouched new message is
// never stored. The draft is saved at set moments (closing, minimizing,
// popping out, opening another message, leaving the tab, sending); saving
// every few seconds as the user types comes with drafts sync (#320).
function useDraft(initial: DraftRef | undefined, initialFields: ComposeFields) {
  const ref = useRef<DraftRef | null>(initial ?? null);
  const [savedAtOpen] = useState(() => (initial ? JSON.stringify(initialFields) : ''));
  const savedFields = useRef(savedAtOpen);
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  const save = useCallback((fields: ComposeFields, force = false): Promise<DraftRef | null> => {
    const run = async () => {
      const snapshot = JSON.stringify(fields);
      if (ref.current && snapshot === savedFields.current) return ref.current;
      if (!fields.accountID || (!ref.current && !force && isBlank(fields))) return ref.current;
      const draft = await saveDraft(ref.current, fields);
      ref.current = { id: draft.id, etag: draft.etag };
      savedFields.current = snapshot;
      return ref.current;
    };
    const next = queue.current.then(run, run);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  const discard = useCallback(async () => {
    await queue.current;
    if (ref.current) await deleteDraft(ref.current);
    ref.current = null;
  }, []);

  return useMemo(() => ({ save, discard }), [save, discard]);
}

type Status = { text: string; error?: boolean } | null;

// The composer. Docked, it is a non-modal popover dialog in the bottom-right
// corner of the workspace shell, so the rest of the app stays usable beside
// it and it stays open when the user switches pillars. Popped out, the same
// form fills its own browser window.
export function ComposeSheet({
  userID, session, mode = 'docked', onDone,
}: {
  userID: string;
  session: ComposeSession;
  mode?: 'docked' | 'window';
  onDone?: () => void;
}) {
  const storedView = useCompose((s) => s.view);
  const setView = useCompose((s) => s.setView);
  const closeSession = useCompose((s) => s.close);
  const setFlush = useCompose((s) => s.setFlush);
  const setSending = useCompose((s) => s.setSending);
  const view = mode === 'window' ? 'window' : storedView;
  const done = useCallback(() => (onDone ? onDone() : closeSession(session.key)), [onDone, closeSession, session.key]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const bodyLabelID = useId();
  const accounts = useMailAccounts(userID).data;
  const sendable = (accounts ?? []).filter((account) => account.has_smtp);

  const [fields, setFields] = useState<ComposeFields>(() => initialFields(session));
  const [showCc, setShowCc] = useState(fields.cc.length > 0);
  const [showBcc, setShowBcc] = useState(fields.bcc.length > 0);
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState(false);
  const sendingNow = useRef(false);
  const closeFailed = useRef(false);
  const accountID = fields.accountID || sendable[0]?.id || '';
  const account = sendable.find(({ id }) => id === accountID);
  const current = useMemo(() => ({ ...fields, accountID }), [fields, accountID]);
  // Handlers read the latest fields through this ref, so a save started by a
  // shortcut or by another sheet opening never stores a stale copy.
  const latest = useRef(current);
  latest.current = current;
  const draft = useDraft(session.seed.draft, fields);
  // One key per version of the message: a retried send of the same text
  // reuses it, so the server returns the first Outbox entry instead of
  // sending again.
  const sendKey = useRef<{ key: string; snapshot: string } | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.matches(':popover-open')) dialog.showPopover();
  }, []);

  useEffect(() => {
    if (mode !== 'docked') return undefined;
    setFlush(async () => {
      try {
        await draft.save(latest.current);
        // Store anything typed while the first save was on its way.
        await draft.save(latest.current);
      } catch (error) {
        setStatus({ text: `${errorText(error)} This message was not saved, so it is still open.`, error: true });
        throw error;
      }
    });
    return () => setFlush(null);
  }, [draft, mode, setFlush]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') void draft.save(latest.current).catch(() => undefined);
    };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [draft]);

  const update = useCallback((patch: Partial<ComposeFields>) => {
    setFields((value) => ({ ...value, ...patch }));
    setStatus((value) => (value?.error ? null : value));
  }, []);

  const send = useCallback(async () => {
    if (sendingNow.current) return;
    const message = latest.current;
    const recipients = [...message.to, ...message.cc, ...message.bcc];
    const invalid = recipients.find((entry) => !isValidRecipient(entry));
    if (!message.accountID) return setStatus({ text: 'Add an account that can send mail in Settings → Mail.', error: true });
    if (recipients.length === 0) return setStatus({ text: 'Add at least one recipient.', error: true });
    if (invalid) return setStatus({ text: `${invalid} is not an email address.`, error: true });
    sendingNow.current = true;
    setBusy(true);
    setStatus({ text: 'Sending…' });
    try {
      const saved = await draft.save(message, true);
      if (!saved) throw new Error('This draft could not be saved.');
      const snapshot = JSON.stringify(message);
      if (sendKey.current?.snapshot !== snapshot) sendKey.current = { key: crypto.randomUUID(), snapshot };
      const entry = await sendDraft(saved, sendKey.current.key);
      if (mode === 'window') announceSent(entry.id);
      else setSending(entry.id);
      done();
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
    } finally {
      sendingNow.current = false;
      setBusy(false);
    }
  }, [done, draft, mode, setSending]);

  const close = useCallback(async () => {
    try {
      await draft.save(latest.current);
      done();
    } catch (error) {
      setStatus({ text: `${errorText(error)} Close again to leave without saving.`, error: true });
      closeFailed.current = true;
    }
  }, [done, draft]);

  const discard = useCallback(async () => {
    try {
      await draft.discard();
      done();
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
    }
  }, [done, draft]);

  const changeView = useCallback((next: 'docked' | 'minimized' | 'expanded') => {
    setView(next);
    if (next === 'minimized') void draft.save(latest.current).catch(() => undefined);
  }, [draft, setView]);

  const popOut = useCallback(async () => {
    // Open the window inside the click so the browser allows it, then point it
    // at the draft once that is stored.
    const popup = window.open('', `outpost-compose-${session.key}`, 'popup,width=760,height=720');
    try {
      const saved = await draft.save(latest.current, true);
      if (!saved) throw new Error('Choose an account that can send mail first.');
      if (!popup) throw new Error('Your browser blocked the new window. Allow pop-ups for Outpost and try again.');
      popup.location.href = `/compose/${saved.id}`;
      done();
    } catch (error) {
      popup?.close();
      setStatus({ text: errorText(error), error: true });
    }
  }, [done, draft, session.key]);

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void send();
    }
  }

  const title = fields.subject.trim() || 'New message';
  const minimized = view === 'minimized';

  const header = (
    <header className="compose-header">
      <h2 id={titleID} className="compose-title">
        {mode === 'window' ? <span className="compose-title-text">{title}</span> : (
          <button type="button" className="compose-title-button" aria-expanded={!minimized}
            onClick={() => changeView(minimized ? 'docked' : 'minimized')}>
            {title}
          </button>
        )}
      </h2>
      <div className="compose-header-actions">
        {mode === 'docked' && (
          <>
            <button type="button" className="icon-button" aria-label={minimized ? 'Restore' : 'Minimize'}
              title={minimized ? 'Restore' : 'Minimize'} onClick={() => changeView(minimized ? 'docked' : 'minimized')}>
              <Minus size={15} aria-hidden="true" />
            </button>
            <button type="button" className="icon-button" aria-label={view === 'expanded' ? 'Shrink' : 'Expand'}
              title={view === 'expanded' ? 'Shrink' : 'Expand'} onClick={() => changeView(view === 'expanded' ? 'docked' : 'expanded')}>
              {view === 'expanded' ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
            </button>
            <button type="button" className="icon-button" aria-label="Pop out" title="Pop out" onClick={() => void popOut()}>
              <ExternalLink size={14} aria-hidden="true" />
            </button>
          </>
        )}
        <button type="button" className="icon-button" aria-label="Close" title="Close"
          onClick={() => { if (closeFailed.current) done(); else void close(); }}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
    </header>
  );

  const form = (
    <div className="compose-form" hidden={minimized}>
      <div className="compose-field">
        <label className="compose-field-label" htmlFor={`${titleID}-from`}>From</label>
        {sendable.length > 1 ? (
          <select id={`${titleID}-from`} className="compose-from" value={accountID}
            onChange={(event) => update({ accountID: event.target.value })}>
            {sendable.map((option) => <option key={option.id} value={option.id}>{option.name} &lt;{option.email}&gt;</option>)}
          </select>
        ) : (
          <output id={`${titleID}-from`} className="compose-from">
            {account ? `${account.name} <${account.email}>` : 'No account can send mail yet'}
          </output>
        )}
      </div>
      <RecipientField
        userID={userID}
        label="To"
        values={fields.to}
        onChange={(to) => update({ to })}
        autoFocus={fields.to.length === 0}
        trailing={(
          <span className="compose-copy-toggles">
            {!showCc && <button type="button" className="compose-copy-toggle" onClick={() => setShowCc(true)}>Cc</button>}
            {!showBcc && <button type="button" className="compose-copy-toggle" onClick={() => setShowBcc(true)}>Bcc</button>}
          </span>
        )}
      />
      {showCc && <RecipientField userID={userID} label="Cc" values={fields.cc} onChange={(cc) => update({ cc })} autoFocus={fields.cc.length === 0} />}
      {showBcc && <RecipientField userID={userID} label="Bcc" values={fields.bcc} onChange={(bcc) => update({ bcc })} autoFocus={fields.bcc.length === 0} />}
      <div className="compose-field">
        <label className="compose-field-label" htmlFor={`${titleID}-subject`}>Subject</label>
        <input id={`${titleID}-subject`} className="compose-subject" type="text" value={fields.subject}
          onChange={(event) => update({ subject: event.target.value })} />
      </div>
      <span id={bodyLabelID} className="sr-only">Message</span>
      <ComposeEditor initialHTML={fields.bodyHTML} labelledBy={bodyLabelID}
        onChange={(bodyHTML) => update({ bodyHTML })} onSubmit={() => void send()} />
      <footer className="compose-footer">
        <button type="button" className="primary-button" disabled={!account || busy} onClick={() => void send()}>
          Send <kbd className="compose-kbd">{navigator.platform.startsWith('Mac') ? '⌘↵' : 'Ctrl+↵'}</kbd>
        </button>
        <span className="compose-status" role="status" data-error={status?.error ? '' : undefined}>{status?.text}</span>
        <button type="button" className="icon-button" aria-label="Discard draft" title="Discard draft"
          disabled={busy} onClick={() => void discard()}>
          <Trash2 size={15} aria-hidden="true" />
        </button>
      </footer>
    </div>
  );

  if (mode === 'window') {
    return (
      <main className="compose-sheet" data-view="window" data-testid="compose-sheet" aria-labelledby={titleID} onKeyDown={onKeyDown}>
        {header}
        {form}
      </main>
    );
  }
  return (
    <dialog
      ref={dialogRef}
      popover="manual"
      className="compose-sheet"
      data-view={view}
      data-testid="compose-sheet"
      aria-labelledby={titleID}
      onKeyDown={onKeyDown}
    >
      {header}
      {form}
    </dialog>
  );
}

// SendingNotice follows the last message sent until the Outbox hands it to
// the mail server, then says whether it went. Undo Send (#317) builds on it.
function SendingNotice({ outboxID }: { outboxID: string }) {
  const setSending = useCompose((s) => s.setSending);
  const { data, error } = useQuery({
    queryKey: ['mail', 'outbox', outboxID],
    queryFn: () => getOutboxEntry(outboxID),
    refetchInterval: (query) => {
      const state = query.state.data?.status;
      return state === 'sent' || state === 'failed' ? false : 1000;
    },
  });
  const state = error ? 'failed' : data?.status;
  useEffect(() => {
    if (state !== 'sent') return undefined;
    const timer = window.setTimeout(() => setSending(null), 6000);
    return () => window.clearTimeout(timer);
  }, [setSending, state]);

  let icon: ReactNode = <Loader2 size={15} className="compose-notice-spin" aria-hidden="true" />;
  let text = 'Sending…';
  if (state === 'sent') {
    icon = <CheckCircle2 size={15} aria-hidden="true" />;
    text = 'Message sent';
  } else if (state === 'failed') {
    icon = <CircleAlert size={15} aria-hidden="true" />;
    text = `Couldn't send this message. ${data?.last_error ?? errorText(error)}`;
  } else if (data?.last_error) {
    text = 'Sending… The mail server is not answering yet, so Outpost will keep trying.';
  }
  return (
    <div className="compose-notice" role="status" data-state={state ?? 'queued'} data-testid="compose-notice">
      {icon}
      <span className="compose-notice-text">{text}</span>
      <button type="button" className="icon-button" aria-label="Dismiss" title="Dismiss" onClick={() => setSending(null)}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

// ComposeHost lives in the workspace shell. It owns the C shortcut (Email
// scope) and renders the one open message, if any.
export function ComposeHost({ userID }: { userID: string }) {
  const session = useCompose((s) => s.session);
  const sending = useCompose((s) => s.sending);
  const overlay = useShellState((s) => s.overlay);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const definitions = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ scope }) => scope === 'Email'), [prefs?.shortcuts]);
  const onAction = useCallback((action: ShortcutActionId) => {
    if (action === 'email.compose') void openCompose();
  }, []);
  useShortcuts(onAction, overlay !== null, definitions);

  return (
    <>
      {session && <ComposeSheet key={session.key} userID={userID} session={session} />}
      {sending && <SendingNotice key={sending} outboxID={sending} />}
    </>
  );
}
