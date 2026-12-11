import type { MailAddress } from './api';
import type { MailRuleInitialDraft } from './rule-dialog';

const MAX_RULE_NAME_LEN = 100;

export interface MailRulePrefillSource {
  accountID: string;
  from?: MailAddress | null;
  listID?: string;
}

export interface CreateRuleFromMessageRequest extends MailRulePrefillSource {
  messageID: string;
}

function clampRuleName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_RULE_NAME_LEN) return trimmed;
  return trimmed.slice(0, MAX_RULE_NAME_LEN).trimEnd();
}

/**
 * Splits an RFC 2919 List-Id header such as `Engineering Updates <eng.lists.example.com>`
 * into its human label (if any) and canonical list identifier token.
 */
function parseListID(raw: string): { label: string; token: string } {
  const trimmed = raw.trim();
  const open = trimmed.indexOf('<');
  const close = open >= 0 ? trimmed.indexOf('>', open + 1) : -1;
  if (open >= 0 && close > open + 1) {
    const token = trimmed.slice(open + 1, close).trim();
    const prefix = trimmed
      .slice(0, open)
      .trim()
      .replace(/^"+|"+$/g, '')
      .trim();
    return { label: prefix, token };
  }
  return { label: '', token: trimmed };
}

/**
 * Builds an initial `<MailRuleDialog>` draft from a Mail message.
 * Mailing-list messages (with a non-empty `list_id`) pre-fill a `mailing_list`
 * `contains` condition; regular messages pre-fill a `from` `contains` condition
 * using the sender's email address.
 */
export function buildMailRuleDraftFromMessage(source: MailRulePrefillSource): MailRuleInitialDraft {
  const rawListID = source.listID?.trim() ?? '';
  if (rawListID !== '') {
    const { label, token } = parseListID(rawListID);
    const value = token || rawListID;
    const defaultName = clampRuleName(label || value);
    return {
      name: defaultName,
      mail_account_id: source.accountID,
      match_mode: 'all',
      conditions: [{ field: 'mailing_list', operator: 'contains', value }],
    };
  }

  const address = source.from?.address?.trim() ?? '';
  const senderName = source.from?.name?.trim() ?? '';
  const value = address || senderName;
  const defaultName = clampRuleName(senderName || address || 'New rule');

  return {
    name: defaultName,
    mail_account_id: source.accountID,
    match_mode: 'all',
    conditions: [{ field: 'from', operator: 'contains', value }],
  };
}
