import { ExternalLink, Maximize2, Minimize2, Minus, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { preferencesQuery } from '../../api/queries';
import { useMailAccounts } from '../../settings/mail';
import { useShellState } from '../../shell/state';
import { configuredShortcuts, type ShortcutActionId } from '../../shortcuts/registry';
import { useShortcuts } from '../../shortcuts/use-shortcuts';
import { ComposeEditor } from './editor';
import { RecipientField } from './recipient-field';
import { openCompose, useCompose, type ComposeSession } from './store';
import './compose.css';

export interface ComposeFields {
  accountID: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  bodyHTML: string;
}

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

// The docked sheet in the bottom-right corner. It is a non-modal popover
// dialog, so the rest of the app stays usable beside it, and it lives in the
// workspace shell so it stays open when the user switches pillars.
export function ComposeSheet({ userID, session }: { userID: string; session: ComposeSession }) {
  const view = useCompose((s) => s.view);
  const setView = useCompose((s) => s.setView);
  const close = useCompose((s) => s.close);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleID = useId();
  const bodyLabelID = useId();
  const accounts = useMailAccounts(userID).data;
  const sendable = (accounts ?? []).filter((account) => account.has_smtp);

  const [fields, setFields] = useState<ComposeFields>(() => initialFields(session));
  const [showCc, setShowCc] = useState(fields.cc.length > 0);
  const [showBcc, setShowBcc] = useState(fields.bcc.length > 0);
  const accountID = fields.accountID || sendable[0]?.id || '';
  const account = sendable.find(({ id }) => id === accountID);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.matches(':popover-open')) dialog.showPopover();
  }, []);

  const update = useCallback((patch: Partial<ComposeFields>) => {
    setFields((current) => ({ ...current, ...patch }));
  }, []);

  const send = useCallback(() => {
    close();
  }, [close]);

  function onKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      send();
    }
  }

  const title = fields.subject.trim() || 'New message';
  const minimized = view === 'minimized';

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
      <header className="compose-header">
        <h2 id={titleID} className="compose-title">
          <button type="button" className="compose-title-button" aria-expanded={!minimized}
            onClick={() => setView(minimized ? 'docked' : 'minimized')}>
            {title}
          </button>
        </h2>
        <div className="compose-header-actions">
          <button type="button" className="icon-button" aria-label={minimized ? 'Restore' : 'Minimize'}
            title={minimized ? 'Restore' : 'Minimize'} onClick={() => setView(minimized ? 'docked' : 'minimized')}>
            <Minus size={15} aria-hidden="true" />
          </button>
          <button type="button" className="icon-button" aria-label={view === 'expanded' ? 'Shrink' : 'Expand'}
            title={view === 'expanded' ? 'Shrink' : 'Expand'} onClick={() => setView(view === 'expanded' ? 'docked' : 'expanded')}>
            {view === 'expanded' ? <Minimize2 size={14} aria-hidden="true" /> : <Maximize2 size={14} aria-hidden="true" />}
          </button>
          <button type="button" className="icon-button" aria-label="Pop out" title="Pop out">
            <ExternalLink size={14} aria-hidden="true" />
          </button>
          <button type="button" className="icon-button" aria-label="Close" title="Close" onClick={close}>
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      </header>
      <form className="compose-form" hidden={minimized} onSubmit={(event) => { event.preventDefault(); send(); }}>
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
        {showCc && <RecipientField label="Cc" values={fields.cc} onChange={(cc) => update({ cc })} autoFocus={fields.cc.length === 0} />}
        {showBcc && <RecipientField label="Bcc" values={fields.bcc} onChange={(bcc) => update({ bcc })} autoFocus={fields.bcc.length === 0} />}
        <div className="compose-field">
          <label className="compose-field-label" htmlFor={`${titleID}-subject`}>Subject</label>
          <input id={`${titleID}-subject`} className="compose-subject" type="text" value={fields.subject}
            onChange={(event) => update({ subject: event.target.value })} />
        </div>
        <span id={bodyLabelID} className="sr-only">Message</span>
        <ComposeEditor initialHTML={fields.bodyHTML} labelledBy={bodyLabelID}
          onChange={(bodyHTML) => update({ bodyHTML })} onSubmit={send} />
        <footer className="compose-footer">
          <button type="submit" className="primary-button" disabled={!account}>
            Send <kbd className="compose-kbd">{navigator.platform.startsWith('Mac') ? '⌘↵' : 'Ctrl+↵'}</kbd>
          </button>
          <span className="compose-status" role="status" />
          <button type="button" className="icon-button" aria-label="Discard draft" title="Discard draft" onClick={close}>
            <Trash2 size={15} aria-hidden="true" />
          </button>
        </footer>
      </form>
    </dialog>
  );
}

// ComposeHost lives in the workspace shell. It owns the C shortcut (Email
// scope) and renders the one open message, if any.
export function ComposeHost({ userID }: { userID: string }) {
  const session = useCompose((s) => s.session);
  const overlay = useShellState((s) => s.overlay);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const definitions = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ scope }) => scope === 'Email'), [prefs?.shortcuts]);
  const onAction = useCallback((action: ShortcutActionId) => {
    if (action === 'email.compose') void openCompose();
  }, []);
  useShortcuts(onAction, overlay !== null, definitions);

  if (!session) return null;
  return <ComposeSheet key={session.key} userID={userID} session={session} />;
}
