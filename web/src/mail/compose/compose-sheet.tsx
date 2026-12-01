import { ExternalLink, Maximize2, Minimize2, Minus, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { preferencesQuery } from '../../api/queries';
import { useMailAccounts } from '../../settings/mail';
import { useShellState } from '../../shell/state';
import { configuredShortcuts, type ShortcutActionId } from '../../shortcuts/registry';
import { useShortcuts } from '../../shortcuts/use-shortcuts';
import { undoAndReopen } from '../outbox/outbox';
import {
  deleteDraft, isBlank, saveDraft, sendDraft, type ComposeFields, type DraftRef,
} from './drafts';
import { ComposeEditor } from './editor';
import { QuotedOriginal } from './quoted-original';
import { isValidRecipient, RecipientField } from './recipient-field';
import { SendToast } from './send-toast';
import {
  announceSent, openCompose, takeUndoRequest, useCompose,
  type ComposeSeed, type ComposeSession, type ReplyKind, type ReplyOrigin,
} from './store';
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
    quoteHTML: seed.quoteHTML ?? '',
    source: seed.reply ? { messageID: seed.reply.messageID, kind: seed.reply.kind } : null,
  };
}

// What an inline reply hands the docked sheet when the user leaves its
// conversation, so nothing typed is lost.
function seedFromFields(fields: ComposeFields, session: ComposeSession): ComposeSeed {
  const { source: _source, ...rest } = fields;
  return { ...session.seed, ...rest, draft: undefined };
}

const replyTitles: Record<ReplyKind, string> = { reply: 'Reply', reply_all: 'Reply all', forward: 'Forward' };

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

// The stored draft behind one open message. It lives outside the sheet so an
// inline reply that moves to the docked sheet keeps writing the same draft.
interface DraftKeeper {
  ref: DraftRef | null;
  savedFields: string;
  // The fields the message opened with. A reply nobody touched is never
  // stored, just like an empty new message.
  openedWith: string;
  queue: Promise<unknown>;
}

const keepers = new Map<number, DraftKeeper>();

// useDraft keeps one stored draft in step with the sheet. Saves run one at a
// time, a save with nothing new is skipped, and an untouched message is never
// stored. The draft is saved at set moments (closing, minimizing, popping
// out, opening another message, leaving the tab, sending); saving every few
// seconds as the user types comes with drafts sync (#320).
function useDraft(sessionKey: number, initial: DraftRef | undefined, initialFields: ComposeFields) {
  const [keeper] = useState(() => {
    const existing = keepers.get(sessionKey);
    if (existing) return existing;
    const opened = JSON.stringify(initialFields);
    const created: DraftKeeper = {
      ref: initial ?? null,
      savedFields: initial ? opened : '',
      openedWith: opened,
      queue: Promise.resolve(),
    };
    // Only the newest message needs its keeper; older ones are closed.
    keepers.clear();
    keepers.set(sessionKey, created);
    return created;
  });

  const save = useCallback((fields: ComposeFields, force = false): Promise<DraftRef | null> => {
    const run = async () => {
      const snapshot = JSON.stringify(fields);
      if (keeper.ref && snapshot === keeper.savedFields) return keeper.ref;
      const untouched = isBlank(fields) || snapshot === keeper.openedWith;
      if (!fields.accountID || (!keeper.ref && !force && untouched)) return keeper.ref;
      const draft = await saveDraft(keeper.ref, fields);
      keeper.ref = { id: draft.id, etag: draft.etag };
      keeper.savedFields = snapshot;
      return keeper.ref;
    };
    const next = keeper.queue.then(run, run);
    keeper.queue = next.catch(() => undefined);
    return next;
  }, [keeper]);

  const discard = useCallback(async () => {
    await keeper.queue;
    if (keeper.ref) await deleteDraft(keeper.ref);
    keeper.ref = null;
  }, [keeper]);

  const currentRef = useCallback(() => keeper.ref, [keeper]);

  return useMemo(() => ({ save, discard, currentRef }), [save, discard, currentRef]);
}

type Status = { text: string; error?: boolean } | null;

// The composer. Docked, it is a non-modal popover dialog in the bottom-right
// corner of the workspace shell, so the rest of the app stays usable beside
// it and it stays open when the user switches pillars. Inline, a reply sits
// at the top of the conversation it answers. Popped out, the same form fills
// its own browser window.
export function ComposeSheet({
  userID, session, mode = 'docked', onDone,
}: {
  userID: string;
  session: ComposeSession;
  mode?: 'docked' | 'inline' | 'window';
  onDone?: () => void;
}) {
  const storedView = useCompose((s) => s.view);
  const setView = useCompose((s) => s.setView);
  const closeSession = useCompose((s) => s.close);
  const setFlush = useCompose((s) => s.setFlush);
  const setSending = useCompose((s) => s.setSending);
  const dock = useCompose((s) => s.dock);
  const view = mode === 'docked' ? storedView : mode;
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
  // Quoting inline rewrites the body, so the editor starts over from it.
  const [editorKey, setEditorKey] = useState(0);
  const sendingNow = useRef(false);
  const closeFailed = useRef(false);
  // A reply or reopened draft keeps the account it started from. If that
  // account cannot send or is no longer connected, it stays chosen and the
  // User picks another one themselves, so a message never goes out from an
  // address they did not pick.
  const cannotSend = (accounts ?? []).find(({ id, has_smtp }) => id === fields.accountID && !has_smtp);
  const missingAccount = accounts !== undefined && fields.accountID !== '' && !accounts.some(({ id }) => id === fields.accountID);
  const accountID = fields.accountID !== ''
    ? fields.accountID
    : sendable[0]?.id ?? '';
  const account = sendable.find(({ id }) => id === accountID);
  const needsAccountChoice = (cannotSend !== undefined || missingAccount) && sendable.length > 0;
  const accountNote = cannotSend
    ? `${cannotSend.name} cannot send mail. Choose the account to send from.`
    : missingAccount
      ? 'The original account is no longer available. Choose the account to send from.'
      : '';
  const current = useMemo(() => ({ ...fields, accountID }), [fields, accountID]);
  // Handlers read the latest fields through this ref, so a save started by a
  // shortcut or by another sheet opening never stores a stale copy.
  const latest = useRef(current);
  latest.current = current;
  const draft = useDraft(session.key, session.seed.draft, fields);
  // One key per version of the message: a retried send of the same text
  // reuses it, so the server returns the first Outbox entry instead of
  // sending again.
  const sendKey = useRef<{ key: string; snapshot: string } | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.matches(':popover-open')) dialog.showPopover();
  }, []);

  useEffect(() => {
    if (mode === 'window') return undefined;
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

  // Leaving the conversation moves an inline reply to the docked sheet with
  // what was typed. The store ignores this once the message is closed, sent
  // or replaced.
  const mounted = useRef(false);
  useEffect(() => {
    if (mode !== 'inline') return undefined;
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (!mounted.current) dock(session.key, seedFromFields(latest.current, session));
      });
    };
  }, [dock, mode, session]);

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
    if (!account) {
      return setStatus({
        text: accountNote || 'Add an account that can send mail in Settings → Mail.',
        error: true,
      });
    }
    if (recipients.length === 0) return setStatus({ text: 'Add at least one recipient.', error: true });
    if (invalid) return setStatus({ text: `${invalid} is not an email address.`, error: true });
    sendingNow.current = true;
    // Docked or inline, the sheet closes at once and the toast takes over; a
    // send the server never takes reopens the message from the toast.
    const docked = mode !== 'window';
    const origin: ReplyOrigin | undefined = mode === 'inline' && session.seed.reply?.threadID
      ? { placement: 'inline', threadID: session.seed.reply.threadID }
      : undefined;
    const sendID = crypto.randomUUID();
    const since = Date.now();
    if (docked) {
      setSending({ kind: 'submitting', sendID, undo: false, origin });
      done();
    } else {
      setBusy(true);
      setStatus({ text: 'Sending…' });
    }
    let saved: DraftRef | null = draft.currentRef();
    try {
      saved = await draft.save(message, true);
      if (!saved) throw new Error('This draft could not be saved.');
      const snapshot = JSON.stringify(message);
      if (sendKey.current?.snapshot !== snapshot) sendKey.current = { key: crypto.randomUUID(), snapshot };
      const entry = await sendDraft(saved, sendKey.current.key);
      if (!docked) {
        announceSent(entry.id);
        done();
        return;
      }
      const notice = useCompose.getState().sending;
      const ours = notice?.kind === 'submitting' && notice.sendID === sendID;
      if (takeUndoRequest(sendID)) {
        if (ours) setSending({ kind: 'outbox', outboxID: entry.id, since, origin });
        await undoAndReopen(entry.id, origin).then(
          () => { if (ours) setSending(null); },
          // Too late to take back: show where the message is instead.
          () => setSending({ kind: 'outbox', outboxID: entry.id, since, origin }),
        );
        return;
      }
      // A newer send's toast stays up; this one is in the Outbox if it fails.
      if (ours) setSending({ kind: 'outbox', outboxID: entry.id, since, origin });
    } catch (error) {
      takeUndoRequest(sendID);
      if (docked) {
        setSending({
          kind: 'error',
          text: errorText(error),
          seed: { ...seedFromFields(message, session), draft: saved ?? undefined },
          origin,
        });
      } else {
        setStatus({ text: errorText(error), error: true });
      }
    } finally {
      sendingNow.current = false;
      if (!docked) setBusy(false);
    }
  }, [account, accountNote, done, draft, mode, session, setSending]);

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

  const quoteInline = useCallback(() => {
    setFields((value) => ({ ...value, bodyHTML: `${value.bodyHTML || '<p></p>'}${value.quoteHTML}`, quoteHTML: '' }));
    setEditorKey((value) => value + 1);
  }, []);

  const replyKind = session.seed.reply?.kind;
  const title = mode === 'inline' && replyKind ? replyTitles[replyKind] : fields.subject.trim() || 'New message';
  const minimized = view === 'minimized';

  const header = (
    <header className="compose-header">
      <h2 id={titleID} className="compose-title">
        {mode !== 'docked' ? <span className="compose-title-text">{title}</span> : (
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
          </>
        )}
        {mode !== 'window' && (
          <button type="button" className="icon-button" aria-label="Pop out" title="Pop out" onClick={() => void popOut()}>
            <ExternalLink size={14} aria-hidden="true" />
          </button>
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
        {sendable.length > 1 || needsAccountChoice ? (
          <select id={`${titleID}-from`} className="compose-from" value={accountID}
            aria-describedby={needsAccountChoice ? `${titleID}-from-note` : undefined}
            onChange={(event) => update({ accountID: event.target.value })}>
            {cannotSend && (
              <option value={cannotSend.id} disabled>{cannotSend.name} &lt;{cannotSend.email}&gt; (cannot send)</option>
            )}
            {missingAccount && (
              <option value={accountID} disabled>Original account (unavailable)</option>
            )}
            {sendable.map((option) => <option key={option.id} value={option.id}>{option.name} &lt;{option.email}&gt;</option>)}
          </select>
        ) : (
          <output id={`${titleID}-from`} className="compose-from">
            {account ? `${account.name} <${account.email}>` : 'No account can send mail yet'}
          </output>
        )}
      </div>
      {needsAccountChoice && (
        <p id={`${titleID}-from-note`} className="compose-from-note">
          {accountNote}
        </p>
      )}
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
      <ComposeEditor key={editorKey} initialHTML={fields.bodyHTML} labelledBy={bodyLabelID}
        autoFocus={replyKind !== undefined && fields.to.length > 0}
        onChange={(bodyHTML) => update({ bodyHTML })} onSubmit={() => void send()} />
      {fields.quoteHTML && (
        <QuotedOriginal html={fields.quoteHTML} forward={replyKind === 'forward'} onQuoteInline={quoteInline}
          onRemove={() => update({ quoteHTML: '' })} />
      )}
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
  if (mode === 'inline') {
    return (
      <section className="compose-sheet" data-view="inline" data-testid="compose-sheet" aria-labelledby={titleID} onKeyDown={onKeyDown}>
        {header}
        {form}
      </section>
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

// ComposeHost lives in the workspace shell. It owns the C shortcut (Email
// scope) and renders the open message when it is docked. An inline reply is
// rendered by its conversation (reply.tsx). It registers only that shortcut,
// so the Email page's own shortcuts keep their handlers.
export function ComposeHost({ userID }: { userID: string }) {
  const session = useCompose((s) => s.session);
  const sending = useCompose((s) => s.sending);
  const overlay = useShellState((s) => s.overlay);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const definitions = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ id }) => id === 'email.compose'), [prefs?.shortcuts]);
  const onAction = useCallback((action: ShortcutActionId) => {
    if (action === 'email.compose') void openCompose();
  }, []);
  useShortcuts(onAction, overlay !== null, definitions);

  return (
    <>
      {session?.placement === 'docked' && <ComposeSheet key={session.key} userID={userID} session={session} />}
      {sending && <SendToast key={sending.kind === 'outbox' ? sending.outboxID : sending.kind === 'submitting' ? sending.sendID : 'error'} userID={userID} notice={sending} />}
    </>
  );
}
