import {
  CalendarDays,
  ContactRound,
  FolderOpen,
  Mail,
  NotebookPen,
  SquareCheckBig,
} from 'lucide-react';
import type { ShortcutActionId } from '../shortcuts/registry';

export const pillars = [
  {
    path: '/mail',
    title: 'Mail',
    icon: Mail,
    section: 'Inbox',
    action: 'nav.email',
    empty: 'No Mail Accounts yet',
    description: 'Your inboxes will appear here when Mail is available.',
  },
  {
    path: '/calendar',
    title: 'Calendar',
    icon: CalendarDays,
    section: 'My calendars',
    action: 'nav.calendar',
    empty: 'No calendars yet',
    description: 'Your calendars and upcoming events will appear here when Calendar is available.',
  },
  {
    path: '/contacts',
    title: 'Contacts',
    icon: ContactRound,
    section: 'All contacts',
    action: 'nav.contacts',
    empty: 'No contacts yet',
    description: 'Your Address Books will appear here when Contacts is available.',
  },
  {
    path: '/tasks',
    title: 'Tasks',
    icon: SquareCheckBig,
    section: 'Board',
    action: 'nav.tasks',
    empty: 'No tasks yet',
    description: 'Your Board and task views will appear here.',
  },
  {
    path: '/drive',
    title: 'Drive',
    icon: FolderOpen,
    section: 'My files',
    action: 'nav.drive',
    empty: 'No files yet',
    description: 'Your files and folders will appear here when Drive is available.',
  },
  {
    path: '/notes',
    title: 'Notes',
    icon: NotebookPen,
    section: 'All notes',
    action: 'nav.notes',
    empty: 'No notes yet',
    description: 'Your Note Folders will appear here when Notes is available.',
  },
] as const satisfies readonly {
  path: string;
  title: string;
  icon: typeof Mail;
  section: string;
  action: ShortcutActionId;
  empty: string;
  description: string;
}[];

export type Pillar = (typeof pillars)[number];
