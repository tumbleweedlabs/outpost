import { Forward, Reply, ReplyAll } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useId, useMemo } from 'react';
import { preferencesQuery } from '../../api/queries';
import { useMailAccounts } from '../../settings/mail';
import { useShellState } from '../../shell/state';
import { configuredShortcuts, type ShortcutActionId } from '../../shortcuts/registry';
import { useShortcuts } from '../../shortcuts/use-shortcuts';
import type { MailConversationMessage } from '../api';
import { ComposeSheet } from './compose-sheet';
import { fromAddress } from './drafts';
import { openCompose, useCompose, type ReplyKind } from './store';

const replyShortcuts: Partial<Record<ShortcutActionId, ReplyKind>> = {
  'email.reply': 'reply',
  'email.replyAll': 'reply_all',
  'email.forward': 'forward',
};

function escapeHTML(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

// Placeholder until the server builds the seed: the recipients, subject and
// quote come from the conversation summary.
function placeholderSeed(message: MailConversationMessage, kind: ReplyKind) {
  const subject = message.subject.trim();
  const sender = message.from ? fromAddress(message.from) : '';
  const prefix = kind === 'forward' ? 'Fwd: ' : 'Re: ';
  return {
    accountID: message.account_id,
    to: kind === 'forward' || !sender ? [] : [sender],
    subject: subject.toLowerCase().startsWith(prefix.toLowerCase()) ? subject : `${prefix}${subject}`,
    quoteHTML: `<p>${escapeHTML(sender)} wrote:</p><blockquote><p>${escapeHTML(message.snippet)}</p></blockquote>`,
  };
}

// openReply opens a reply, reply all or forward inline at the top of the
// conversation it answers.
export function openReply(message: MailConversationMessage, kind: ReplyKind, threadID: string) {
  return openCompose({
    ...placeholderSeed(message, kind),
    reply: { messageID: message.id, kind, threadID },
  }, 'inline');
}

// The message Reply answers: the newest one that is not an unsent draft.
export function replyTarget(messages: readonly MailConversationMessage[]) {
  return messages.find((m) => !m.is_draft) ?? null;
}

// Reply, Reply all and Forward for the open conversation, on buttons and on
// R, A and F. With no account that can send, they are off and say why.
export function ReplyActions({
  userID, threadID, messages,
}: {
  userID: string;
  threadID: string;
  messages: readonly MailConversationMessage[];
}) {
  const noteID = useId();
  const accounts = useMailAccounts(userID).data;
  const canSend = (accounts ?? []).some((account) => account.has_smtp);
  const target = replyTarget(messages);
  const enabled = canSend && target !== null;

  const overlay = useShellState((s) => s.overlay);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const definitions = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ id }) => id in replyShortcuts), [prefs?.shortcuts]);
  const onAction = useCallback((action: ShortcutActionId) => {
    const kind = replyShortcuts[action];
    if (kind && enabled && target) void openReply(target, kind, threadID);
  }, [enabled, target, threadID]);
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
          disabled={!enabled}
          aria-describedby={explanation ? noteID : undefined}
          title={explanation ? `${explanation}. Add one in Settings → Mail.` : undefined}
          onClick={() => { if (target) void openReply(target, kind, threadID); }}
        >
          <Icon size={15} aria-hidden="true" />
          <span>{label}</span>
        </button>
      ))}
      {explanation && <span id={noteID} className="mail-reply-note">{explanation}</span>}
    </>
  );
}

// The reply being written to this conversation, inline at its top.
export function InlineReply({ userID, threadID }: { userID: string; threadID: string }) {
  const session = useCompose((s) => s.session);
  if (session?.placement !== 'inline' || session.seed.reply?.threadID !== threadID) return null;
  return <ComposeSheet key={session.key} userID={userID} session={session} mode="inline" />;
}
