export interface PlaceholderAccount {
  id: string;
  name: string;
  address: string;
  color: string;
}

export interface PlaceholderFolder {
  id: string;
  accountID: string;
  name: string;
  role?: 'inbox' | 'drafts' | 'sent' | 'archive' | 'trash' | 'spam';
  unread?: number;
  total?: number;
  children?: PlaceholderFolder[];
}

export interface PlaceholderMessage {
  id: string;
  accountID: string;
  folderID: string;
  folderName: string;
  fromName: string;
  fromAddress: string;
  to: string[];
  subject: string;
  snippet: string;
  dateLabel: string;
  fullDate: string;
  unread: boolean;
  flagged: boolean;
  attachments?: { name: string; size: string }[];
  body: string[];
}

export type UnifiedViewID = 'all-inboxes' | 'flagged' | 'drafts' | 'sent' | 'all-mail';

export const placeholderAccount: PlaceholderAccount = {
  id: 'placeholder-personal',
  name: 'Personal',
  address: 'alex@example.com',
  color: 'var(--accent)',
};

export const placeholderFolders: PlaceholderFolder[] = [
  { id: 'folder-inbox', accountID: placeholderAccount.id, name: 'Inbox', role: 'inbox', unread: 2 },
  { id: 'folder-drafts', accountID: placeholderAccount.id, name: 'Drafts', role: 'drafts', total: 1 },
  { id: 'folder-sent', accountID: placeholderAccount.id, name: 'Sent', role: 'sent' },
  { id: 'folder-archive', accountID: placeholderAccount.id, name: 'Archive', role: 'archive' },
  {
    id: 'folder-projects',
    accountID: placeholderAccount.id,
    name: 'Projects',
    children: [
      { id: 'folder-projects-outpost', accountID: placeholderAccount.id, name: 'Outpost', unread: 1 },
    ],
  },
  { id: 'folder-trash', accountID: placeholderAccount.id, name: 'Trash', role: 'trash' },
  { id: 'folder-spam', accountID: placeholderAccount.id, name: 'Spam', role: 'spam' },
];

export const placeholderMessages: PlaceholderMessage[] = [
  {
    id: 'sample-1',
    accountID: placeholderAccount.id,
    folderID: 'folder-inbox',
    folderName: 'Inbox',
    fromName: 'Samira Chen',
    fromAddress: 'samira@studio.example',
    to: ['alex@example.com'],
    subject: 'Weekend cabin checklist & arrival times',
    snippet: 'Sharing the grocery split and keybox code ahead of Friday evening.',
    dateLabel: '10:42 AM',
    fullDate: 'Today, 10:42 AM',
    unread: true,
    flagged: true,
    attachments: [{ name: 'cabin-packing-list.pdf', size: '184 KB' }],
    body: [
      'Hi Alex,',
      'We are all set for Friday evening. The host confirmed check-in opens at 4:00 PM and the driveway has room for two cars.',
      'I attached the shared packing and grocery checklist. Let me know if you want to swap anything on the dinner list before Thursday afternoon.',
      'Best,\nSamira',
    ],
  },
  {
    id: 'sample-2',
    accountID: placeholderAccount.id,
    folderID: 'folder-inbox',
    folderName: 'Inbox',
    fromName: 'Northwind Billing',
    fromAddress: 'billing@northwind.example',
    to: ['alex@example.com'],
    subject: 'Your November domain renewal receipt',
    snippet: 'Renewal confirmed for example.com through November 2027.',
    dateLabel: 'Yesterday',
    fullDate: 'Yesterday, 6:18 PM',
    unread: true,
    flagged: false,
    body: [
      'Hello,',
      'This message confirms that your automatic renewal for example.com succeeded.',
      'No further action is needed. Your receipt is archived in your account portal for your records.',
    ],
  },
  {
    id: 'sample-3',
    accountID: placeholderAccount.id,
    folderID: 'folder-inbox',
    folderName: 'Inbox',
    fromName: 'Devon Ortiz',
    fromAddress: 'devon@workshop.example',
    to: ['alex@example.com'],
    subject: 'Re: Notes on the workshop layout',
    snippet: 'Moving the workbench to the east wall freed up enough light for the desk.',
    dateLabel: 'Nov 28',
    fullDate: 'Nov 28, 2:05 PM',
    unread: false,
    flagged: false,
    body: [
      'Thanks for sending over the measurements.',
      'Moving the workbench to the east wall freed up enough natural light for the drafting desk and keeps the walkways clear.',
      'I will send photos once the shelving brackets are mounted.',
    ],
  },
  {
    id: 'sample-4',
    accountID: placeholderAccount.id,
    folderID: 'folder-projects-outpost',
    folderName: 'Projects / Outpost',
    fromName: 'Design Review',
    fromAddress: 'review@outpost.example',
    to: ['alex@example.com'],
    subject: 'Email reading pane spacing feedback',
    snippet: 'Right Split keeps the list scannable while leaving comfortable line lengths in the reader.',
    dateLabel: 'Nov 26',
    fullDate: 'Nov 26, 9:15 AM',
    unread: true,
    flagged: true,
    body: [
      'Here are the layout notes from the review:',
      'Right Split keeps the message list scannable alongside the reading pane on desktop screens, and stacks cleanly into list-then-message below 768 px.',
      'Once your Mail Account is connected in Settings -> Mail, real folders and messages will replace these sample items.',
    ],
  },
  {
    id: 'sample-5',
    accountID: placeholderAccount.id,
    folderID: 'folder-drafts',
    folderName: 'Drafts',
    fromName: 'Alex (Draft)',
    fromAddress: 'alex@example.com',
    to: ['samira@studio.example'],
    subject: 'Re: Weekend cabin checklist & arrival times',
    snippet: 'Count me in for Saturday breakfast and bringing coffee beans.',
    dateLabel: 'Nov 25',
    fullDate: 'Nov 25, 4:30 PM',
    unread: false,
    flagged: false,
    body: [
      'Count me in for Saturday breakfast and bringing coffee beans.',
    ],
  },
  {
    id: 'sample-6',
    accountID: placeholderAccount.id,
    folderID: 'folder-sent',
    folderName: 'Sent',
    fromName: 'Alex',
    fromAddress: 'alex@example.com',
    to: ['devon@workshop.example'],
    subject: 'Notes on the workshop layout',
    snippet: 'Attached the rough dimensions from last weekend.',
    dateLabel: 'Nov 24',
    fullDate: 'Nov 24, 11:20 AM',
    unread: false,
    flagged: false,
    body: [
      'Hi Devon,',
      'Here are the rough dimensions from last weekend. Let me know how the east wall looks once you tape it out.',
    ],
  },
];
