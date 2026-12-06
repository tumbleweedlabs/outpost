import { describe, expect, it } from 'vitest';
import type { MailAccount, MailFolder } from './api';
import { chosenIdentity, defaultFromAccountID } from './compose/from-picker';
import type { MailIdentity } from './identities';
import {
  clearMailSessionViews,
  defaultMailSelection,
  getSessionMailSelection,
  setSessionMailSelection,
} from './unified-nav';

function account(overrides: Partial<MailAccount> & { id: string; name: string; email: string }): MailAccount {
  return {
    color: '#3b82f6',
    provider: 'generic',
    protocol: 'imap',
    auth_kind: 'password',
    imap_host: '127.0.0.1',
    imap_port: 1143,
    imap_security: 'local_bridge',
    imap_username: overrides.email,
    smtp_host: '127.0.0.1',
    smtp_port: 1025,
    smtp_security: 'local_bridge',
    smtp_username: overrides.email,
    smtp_max_message_bytes: 0,
    has_smtp: true,
    saves_sent_mail: false,
    has_pinned_cert: false,
    state: 'ready',
    local_copy_window: '90d',
    include_in_all_inboxes: true,
    plain_text_default: false,
    etag: '"1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function folder(overrides: Partial<MailFolder> & { id: string; account_id: string; name: string; role: MailFolder['role'] }): MailFolder {
  const { name, ...rest } = overrides;
  return {
    display_name: name,
    imap_name: name,
    delimiter: '/',
    selectable: true,
    unread_count: 0,
    total_count: 0,
    ...rest,
  };
}

function identity(overrides: Partial<MailIdentity> & { id: string; account_id: string; email: string }): MailIdentity {
  return {
    is_primary: true,
    display_name: '',
    reply_to: '',
    signature_html: '',
    signature_text: '',
    signature_on_replies: false,
    etag: '"1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('defaultMailSelection', () => {
  const personal = account({ id: 'mac_personal', name: 'Personal', email: 'personal@example.test' });
  const work = account({ id: 'mac_work', name: 'Work', email: 'work@example.test' });
  const folders = [
    folder({ id: 'mfl_personal_inbox', account_id: personal.id, name: 'INBOX', role: 'inbox' }),
    folder({ id: 'mfl_work_inbox', account_id: work.id, name: 'INBOX', role: 'inbox' }),
    folder({ id: 'mfl_work_sent', account_id: work.id, name: 'Sent', role: 'sent' }),
  ];

  it('opens All Inboxes by default with multiple accounts when startup account is empty', () => {
    expect(defaultMailSelection([personal, work], folders, '')).toEqual({ kind: 'unified', id: 'all_inboxes' });
  });

  it('opens the sole account Inbox when startup account is empty and one account exists', () => {
    expect(defaultMailSelection([personal], folders, '')).toEqual({ kind: 'folder', id: 'mfl_personal_inbox' });
  });

  it('opens the configured startup account Inbox when set and available', () => {
    expect(defaultMailSelection([personal, work], folders, work.id)).toEqual({ kind: 'folder', id: 'mfl_work_inbox' });
  });

  it('falls back quietly to All Inboxes when startup account was deleted', () => {
    expect(defaultMailSelection([personal, work], folders, 'mac_deleted')).toEqual({ kind: 'unified', id: 'all_inboxes' });
  });

  it('falls back quietly to All Inboxes when startup account has no Inbox folder', () => {
    const noWorkInbox = folders.filter((f) => f.id !== 'mfl_work_inbox');
    expect(defaultMailSelection([personal, work], noWorkInbox, work.id)).toEqual({ kind: 'unified', id: 'all_inboxes' });
  });
});

describe('session mail selection', () => {
  it('remembers and clears picked views per user', () => {
    clearMailSessionViews('usr_1');
    clearMailSessionViews('usr_2');
    expect(getSessionMailSelection('usr_1')).toBeNull();

    setSessionMailSelection('usr_1', { kind: 'unified', id: 'sent' });
    expect(getSessionMailSelection('usr_1')).toEqual({ kind: 'unified', id: 'sent' });
    expect(getSessionMailSelection('usr_2')).toBeNull();

    clearMailSessionViews('usr_1');
    expect(getSessionMailSelection('usr_1')).toBeNull();
  });
});

describe('defaultFromAccountID', () => {
  const personal = account({ id: 'mac_personal', name: 'Personal', email: 'personal@example.test' });
  const work = account({ id: 'mac_work', name: 'Work', email: 'work@example.test' });
  const receiveOnly = account({
    id: 'mac_ro',
    name: 'Archive',
    email: 'archive@example.test',
    has_smtp: false,
    smtp_host: '',
    smtp_port: 0,
  });
  const paused = account({
    id: 'mac_paused',
    name: 'Paused',
    email: 'paused@example.test',
    state: 'reauthorization_required',
  });
  const ids = [
    identity({ id: 'mid_personal', account_id: personal.id, email: personal.email }),
    identity({ id: 'mid_work', account_id: work.id, email: work.email }),
  ];

  it('picks the configured startup account when it can send', () => {
    expect(defaultFromAccountID([personal, work], work.id, ids)).toBe(work.id);
  });

  it('picks the first sendable account in the chosen order when startup is empty', () => {
    expect(defaultFromAccountID([work, personal], '', ids)).toBe(work.id);
    expect(defaultFromAccountID([receiveOnly, paused, work, personal], '', ids)).toBe(work.id);
  });

  it('falls back to the first sendable account when startup is receive-only, paused, or deleted', () => {
    expect(defaultFromAccountID([receiveOnly, work, personal], receiveOnly.id, ids)).toBe(work.id);
    expect(defaultFromAccountID([paused, work, personal], paused.id, ids)).toBe(work.id);
    expect(defaultFromAccountID([work, personal], 'mac_deleted', ids)).toBe(work.id);
  });

  it('falls back when the startup account has no sendable identity', () => {
    const onlyPersonalIdentity = [identity({ id: 'mid_personal', account_id: personal.id, email: personal.email })];
    expect(defaultFromAccountID([work, personal], work.id, onlyPersonalIdentity)).toBe(personal.id);
  });

  it('resolves the account primary identity via chosenIdentity', () => {
    const alias = identity({ id: 'mid_work_alias', account_id: work.id, email: 'team@example.test', is_primary: false });
    expect(chosenIdentity([alias, ...ids], { accountID: work.id, identityID: '' })?.id).toBe('mid_work');
  });
});
