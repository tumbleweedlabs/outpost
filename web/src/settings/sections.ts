import { Bell, CalendarSync, HardDrive, Keyboard, Mail, NotebookPen, Shield, UserRound, type LucideIcon } from 'lucide-react';

/*
 * The User Settings sections, in the order the section list shows them, and
 * the controls inside them that Ctrl+K can find. A control's `hash` is the id
 * of the element it lands on; the settings layout scrolls to it and focuses it.
 */

export type SettingsPath =
  | '/settings/profile'
  | '/settings/security'
  | '/settings/mail'
  | '/settings/calendar-contacts'
  | '/settings/notes'
  | '/settings/notifications'
  | '/settings/storage'
  | '/settings/shortcuts';

export interface SettingsSection {
  id: string;
  label: string;
  /** The page title, when it says more than the list label. */
  title?: string;
  icon: LucideIcon;
  to: SettingsPath;
  keywords: string[];
}

export interface SettingsControl {
  id: string;
  label: string;
  section: string;
  hash: string;
  keywords: string[];
}

export const settingsGroups: { label: string; sections: SettingsSection[] }[] = [
  {
    label: 'Account',
    sections: [
      { id: 'profile', label: 'Profile & Appearance', icon: UserRound, to: '/settings/profile', keywords: ['name', 'theme', 'dark mode', 'colors'] },
      { id: 'security', label: 'Security', icon: Shield, to: '/settings/security', keywords: ['password', 'sessions', 'two-step', '2fa', 'activity'] },
    ],
  },
  {
    label: 'Apps',
    sections: [
      { id: 'mail', label: 'Mail', icon: Mail, to: '/settings/mail', keywords: ['email', 'accounts', 'imap', 'smtp'] },
      { id: 'calendar-contacts', label: 'Calendar & Contacts', title: 'Calendar & contacts accounts', icon: CalendarSync,
        to: '/settings/calendar-contacts', keywords: ['sync', 'dav', 'caldav', 'carddav', 'google', 'icloud'] },
      { id: 'notes', label: 'Notes', icon: NotebookPen, to: '/settings/notes', keywords: ['note folders', 'attachments'] },
    ],
  },
  {
    label: 'General',
    sections: [
      { id: 'notifications', label: 'Notifications', icon: Bell, to: '/settings/notifications', keywords: ['reminders', 'alerts', 'badge'] },
      { id: 'storage', label: 'Storage', icon: HardDrive, to: '/settings/storage', keywords: ['space', 'quota', 'usage', 'disk'] },
      { id: 'shortcuts', label: 'Keyboard shortcuts', icon: Keyboard, to: '/settings/shortcuts', keywords: ['keys', 'hotkeys', 'keybindings'] },
    ],
  },
];

export const settingsSections = settingsGroups.flatMap((group) => group.sections);

export const settingsControls: SettingsControl[] = [
  { id: 'appearance', label: 'Appearance', section: 'profile', hash: 'appearance', keywords: ['theme', 'dark mode', 'light mode', 'palette', 'color mode'] },
  { id: 'change-password', label: 'Change password', section: 'security', hash: 'change-password', keywords: ['password'] },
  { id: 'two-factor', label: 'Two-step verification', section: 'security', hash: 'two-factor', keywords: ['2fa', 'two-factor', 'totp', 'authenticator', 'recovery codes', 'two-step'] },
  { id: 'sessions', label: 'Signed-in devices', section: 'security', hash: 'sessions', keywords: ['sessions', 'sign out', 'devices'] },
  { id: 'app-passwords', label: 'App passwords', section: 'security', hash: 'app-passwords', keywords: ['app password', 'dav password'] },
  { id: 'add-mail-account', label: 'Add a mail account', section: 'mail', hash: 'add-mail-account', keywords: ['imap', 'smtp', 'gmail', 'outlook', 'pop3'] },
  { id: 'undo-send', label: 'Undo send', section: 'mail', hash: 'undo-send', keywords: ['undo send', 'send delay', 'unsend'] },
  { id: 'remote-images', label: 'Senders whose images always load', section: 'mail', hash: 'remote-images', keywords: ['images', 'remote content', 'pictures'] },
  { id: 'dav-address', label: 'Use on other devices', section: 'calendar-contacts', hash: 'dav-address', keywords: ['caldav', 'carddav', 'dav', 'server address', 'iphone', 'thunderbird'] },
  { id: 'calendar-subscription', label: 'Subscribe to a calendar', section: 'calendar-contacts', hash: 'calendar-subscription', keywords: ['ics', 'ical', 'webcal', 'feed', 'subscription'] },
  { id: 'calendar-reminders', label: 'Calendar reminders', section: 'notifications', hash: 'calendar-reminders', keywords: ['reminders', 'desktop notifications'] },
  { id: 'mail-notifications', label: 'Mail notifications', section: 'notifications', hash: 'mail-notifications', keywords: ['new mail', 'unread badge', 'tab title'] },
];

export function settingsSection(id: string) {
  return settingsSections.find((section) => section.id === id);
}

/** Lowercased text Ctrl+K matches a settings entry against. */
export function settingsSearchText(entry: { label: string; keywords: string[] }) {
  return [entry.label, ...entry.keywords].join(' ').toLowerCase();
}

export const settingsHashes = new Set(settingsControls.map((control) => control.hash));
