import { formatShortDate, toDayKey, todayKey, type DateTimePrefsInput } from '../lib/date-time';
import type { RecentItem } from '../shell/recent-items';
import type { TaskLinkKind, WorkspaceSearchResults } from './api/types';

export type LinkKindFilter = 'all' | TaskLinkKind;

export interface LinkCandidate {
  kind: TaskLinkKind;
  targetID: string;
  title: string;
  subtitle?: string;
  taskRef?: string;
  recurrenceID?: string;
  date?: string;
}

export interface LinkCandidateGroup {
  kind: TaskLinkKind;
  label: string;
  items: LinkCandidate[];
}

export const LINK_KIND_FILTERS: readonly { value: LinkKindFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'note', label: 'Notes' },
  { value: 'file', label: 'Drive' },
  { value: 'event', label: 'Calendar' },
  { value: 'email', label: 'Email' },
  { value: 'contact', label: 'Contacts' },
  { value: 'task', label: 'Tasks' },
];

export const ALL_LINK_KINDS: readonly TaskLinkKind[] = [
  'note',
  'file',
  'event',
  'email',
  'contact',
  'task',
];

export const KIND_GROUP_LABELS: Record<TaskLinkKind, string> = {
  email: 'Email',
  event: 'Calendar',
  note: 'Notes',
  file: 'Drive',
  contact: 'Contacts',
  task: 'Tasks',
};

export function linkKey(kind: TaskLinkKind, targetID: string): string {
  return `${kind}:${targetID}`;
}

export function mapSearchResultsToLinkCandidates(
  results: WorkspaceSearchResults,
  options: {
    excludeTaskID?: string;
    linkedKeys?: ReadonlySet<string>;
    filterKind?: LinkKindFilter;
    timezone?: string;
    dateTimePrefs?: DateTimePrefsInput;
  } = {},
): LinkCandidateGroup[] {
  const { excludeTaskID, linkedKeys, filterKind = 'all', timezone, dateTimePrefs } = options;
  const allow = (kind: TaskLinkKind, id: string) => {
    if (filterKind !== 'all' && filterKind !== kind) return false;
    if (kind === 'task' && excludeTaskID && id === excludeTaskID) return false;
    if (linkedKeys?.has(linkKey(kind, id))) return false;
    return true;
  };

  const groups: LinkCandidateGroup[] = [];

  const notes: LinkCandidate[] = [];
  for (const hit of results.notes ?? []) {
    if (!allow('note', hit.id)) continue;
    notes.push({
      kind: 'note',
      targetID: hit.id,
      title: hit.title || 'Untitled note',
      subtitle: hit.path || undefined,
    });
  }
  if (notes.length > 0) groups.push({ kind: 'note', label: KIND_GROUP_LABELS.note, items: notes });

  const files: LinkCandidate[] = [];
  for (const hit of results.drive ?? []) {
    if (hit.kind !== 'file' || hit.in_trash) continue;
    if (!allow('file', hit.id)) continue;
    files.push({
      kind: 'file',
      targetID: hit.id,
      title: hit.name,
      subtitle: hit.path || undefined,
    });
  }
  if (files.length > 0) groups.push({ kind: 'file', label: KIND_GROUP_LABELS.file, items: files });

  const events: LinkCandidate[] = [];
  const eventPrefs = timezone ? { ...dateTimePrefs, timezone } : dateTimePrefs;
  const currentDay = todayKey(eventPrefs);
  for (const hit of results.calendar ?? []) {
    if (!allow('event', hit.id)) continue;
    const rawDay = hit.start ? hit.start.slice(0, 10) : '';
    const hitDay = hit.start ? toDayKey(hit.start, eventPrefs) : '';
    const sameYear = Boolean(hitDay && currentDay && hitDay.slice(0, 4) === currentDay.slice(0, 4));
    const displayDay = hit.start
      ? formatShortDate(hit.start, eventPrefs, { includeYear: !sameYear }) || rawDay
      : '';
    events.push({
      kind: 'event',
      targetID: hit.id,
      title: hit.summary_highlight?.text || 'Untitled event',
      subtitle: [hit.calendar, displayDay].filter(Boolean).join(' · ') || undefined,
      ...(hit.recurrence_id ? { recurrenceID: hit.recurrence_id } : {}),
      ...(rawDay ? { date: rawDay } : {}),
    });
  }
  if (events.length > 0)
    groups.push({ kind: 'event', label: KIND_GROUP_LABELS.event, items: events });

  const emails: LinkCandidate[] = [];
  for (const hit of results.mail ?? []) {
    if (hit.is_draft || hit.id.startsWith('drf_')) continue;
    if (!allow('email', hit.id)) continue;
    const sender = hit.from?.name || hit.from?.address;
    emails.push({
      kind: 'email',
      targetID: hit.id,
      title: hit.subject || hit.subject_highlight?.text || '(No subject)',
      subtitle: [sender, hit.folder_name].filter(Boolean).join(' · ') || undefined,
    });
  }
  if (emails.length > 0)
    groups.push({ kind: 'email', label: KIND_GROUP_LABELS.email, items: emails });

  const contacts: LinkCandidate[] = [];
  for (const hit of results.contacts ?? []) {
    if (!allow('contact', hit.id)) continue;
    contacts.push({
      kind: 'contact',
      targetID: hit.id,
      title: hit.name_highlight?.text || hit.emails?.[0] || 'Unnamed contact',
      subtitle: [hit.emails?.[0], hit.organization].filter(Boolean).join(' · ') || undefined,
    });
  }
  if (contacts.length > 0)
    groups.push({ kind: 'contact', label: KIND_GROUP_LABELS.contact, items: contacts });

  const tasks: LinkCandidate[] = [];
  for (const hit of results.tasks ?? []) {
    if (hit.deleted_at) continue;
    if (!allow('task', hit.id)) continue;
    tasks.push({
      kind: 'task',
      targetID: hit.id,
      title: hit.title,
      taskRef: hit.ref,
      subtitle: [hit.ref, hit.column_name].filter(Boolean).join(' · ') || undefined,
    });
  }
  if (tasks.length > 0) groups.push({ kind: 'task', label: KIND_GROUP_LABELS.task, items: tasks });

  return groups;
}

export function mapRecentItemsToLinkCandidates(
  recent: readonly RecentItem[],
  options: {
    excludeTaskID?: string;
    linkedKeys?: ReadonlySet<string>;
    filterKind?: LinkKindFilter;
  } = {},
): LinkCandidate[] {
  const { excludeTaskID, linkedKeys, filterKind = 'all' } = options;
  const out: LinkCandidate[] = [];
  for (const item of recent) {
    if (filterKind !== 'all' && item.kind !== filterKind) continue;
    if (item.kind === 'task' && excludeTaskID && item.id === excludeTaskID) continue;
    if (linkedKeys?.has(linkKey(item.kind, item.id))) continue;
    out.push({
      kind: item.kind,
      targetID: item.id,
      title: item.title,
      subtitle: item.subtitle,
      taskRef: item.taskRef,
    });
  }
  return out;
}
