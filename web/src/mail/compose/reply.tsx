import { Forward, Reply, ReplyAll } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { preferencesQuery } from '../../api/queries';
import { useMailAccounts } from '../../settings/mail';
import { useShellState } from '../../shell/state';
import { configuredShortcuts, type ShortcutActionId } from '../../shortcuts/registry';
import { useShortcuts } from '../../shortcuts/use-shortcuts';
import { ComposeSheet } from './compose-sheet';
import { fromAddress, getReplySeed } from './drafts';
import { openCompose, registerInlineHost, useCompose, type ReplyKind } from './store';

const replyShortcuts: Partial<Record<ShortcutActionId, ReplyKind>> = {
  'email.reply': 'reply',
  'email.replyAll': 'reply_all',
  'email.forward': 'forward',
};

// The message a reply answers. In a conversation it is one of its messages;
// with grouping off it is the open message.
export type ReplySource = { id: string; is_draft?: boolean };

// openReply opens a reply, reply all or forward inline at the top of the
// conversation it answers, starting from what the server builds for it.
// When the User has left that conversation by the time the server answers
// (stillHere is false), it opens docked instead of hidden.
export async function openReply(message: ReplySource, kind: ReplyKind, threadID: string, stillHere = () => true) {
  const seed = await getReplySeed(message.id, kind);
  return openCompose({
    accountID: seed.account_id,
    identityID: seed.identity_id,
    // The identity's signature, above the quote, when it adds one to replies.
    bodyHTML: seed.body_html,
    bodyText: seed.body_text,
    to: (seed.to ?? []).map(fromAddress),
    cc: (seed.cc ?? []).map(fromAddress),
    subject: seed.subject,
    quoteHTML: seed.quote_html,
    // A forward starts with the original's files, which the User can remove.
    attachments: (seed.attachments ?? []).map((file) => ({
      id: '', sourcePartID: file.part_id, filename: file.filename, contentType: file.content_type, sizeBytes: file.size_bytes,
    })),
    reply: { messageID: seed.source_message_id, kind, threadID },
  }, stillHere() ? 'inline' : 'docked');
}

// The message Reply answers: the newest one that is not an unsent draft.
export function replyTarget(messages: readonly ReplySource[]) {
  return messages.find((m) => !m.is_draft) ?? null;
}

// Reply, Reply all and Forward for the open conversation, on buttons and on
// R, A and F. With no account that can send, they are off and say why.
export function ReplyActions({
  userID, threadID, messages,
}: {
  userID: string;
  threadID: string;
  messages: readonly ReplySource[];
}) {
  const noteID = useId();
  const accounts = useMailAccounts(userID).data;
  const canSend = (accounts ?? []).some((account) => account.has_smtp);
  const target = replyTarget(messages);
  const enabled = canSend && target !== null;
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const shownThread = useRef<string | null>(threadID);
  useEffect(() => {
    shownThread.current = threadID;
    return () => { shownThread.current = null; };
  }, [threadID]);
  const start = useCallback((kind: ReplyKind) => {
    if (!target || opening) return;
    setOpening(true);
    setFailed(false);
    openReply(target, kind, threadID, () => shownThread.current === threadID)
      .catch(() => setFailed(true))
      .finally(() => setOpening(false));
  }, [opening, target, threadID]);

  const overlay = useShellState((s) => s.overlay);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const definitions = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ id }) => id in replyShortcuts), [prefs?.shortcuts]);
  const onAction = useCallback((action: ShortcutActionId) => {
    const kind = replyShortcuts[action];
    if (kind && enabled) start(kind);
  }, [enabled, start]);
  useShortcuts(onAction, overlay !== null, definitions);

  const buttons: { kind: ReplyKind; label: string; icon: typeof Reply }[] = [
    { kind: 'reply', label: 'Reply', icon: Reply },
    { kind: 'reply_all', label: 'Reply all', icon: ReplyAll },
    { kind: 'forward', label: 'Forward', icon: Forward },
  ];
  const explanation = accounts !== undefined && !canSend ? 'No account can send mail' : '';

  return (
    <>
      {buttons.map(({ kind, label, icon: Icon }) => (
        <button
          key={kind}
          type="button"
          className="secondary-button mail-toolbar-btn"
          disabled={!enabled || opening}
          aria-describedby={explanation ? noteID : undefined}
          title={explanation ? `${explanation}. Add one in Settings → Mail.` : undefined}
          onClick={() => start(kind)}
        >
          <Icon size={15} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ))}
      {explanation && <span id={noteID} className="mail-reply-note">{explanation}</span>}
      {failed && <span role="alert" className="mail-reply-note">Could not start the reply. Try again.</span>}
    </>
  );
}

// The reply being written to this conversation, inline at its top.
export function InlineReply({ userID, threadID }: { userID: string; threadID: string }) {
  useEffect(() => registerInlineHost(threadID), [threadID]);
  const session = useCompose((s) => s.session);
  if (session?.placement !== 'inline' || session.seed.reply?.threadID !== threadID) return null;
  return <ComposeSheet key={session.key} userID={userID} session={session} mode="inline" />;
}
