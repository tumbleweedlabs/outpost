import { describe, expect, it } from 'vitest';
import { MAIL_ACCOUNT_DRAG_TYPE } from './account-order';
import type { MailAccount, MailFolder } from './api';
import {
  buildFolderReparentDestinations,
  evaluateFolderNestDrop,
  isMailFolderDrag,
  MAIL_FOLDER_DRAG_TYPE,
  MAIL_ROWS_DRAG_TYPE,
} from './folder-manage-api';

function makeFolder(overrides: Partial<MailFolder> = {}): MailFolder {
  return {
    id: 'mfl_custom',
    account_id: 'mac_gmail',
    imap_name: 'Personal',
    display_name: 'Personal',
    delimiter: '/',
    selectable: true,
    unread_count: 0,
    total_count: 0,
    ...overrides,
  };
}

const accountsByID = new Map<string, Pick<MailAccount, 'id' | 'name' | 'provider' | 'imap_host'>>([
  ['mac_gmail', { id: 'mac_gmail', name: 'Gmail', provider: 'gmail', imap_host: 'imap.gmail.com' }],
  [
    'mac_imap',
    { id: 'mac_imap', name: 'Fastmail', provider: 'fastmail', imap_host: 'imap.fastmail.com' },
  ],
  [
    'mac_other',
    { id: 'mac_other', name: 'Work', provider: 'generic', imap_host: 'imap.work.example' },
  ],
]);

const gmailFolders: MailFolder[] = [
  makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
  makeFolder({ id: 'mfl_snoozed', imap_name: 'Snoozed', display_name: 'Snoozed', role: 'snoozed' }),
  makeFolder({
    id: 'mfl_drafts',
    imap_name: '[Gmail]/Drafts',
    display_name: 'Drafts',
    role: 'drafts',
  }),
  makeFolder({
    id: 'mfl_sent',
    imap_name: '[Gmail]/Sent Mail',
    display_name: 'Sent Mail',
    role: 'sent',
  }),
  makeFolder({
    id: 'mfl_archive',
    imap_name: '[Gmail]/All Mail',
    display_name: 'All Mail',
    role: 'archive',
  }),
  makeFolder({ id: 'mfl_spam', imap_name: '[Gmail]/Spam', display_name: 'Spam', role: 'spam' }),
  makeFolder({ id: 'mfl_trash', imap_name: '[Gmail]/Trash', display_name: 'Trash', role: 'trash' }),
  makeFolder({ id: 'mfl_personal', imap_name: 'Personal', display_name: 'Personal' }),
  makeFolder({ id: 'mfl_foy', imap_name: 'Foy Vance', display_name: 'Foy Vance' }),
  makeFolder({
    id: 'mfl_foy_tour',
    imap_name: 'Foy Vance/Tour',
    display_name: 'Tour',
    parent_id: 'mfl_foy',
  }),
  makeFolder({
    id: 'mfl_events',
    imap_name: 'Events',
    display_name: 'Events',
  }),
  makeFolder({
    id: 'mfl_events_2026',
    imap_name: 'Events/2026',
    display_name: '2026',
    parent_id: 'mfl_events',
  }),
  makeFolder({
    id: 'mfl_legacy_tw',
    imap_name: 'INBOX/TW Labs',
    display_name: 'TW Labs',
    parent_id: 'mfl_inbox',
  }),
  makeFolder({
    id: 'mfl_other_work',
    account_id: 'mac_other',
    imap_name: 'Clients',
    display_name: 'Clients',
  }),
];

const byID = (id: string) => gmailFolders.find((f) => f.id === id)!;

describe('MAIL_FOLDER_DRAG_TYPE MIME isolation', () => {
  it('uses a distinct MIME type separate from mail rows and account reorder drags', () => {
    expect(MAIL_FOLDER_DRAG_TYPE).not.toBe(MAIL_ROWS_DRAG_TYPE);
    expect(MAIL_FOLDER_DRAG_TYPE).not.toBe(MAIL_ACCOUNT_DRAG_TYPE);
    expect(
      isMailFolderDrag({
        dataTransfer: { types: [MAIL_FOLDER_DRAG_TYPE] } as unknown as DataTransfer,
      }),
    ).toBe(true);
    expect(
      isMailFolderDrag({
        dataTransfer: { types: [MAIL_ROWS_DRAG_TYPE] } as unknown as DataTransfer,
      }),
    ).toBe(false);
    expect(
      isMailFolderDrag({
        dataTransfer: { types: [MAIL_ACCOUNT_DRAG_TYPE] } as unknown as DataTransfer,
      }),
    ).toBe(false);
  });
});

describe('evaluateFolderNestDrop', () => {
  it('accepts nesting a custom folder onto another custom folder in the same account', () => {
    expect(
      evaluateFolderNestDrop(byID('mfl_foy'), byID('mfl_personal'), gmailFolders, accountsByID),
    ).toEqual({
      status: 'valid',
      parentFolderID: 'mfl_personal',
      destinationLabel: 'Personal',
    });
  });

  it('accepts promoting a nested custom folder onto Inbox and cleaning up legacy Gmail INBOX/... folders', () => {
    expect(
      evaluateFolderNestDrop(byID('mfl_foy_tour'), byID('mfl_inbox'), gmailFolders, accountsByID),
    ).toEqual({
      status: 'valid',
      parentFolderID: null,
      destinationLabel: 'Inbox',
      isInboxCleanup: false,
    });
    expect(
      evaluateFolderNestDrop(byID('mfl_legacy_tw'), byID('mfl_inbox'), gmailFolders, accountsByID),
    ).toEqual({
      status: 'valid',
      parentFolderID: null,
      destinationLabel: 'Inbox',
      isInboxCleanup: true,
    });
  });

  it('treats dropping onto current parent or top-level onto Inbox (non-legacy) as a no-op', () => {
    expect(
      evaluateFolderNestDrop(byID('mfl_foy'), byID('mfl_inbox'), gmailFolders, accountsByID),
    ).toEqual({ status: 'noop' });
    expect(
      evaluateFolderNestDrop(byID('mfl_foy_tour'), byID('mfl_foy'), gmailFolders, accountsByID),
    ).toEqual({ status: 'noop' });
  });

  it('shows invalid drop feedback for self, descendants, other accounts, and non-Inbox system folders', () => {
    expect(
      evaluateFolderNestDrop(byID('mfl_foy'), byID('mfl_foy'), gmailFolders, accountsByID),
    ).toMatchObject({ status: 'invalid', reason: 'self' });

    expect(
      evaluateFolderNestDrop(byID('mfl_foy'), byID('mfl_foy_tour'), gmailFolders, accountsByID),
    ).toMatchObject({ status: 'invalid', reason: 'descendant' });

    expect(
      evaluateFolderNestDrop(byID('mfl_foy'), byID('mfl_other_work'), gmailFolders, accountsByID),
    ).toMatchObject({ status: 'invalid', reason: 'other-account' });

    for (const roleID of [
      'mfl_snoozed',
      'mfl_drafts',
      'mfl_sent',
      'mfl_archive',
      'mfl_spam',
      'mfl_trash',
    ]) {
      expect(
        evaluateFolderNestDrop(byID('mfl_foy'), byID(roleID), gmailFolders, accountsByID),
      ).toMatchObject({ status: 'invalid', reason: 'protected-destination' });
    }
  });
});

describe('buildFolderReparentDestinations', () => {
  const gmailAcct = accountsByID.get('mac_gmail');

  it('lists Inbox (top level) plus valid same-account custom folders A-Z, excluding self, descendants, and current parent', () => {
    const forNested = buildFolderReparentDestinations(
      byID('mfl_events_2026'),
      gmailFolders,
      gmailAcct,
    );
    expect(forNested.map((d) => d.label)).toEqual([
      'Inbox (top level)',
      'Foy Vance',
      'Foy Vance / Tour',
      'Personal',
      'TW Labs',
    ]);
    expect(forNested[0]!.parentFolderID).toBeNull();

    // Top-level custom folder excludes Inbox (top level), self, and its own descendant.
    const forTopLevel = buildFolderReparentDestinations(byID('mfl_foy'), gmailFolders, gmailAcct);
    expect(forTopLevel.map((d) => d.label)).toEqual([
      'Events',
      'Events / 2026',
      'Personal',
      'TW Labs',
    ]);
  });

  it('includes Inbox (top level) for legacy Gmail INBOX/... folders so users can clean them up', () => {
    const forLegacy = buildFolderReparentDestinations(
      byID('mfl_legacy_tw'),
      gmailFolders,
      gmailAcct,
    );
    expect(forLegacy[0]).toMatchObject({
      label: 'Inbox (top level)',
      parentFolderID: null,
      isInbox: true,
    });
    expect(forLegacy.map((d) => d.label)).toEqual([
      'Inbox (top level)',
      'Events',
      'Events / 2026',
      'Foy Vance',
      'Foy Vance / Tour',
      'Personal',
    ]);
  });

  it('excludes Inbox (top level) for INBOX.-namespace top-level folders on non-Gmail servers', () => {
    const dotFolders: MailFolder[] = [
      makeFolder({
        id: 'mfl_i',
        account_id: 'mac_imap',
        imap_name: 'INBOX',
        display_name: 'Inbox',
        delimiter: '.',
        role: 'inbox',
      }),
      makeFolder({
        id: 'mfl_v',
        account_id: 'mac_imap',
        imap_name: 'INBOX.VIP',
        display_name: 'VIP',
        delimiter: '.',
        parent_id: 'mfl_i',
      }),
      makeFolder({
        id: 'mfl_w',
        account_id: 'mac_imap',
        imap_name: 'INBOX.Work',
        display_name: 'Work',
        delimiter: '.',
        parent_id: 'mfl_i',
      }),
    ];
    const dests = buildFolderReparentDestinations(
      dotFolders[1]!,
      dotFolders,
      accountsByID.get('mac_imap'),
    );
    expect(dests.map((d) => d.label)).toEqual(['Work']);
  });

  it('filters destinations by query', () => {
    const filtered = buildFolderReparentDestinations(
      byID('mfl_events_2026'),
      gmailFolders,
      gmailAcct,
      'inbox',
    );
    expect(filtered.map((d) => d.label)).toEqual(['Inbox (top level)']);
  });

  it('allows non-selectable (\\Noselect) custom container folders as drop targets and picker destinations while excluding Gmail system containers', () => {
    const container = makeFolder({
      id: 'mfl_container',
      imap_name: 'Clients',
      display_name: 'Clients',
      selectable: false,
    });
    const gmailContainer = makeFolder({
      id: 'mfl_gmail_root',
      imap_name: '[Gmail]',
      display_name: '[Gmail]',
      selectable: false,
    });
    const withContainers = [...gmailFolders, container, gmailContainer];

    expect(
      evaluateFolderNestDrop(byID('mfl_foy'), container, withContainers, accountsByID),
    ).toEqual({
      status: 'valid',
      parentFolderID: 'mfl_container',
      destinationLabel: 'Clients',
    });
    expect(
      evaluateFolderNestDrop(byID('mfl_foy'), gmailContainer, withContainers, accountsByID),
    ).toMatchObject({ status: 'invalid', reason: 'protected-destination' });

    const dests = buildFolderReparentDestinations(byID('mfl_foy'), withContainers, gmailAcct);
    expect(dests.map((d) => d.label)).toContain('Clients');
    expect(dests.map((d) => d.label)).not.toContain('[Gmail]');
  });
});
