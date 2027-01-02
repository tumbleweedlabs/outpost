import { fireEvent, render, screen } from '@testing-library/react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '@/theme';
import type { components } from '@outpost/api-client';

import { EmailDrawerContent } from './EmailDrawerContent';
import {
  buildFolderReparentDestinations,
  buildMailFolderTree,
  mailFolderAncestorIds,
  mailFolderPickerPath,
  type MailFolderResource,
  type MailSelection,
} from './mail-queries';

function makeFolder(overrides: Partial<MailFolderResource> = {}): MailFolderResource {
  return {
    id: 'mfl_custom',
    account_id: 'mac_1',
    delimiter: '/',
    display_name: 'Projects',
    imap_name: 'Projects',
    selectable: true,
    total_count: 0,
    unread_count: 0,
    ...overrides,
  };
}

function makeAccount(
  overrides: Partial<components['schemas']['MailAccountResource']> = {},
): components['schemas']['MailAccountResource'] {
  return {
    id: 'mac_1',
    name: 'Personal',
    email: 'maya@gmail.example',
    color: '#2563EB',
    provider: 'gmail',
    protocol: 'imap',
    auth_kind: 'oauth',
    state: 'ready',
    last_error: '',
    include_in_all_inboxes: true,
    has_pinned_cert: false,
    has_smtp: true,
    imap_host: 'imap.gmail.com',
    imap_port: 993,
    imap_security: 'tls',
    imap_username: 'maya@gmail.example',
    local_copy_window: '90d',
    plain_text_default: false,
    saves_sent_mail: false,
    search_all_mail: false,
    smtp_max_message_bytes: 25_000_000,
    etag: '"acc-1"',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-12-19T00:00:00Z',
    ...overrides,
  };
}

describe('buildMailFolderTree & mailFolderAncestorIds', () => {
  const gmailStyleFolders: MailFolderResource[] = [
    makeFolder({
      id: 'mfl_trash',
      imap_name: '[Gmail]/Trash',
      display_name: 'Trash',
      role: 'trash',
      parent_id: 'mfl_gmail',
    }),
    makeFolder({
      id: 'mfl_gmail',
      imap_name: '[Gmail]',
      display_name: '[Gmail]',
      selectable: false,
    }),
    makeFolder({
      id: 'mfl_sent',
      imap_name: '[Gmail]/Sent Mail',
      display_name: 'Sent Mail',
      role: 'sent',
      parent_id: 'mfl_gmail',
    }),
    makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'INBOX', role: 'inbox' }),
    makeFolder({
      id: 'mfl_drafts',
      imap_name: '[Gmail]/Drafts',
      display_name: 'Drafts',
      role: 'drafts',
      parent_id: 'mfl_gmail',
    }),
    makeFolder({
      id: 'mfl_archive',
      imap_name: '[Gmail]/All Mail',
      display_name: 'All Mail',
      role: 'archive',
      parent_id: 'mfl_gmail',
    }),
    makeFolder({
      id: 'mfl_spam',
      imap_name: '[Gmail]/Spam',
      display_name: 'Spam',
      role: 'spam',
      parent_id: 'mfl_gmail',
    }),
    makeFolder({
      id: 'mfl_snoozed',
      imap_name: 'Snoozed',
      display_name: 'Snoozed',
      role: 'snoozed',
    }),
    makeFolder({ id: 'mfl_projects', imap_name: 'Projects', display_name: 'Projects' }),
    makeFolder({ id: 'mfl_events', imap_name: 'Events', display_name: 'Events' }),
    makeFolder({
      id: 'mfl_events_2026',
      imap_name: 'Events/2026',
      display_name: '2026',
      parent_id: 'mfl_events',
    }),
    makeFolder({
      id: 'mfl_events_2025',
      imap_name: 'Events/2025',
      display_name: '2025',
      parent_id: 'mfl_events',
    }),
    makeFolder({ id: 'mfl_bills', imap_name: 'bills', display_name: 'bills' }),
  ];

  it('nests top-level custom folders visually under Inbox sorted A-Z while keeping role folders at root', () => {
    const tree = buildMailFolderTree(gmailStyleFolders);
    expect(tree.map((node) => node.folder.role)).toEqual([
      'inbox',
      'snoozed',
      'drafts',
      'sent',
      'archive',
      'spam',
      'trash',
    ]);

    const inboxNode = tree[0]!;
    expect(inboxNode.children.map((node) => node.folder.display_name)).toEqual([
      'bills',
      'Events',
      'Projects',
    ]);
    const eventsNode = inboxNode.children.find((node) => node.folder.id === 'mfl_events');
    expect(eventsNode?.children.map((node) => node.folder.display_name)).toEqual(['2025', '2026']);
  });

  it('returns Inbox and intermediate parents for custom folders and never expands Inbox for lifted roles', () => {
    expect([...mailFolderAncestorIds(gmailStyleFolders, 'mfl_events')]).toEqual(['mfl_inbox']);
    expect([...mailFolderAncestorIds(gmailStyleFolders, 'mfl_events_2026')]).toEqual([
      'mfl_events',
      'mfl_inbox',
    ]);

    for (const roleId of [
      'mfl_inbox',
      'mfl_snoozed',
      'mfl_drafts',
      'mfl_sent',
      'mfl_archive',
      'mfl_spam',
      'mfl_trash',
    ]) {
      expect([...mailFolderAncestorIds(gmailStyleFolders, roleId)]).toEqual([]);
    }

    // INBOX.-namespace lifted role folders and their custom subfolders never expand Inbox.
    const inboxNamespace: MailFolderResource[] = [
      makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
      makeFolder({
        id: 'mfl_archive',
        imap_name: 'INBOX.Archive',
        display_name: 'Archive',
        role: 'archive',
        parent_id: 'mfl_inbox',
      }),
      makeFolder({
        id: 'mfl_archive_2025',
        imap_name: 'INBOX.Archive.2025',
        display_name: '2025',
        parent_id: 'mfl_archive',
      }),
      makeFolder({
        id: 'mfl_vip',
        imap_name: 'INBOX.VIP',
        display_name: 'VIP',
        parent_id: 'mfl_inbox',
      }),
      makeFolder({ id: 'mfl_events', imap_name: 'Events', display_name: 'Events' }),
    ];
    const mixedTree = buildMailFolderTree(inboxNamespace);
    expect(mixedTree.map((n) => n.folder.id)).toEqual(['mfl_inbox', 'mfl_archive']);
    expect(mixedTree[0]!.children.map((n) => n.folder.display_name)).toEqual(['Events', 'VIP']);
    expect([...mailFolderAncestorIds(inboxNamespace, 'mfl_archive')]).toEqual([]);
    expect([...mailFolderAncestorIds(inboxNamespace, 'mfl_archive_2025')]).toEqual(['mfl_archive']);
    expect(mailFolderAncestorIds(inboxNamespace, 'mfl_archive_2025').has('mfl_inbox')).toBe(false);
  });

  it('keeps Move picker paths clean as Parent / Child and never prefixes Inbox /', () => {
    const folders: MailFolderResource[] = [
      makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'INBOX', role: 'inbox' }),
      makeFolder({ id: 'mfl_events', imap_name: 'Events', display_name: 'Events' }),
      makeFolder({
        id: 'mfl_events_2026',
        imap_name: 'Events/2026',
        display_name: '2026',
        parent_id: 'mfl_events',
      }),
      makeFolder({
        id: 'mfl_vip',
        imap_name: 'INBOX.VIP',
        display_name: 'VIP',
        delimiter: '.',
        parent_id: 'mfl_inbox',
      }),
      makeFolder({
        id: 'mfl_vip_urgent',
        imap_name: 'INBOX.VIP.Urgent',
        display_name: 'Urgent',
        delimiter: '.',
        parent_id: 'mfl_vip',
      }),
    ];
    const byId = new Map(folders.map((f) => [f.id, f]));
    expect(mailFolderPickerPath(folders[0]!, byId)).toBe('Inbox');
    expect(mailFolderPickerPath(folders[1]!, byId)).toBe('Events');
    expect(mailFolderPickerPath(folders[2]!, byId)).toBe('Events / 2026');
    expect(mailFolderPickerPath(folders[3]!, byId)).toBe('VIP');
    expect(mailFolderPickerPath(folders[4]!, byId)).toBe('VIP / Urgent');
  });

  it('falls back to root without Inbox, stays account-scoped, and terminates on cyclic parents', () => {
    const withoutInbox: MailFolderResource[] = [
      makeFolder({ id: 'mfl_sent', imap_name: 'Sent', display_name: 'Sent', role: 'sent' }),
      makeFolder({ id: 'mfl_zeta', imap_name: 'Zeta', display_name: 'Zeta' }),
      makeFolder({ id: 'mfl_alpha', imap_name: 'Alpha', display_name: 'Alpha' }),
    ];
    expect(buildMailFolderTree(withoutInbox).map((n) => n.folder.display_name)).toEqual([
      'Sent',
      'Alpha',
      'Zeta',
    ]);
    expect([...mailFolderAncestorIds(withoutInbox, 'mfl_alpha')]).toEqual([]);

    const multiAccount: MailFolderResource[] = [
      makeFolder({ id: 'mfl_inbox_a', account_id: 'mac_a', display_name: 'Inbox', role: 'inbox' }),
      makeFolder({ id: 'mfl_inbox_b', account_id: 'mac_b', display_name: 'Inbox', role: 'inbox' }),
      makeFolder({ id: 'mfl_custom_b', account_id: 'mac_b', display_name: 'Clients' }),
    ];
    expect([...mailFolderAncestorIds(multiAccount, 'mfl_custom_b')]).toEqual(['mfl_inbox_b']);

    const cyclic: MailFolderResource[] = [
      makeFolder({ id: 'mfl_a', display_name: 'A', parent_id: 'mfl_b' }),
      makeFolder({ id: 'mfl_b', display_name: 'B', parent_id: 'mfl_a' }),
    ];
    expect([...mailFolderAncestorIds(cyclic, 'mfl_a')]).toEqual(['mfl_b', 'mfl_a']);
    const cyclicById = new Map(cyclic.map((f) => [f.id, f]));
    expect(mailFolderPickerPath(cyclic[0]!, cyclicById)).toBe('B / A');
  });
});

describe('EmailDrawerContent unified custom folder hierarchy', () => {
  const account = makeAccount();
  const folders: MailFolderResource[] = [
    makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'INBOX', role: 'inbox' }),
    makeFolder({
      id: 'mfl_snoozed',
      imap_name: 'INBOX.Snoozed',
      display_name: 'Snoozed',
      role: 'snoozed',
      parent_id: 'mfl_inbox',
    }),
    makeFolder({
      id: 'mfl_drafts',
      imap_name: 'INBOX.Drafts',
      display_name: 'Drafts',
      role: 'drafts',
      parent_id: 'mfl_inbox',
    }),
    makeFolder({
      id: 'mfl_sent',
      imap_name: 'INBOX.Sent',
      display_name: 'Sent',
      role: 'sent',
      parent_id: 'mfl_inbox',
    }),
    makeFolder({
      id: 'mfl_archive',
      imap_name: 'INBOX.Archive',
      display_name: 'Archive',
      role: 'archive',
      parent_id: 'mfl_inbox',
    }),
    makeFolder({
      id: 'mfl_spam',
      imap_name: 'INBOX.Spam',
      display_name: 'Spam',
      role: 'spam',
      parent_id: 'mfl_inbox',
    }),
    makeFolder({
      id: 'mfl_trash',
      imap_name: 'INBOX.Trash',
      display_name: 'Trash',
      role: 'trash',
      parent_id: 'mfl_inbox',
    }),
    makeFolder({ id: 'mfl_events', imap_name: 'Events', display_name: 'Events' }),
    makeFolder({
      id: 'mfl_events_2026',
      imap_name: 'Events/2026',
      display_name: '2026',
      parent_id: 'mfl_events',
    }),
  ];

  function renderDrawer(selection: MailSelection) {
    return (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 0, right: 0, bottom: 0, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <EmailDrawerContent
            selection={selection}
            accounts={[account]}
            folders={folders}
            views={[]}
            hiddenViews={[]}
            grouping
            badgeMode="count"
            followUpsDueCount={0}
            snoozedCount={0}
            scheduledCount={0}
            draftsCount={0}
            serverOutboxCount={0}
            waitingToSendCount={0}
            isOffline={false}
            onSelect={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>
    );
  }

  it('starts Inbox collapsed by default, expands on chevron tap, never expands on lifted roles, and auto-expands ancestors for nested custom folders', async () => {
    const view = await render(renderDrawer({ kind: 'unified', id: 'all_inboxes' }));

    // Expand the account to view its folder tree.
    await fireEvent.press(screen.getByTestId('email-drawer-account-toggle-mac_1'));

    // Built-in role folders are visible at root; Inbox starts collapsed so custom folders are hidden.
    expect(screen.getByTestId('email-drawer-folder-mfl_inbox')).toBeTruthy();
    expect(screen.getByTestId('email-drawer-folder-mfl_sent')).toBeTruthy();
    expect(screen.getByTestId('email-drawer-folder-mfl_trash')).toBeTruthy();
    expect(screen.getByTestId('email-drawer-folder-expand-mfl_inbox')).toBeTruthy();
    expect(screen.queryByTestId('email-drawer-folder-mfl_events')).toBeNull();
    expect(screen.queryByTestId('email-drawer-folder-mfl_events_2026')).toBeNull();

    // Selecting lifted role folders never expands Inbox.
    for (const roleId of [
      'mfl_snoozed',
      'mfl_drafts',
      'mfl_sent',
      'mfl_archive',
      'mfl_spam',
      'mfl_trash',
    ]) {
      await view.rerender(renderDrawer({ kind: 'folder', id: roleId }));
      expect(screen.queryByTestId('email-drawer-folder-mfl_events')).toBeNull();
    }

    // Pressing Inbox's chevron reveals top-level custom folders while keeping subfolders collapsed.
    await fireEvent.press(screen.getByTestId('email-drawer-folder-expand-mfl_inbox'));
    expect(screen.getByTestId('email-drawer-folder-mfl_events')).toBeTruthy();
    expect(screen.queryByTestId('email-drawer-folder-mfl_events_2026')).toBeNull();

    // Collapsing Inbox manually hides custom folders again.
    await fireEvent.press(screen.getByTestId('email-drawer-folder-expand-mfl_inbox'));
    expect(screen.queryByTestId('email-drawer-folder-mfl_events')).toBeNull();

    // Navigating directly to a nested custom folder auto-expands Inbox and intermediate parents.
    await view.rerender(renderDrawer({ kind: 'folder', id: 'mfl_events_2026' }));
    expect(screen.getByTestId('email-drawer-folder-mfl_events')).toBeTruthy();
    expect(screen.getByTestId('email-drawer-folder-mfl_events_2026')).toBeTruthy();

    await view.unmount();
  });

  it('opens Move to folder… destination sheet for custom folders (via menu or long-press) and calls onMoveFolder', async () => {
    const onMoveFolder = jest.fn(async () => undefined);
    const gmailAccount = makeAccount({
      id: 'mac_1',
      provider: 'gmail',
      imap_host: 'imap.gmail.com',
    });
    const moveFolders: MailFolderResource[] = [
      makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'INBOX', role: 'inbox' }),
      makeFolder({
        id: 'mfl_trash',
        imap_name: '[Gmail]/Trash',
        display_name: 'Trash',
        role: 'trash',
      }),
      makeFolder({ id: 'mfl_personal', imap_name: 'Personal', display_name: 'Personal' }),
      makeFolder({ id: 'mfl_foy', imap_name: 'Foy Vance', display_name: 'Foy Vance' }),
      makeFolder({
        id: 'mfl_foy_tour',
        imap_name: 'Foy Vance/Tour',
        display_name: 'Tour',
        parent_id: 'mfl_foy',
      }),
      makeFolder({
        id: 'mfl_legacy_tw',
        imap_name: 'INBOX/TW Labs',
        display_name: 'TW Labs',
        parent_id: 'mfl_inbox',
      }),
    ];

    const view = await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 0, right: 0, bottom: 0, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <EmailDrawerContent
            selection={{ kind: 'unified', id: 'all_inboxes' }}
            accounts={[gmailAccount]}
            folders={moveFolders}
            views={[]}
            hiddenViews={[]}
            grouping
            badgeMode="count"
            followUpsDueCount={0}
            snoozedCount={0}
            scheduledCount={0}
            draftsCount={0}
            serverOutboxCount={0}
            waitingToSendCount={0}
            isOffline={false}
            onSelect={jest.fn()}
            onMoveFolder={onMoveFolder}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('email-drawer-account-toggle-mac_1'));
    await fireEvent.press(screen.getByTestId('email-drawer-folder-expand-mfl_inbox'));

    // Protected Inbox menu does not offer Move to folder…
    await fireEvent.press(screen.getByTestId('email-drawer-folder-menu-mfl_inbox'));
    expect(screen.queryByTestId('email-folder-action-move')).toBeNull();
    await fireEvent.press(screen.getByLabelText('Close folder actions'));

    // Custom folder menu offers Move to folder… and nests Foy Vance inside Personal (excluding self & Tour).
    await fireEvent.press(screen.getByTestId('email-drawer-folder-menu-mfl_foy'));
    await fireEvent.press(screen.getByTestId('email-folder-action-move'));
    expect(screen.getByTestId('email-folder-move-sheet')).toBeTruthy();
    expect(screen.queryByTestId('email-folder-move-dest-inbox')).toBeNull();
    expect(screen.queryByTestId('email-folder-move-dest-mfl_foy')).toBeNull();
    expect(screen.queryByTestId('email-folder-move-dest-mfl_foy_tour')).toBeNull();
    expect(screen.queryByTestId('email-folder-move-dest-mfl_trash')).toBeNull();
    await fireEvent.press(screen.getByTestId('email-folder-move-dest-mfl_personal'));
    expect(onMoveFolder).toHaveBeenCalledWith('mfl_foy', 'mfl_personal');

    // Legacy Gmail INBOX/TW Labs opened via long-press includes Inbox (top level) and sends null.
    await fireEvent(screen.getByTestId('email-drawer-folder-mfl_legacy_tw'), 'longPress');
    await fireEvent.press(screen.getByTestId('email-folder-action-move'));
    expect(screen.getByTestId('email-folder-move-dest-inbox')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-folder-move-dest-inbox'));
    expect(onMoveFolder).toHaveBeenCalledWith('mfl_legacy_tw', null);

    // Inline error stays visible when onMoveFolder rejects (e.g. sibling collision).
    onMoveFolder.mockRejectedValueOnce(new Error('A folder with that name already exists.'));
    await fireEvent.press(screen.getByTestId('email-drawer-folder-menu-mfl_foy'));
    await fireEvent.press(screen.getByTestId('email-folder-action-move'));
    await fireEvent.press(screen.getByTestId('email-folder-move-dest-mfl_personal'));
    expect(screen.getByTestId('email-folder-move-error')).toHaveTextContent(
      'A folder with that name already exists.',
    );

    await view.unmount();
  });
});

describe('buildFolderReparentDestinations', () => {
  const gmailAccount = makeAccount({ id: 'mac_1', provider: 'gmail', imap_host: 'imap.gmail.com' });
  const imapAccount = makeAccount({
    id: 'mac_2',
    provider: 'fastmail',
    imap_host: 'imap.fastmail.com',
  });

  it('excludes self, descendants, current parent, other accounts, and non-Inbox roles while keeping Inbox (top level) for nested and legacy Gmail folders', () => {
    const folders: MailFolderResource[] = [
      makeFolder({ id: 'mfl_inbox', imap_name: 'INBOX', display_name: 'Inbox', role: 'inbox' }),
      makeFolder({
        id: 'mfl_sent',
        imap_name: '[Gmail]/Sent Mail',
        display_name: 'Sent',
        role: 'sent',
      }),
      makeFolder({ id: 'mfl_events', imap_name: 'Events', display_name: 'Events' }),
      makeFolder({
        id: 'mfl_events_2026',
        imap_name: 'Events/2026',
        display_name: '2026',
        parent_id: 'mfl_events',
      }),
      makeFolder({ id: 'mfl_personal', imap_name: 'Personal', display_name: 'Personal' }),
      makeFolder({
        id: 'mfl_legacy_tw',
        imap_name: 'INBOX/TW Labs',
        display_name: 'TW Labs',
        parent_id: 'mfl_inbox',
      }),
      makeFolder({
        id: 'mfl_other_acct',
        account_id: 'mac_2',
        imap_name: 'Other',
        display_name: 'Other',
      }),
    ];

    // Nested folder includes Inbox (top level) and excludes current parent (Events) and self.
    expect(
      buildFolderReparentDestinations(folders[3]!, folders, gmailAccount).map((d) => d.label),
    ).toEqual(['Inbox (top level)', 'Personal', 'TW Labs']);

    // Legacy Gmail INBOX/TW Labs includes Inbox (top level) for cleanup.
    expect(
      buildFolderReparentDestinations(folders[5]!, folders, gmailAccount).map((d) => d.label),
    ).toEqual(['Inbox (top level)', 'Events', 'Events / 2026', 'Personal']);

    // Top-level folder excludes Inbox (top level), self, and its descendant Events / 2026.
    expect(
      buildFolderReparentDestinations(folders[2]!, folders, gmailAccount).map((d) => d.label),
    ).toEqual(['Personal', 'TW Labs']);

    // Non-Gmail INBOX.-namespace top-level folder excludes Inbox (top level).
    const dotFolders: MailFolderResource[] = [
      makeFolder({
        id: 'mfl_i2',
        account_id: 'mac_2',
        imap_name: 'INBOX',
        display_name: 'Inbox',
        delimiter: '.',
        role: 'inbox',
      }),
      makeFolder({
        id: 'mfl_v2',
        account_id: 'mac_2',
        imap_name: 'INBOX.VIP',
        display_name: 'VIP',
        delimiter: '.',
        parent_id: 'mfl_i2',
      }),
      makeFolder({
        id: 'mfl_w2',
        account_id: 'mac_2',
        imap_name: 'INBOX.Work',
        display_name: 'Work',
        delimiter: '.',
        parent_id: 'mfl_i2',
      }),
    ];
    expect(
      buildFolderReparentDestinations(dotFolders[1]!, dotFolders, imapAccount).map((d) => d.label),
    ).toEqual(['Work']);

    // Non-selectable (\Noselect) custom containers are valid destinations while [Gmail] stays excluded.
    const withContainers: MailFolderResource[] = [
      ...folders,
      makeFolder({
        id: 'mfl_container',
        imap_name: 'Clients',
        display_name: 'Clients',
        selectable: false,
      }),
      makeFolder({
        id: 'mfl_gmail_root',
        imap_name: '[Gmail]',
        display_name: '[Gmail]',
        selectable: false,
      }),
    ];
    const destLabels = buildFolderReparentDestinations(
      folders[2]!,
      withContainers,
      gmailAccount,
    ).map((d) => d.label);
    expect(destLabels).toContain('Clients');
    expect(destLabels).not.toContain('[Gmail]');
  });
});
