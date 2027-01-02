import type { NoteHeadingRecord } from '../../notes';

export type { NoteHeadingRecord };

export interface MailSearchHit {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly subject: string;
  readonly senderName: string;
  readonly senderAddress: string;
  readonly snippet: string;
  readonly date: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
  readonly rank: number;
}

export interface SearchMailOptions {
  readonly limit?: number;
  readonly accountId?: string;
  readonly folderId?: string;
  readonly unreadOnly?: boolean;
  readonly starredOnly?: boolean;
  readonly hasAttachmentsOnly?: boolean;
}

export interface ContactSearchHit {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly groupIds: readonly string[];
  readonly displayName: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly organization: string;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly rank: number;
}

export interface SearchContactsOptions {
  readonly limit?: number;
  readonly addressBookId?: string;
  readonly groupId?: string;
}

export interface CalendarSearchHit {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly calendarName: string;
  readonly summary: string;
  readonly location: string;
  readonly description: string;
  readonly attendees: readonly string[];
  readonly start: string;
  readonly end: string;
  readonly timezone: string;
  readonly allDay: boolean;
  readonly recurring: boolean;
  readonly rank: number;
}

export interface SearchCalendarOptions {
  readonly limit?: number;
  readonly calendarId?: string;
  /** Inclusive lower bound (`YYYY-MM-DD`, wall-clock, or RFC3339 instant). */
  readonly start?: string;
  /** Exclusive upper bound (`YYYY-MM-DD`, wall-clock, or RFC3339 instant). */
  readonly end?: string;
  /** Viewer IANA timezone for interpreting date-only range bounds and timed events (defaults to `UTC`). */
  readonly timezone?: string;
}

export type TaskSearchPriority = 'none' | 'low' | 'medium' | 'high';

export interface TaskSearchHit {
  readonly taskId: string;
  readonly taskNumber: number;
  readonly ref: string;
  readonly parentId: string | null;
  readonly parentTitle: string;
  readonly columnId: string;
  readonly columnName: string;
  readonly columnRole: string;
  readonly title: string;
  readonly description: string;
  readonly priority: TaskSearchPriority;
  readonly dueDate: string | null;
  readonly dueTime: string | null;
  readonly startDate: string | null;
  readonly returnDate: string | null;
  readonly completedAt: string | null;
  readonly archivedAt: string | null;
  readonly deletedAt: string | null;
  readonly hasRecurrence: boolean;
  readonly isBlocked: boolean;
  readonly isDone: boolean;
  readonly tags: readonly string[];
  readonly waitingOn: readonly string[];
  readonly rank: number;
}

export interface SearchTasksOptions {
  readonly limit?: number;
  /** Reference civil date (`YYYY-MM-DD`) for Due today, Overdue, Open, and Done evaluation. */
  readonly today?: string;
  /** Optional IANA timezone used to resolve `today` when `options.today` is omitted. */
  readonly timezone?: string;
  readonly dueToday?: boolean;
  readonly overdue?: boolean;
  readonly highPriority?: boolean;
  readonly priority?: TaskSearchPriority;
  readonly openOnly?: boolean;
  readonly doneOnly?: boolean;
  readonly blockedOnly?: boolean;
  readonly recurringOnly?: boolean;
  readonly inArchive?: boolean;
  readonly inTrash?: boolean;
  readonly columnId?: string;
  readonly tag?: string;
}

export interface NoteSearchHit {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  readonly noteFolderId: string | null;
  readonly inNoteFolder: boolean;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  readonly headings: readonly NoteHeadingRecord[];
  readonly snippet: string;
  readonly contentBytes: number;
  readonly etag: string;
  readonly modifiedAt: string;
  readonly rank: number;
}

export interface SearchNotesOptions {
  readonly limit?: number;
  readonly noteFolderId?: string;
  readonly parentId?: string;
  readonly pinnedOnly?: boolean;
  readonly tag?: string;
}

export interface DriveSearchHit {
  readonly itemId: string;
  readonly parentId: string | null;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string;
  readonly extension: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly starred: boolean;
  readonly hidden: boolean;
  readonly tags: readonly string[];
  readonly modifiedAt: string;
  readonly etag: string | null;
  readonly rank: number;
}

export interface SearchDriveOptions {
  readonly limit?: number;
  readonly kind?: 'file' | 'folder';
  readonly parentId?: string;
  readonly starredOnly?: boolean;
  readonly includeHidden?: boolean;
  readonly extension?: string;
  readonly tag?: string;
}

export type OfflineSearchScope =
  | 'all'
  | 'mail'
  | 'contacts'
  | 'calendar'
  | 'tasks'
  | 'notes'
  | 'drive';

export interface OfflineUnifiedSearchOptions {
  readonly scope?: OfflineSearchScope;
  readonly mailLimit?: number;
  readonly contactsLimit?: number;
  readonly calendarLimit?: number;
  readonly tasksLimit?: number;
  readonly notesLimit?: number;
  readonly driveLimit?: number;
  readonly mail?: SearchMailOptions;
  readonly contacts?: SearchContactsOptions;
  readonly calendar?: SearchCalendarOptions;
  readonly tasks?: SearchTasksOptions;
  readonly notes?: SearchNotesOptions;
  readonly drive?: SearchDriveOptions;
}

export interface OfflineUnifiedSearchResult {
  readonly query: string;
  readonly mail: readonly MailSearchHit[];
  readonly contacts: readonly ContactSearchHit[];
  readonly calendar: readonly CalendarSearchHit[];
  readonly tasks: readonly TaskSearchHit[];
  readonly notes: readonly NoteSearchHit[];
  readonly drive: readonly DriveSearchHit[];
}
