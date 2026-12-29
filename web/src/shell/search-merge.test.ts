import {
  BookOpen,
  CalendarDays,
  ContactRound,
  File,
  Mail,
  Search,
  SquareCheckBig,
} from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';
import type { SearchEntry, SearchGroup, SearchPillar } from './search-entries';
import { mergeSearchGroups, type PillarMergeInput } from './search-merge';

function makeResult(
  id: string,
  pillar: SearchPillar,
  label: string,
  extra: Partial<SearchEntry> = {},
): SearchEntry {
  const icon =
    pillar === 'mail'
      ? Mail
      : pillar === 'notes'
        ? BookOpen
        : pillar === 'drive'
          ? File
          : pillar === 'contacts'
            ? ContactRound
            : pillar === 'calendar'
              ? CalendarDays
              : SquareCheckBig;
  return {
    id,
    label,
    kind: 'result',
    pillar,
    icon,
    run: extra.run ?? vi.fn(),
    ...extra,
  };
}

function makeSeeAll(pillar: SearchPillar): SearchEntry {
  return {
    id: 'all-' + pillar,
    label: `See all in ${pillar}`,
    kind: 'see-all',
    pillar,
    icon: Search,
    run: vi.fn(),
  };
}

function makePillar(
  pillar: SearchPillar,
  opts: Partial<Omit<PillarMergeInput, 'pillar' | 'id' | 'title'>> = {},
): PillarMergeInput {
  const titles: Record<SearchPillar, string> = {
    mail: 'Mail',
    notes: 'Notes',
    drive: 'Drive',
    contacts: 'Contacts',
    calendar: 'Calendar',
    tasks: 'Tasks',
  };
  return {
    id: 'pillar-' + pillar,
    title: titles[pillar],
    pillar,
    localEntries: opts.localEntries ?? [],
    serverEntries: opts.serverEntries ?? [],
    seeAllTop: opts.seeAllTop,
    seeAllBottom: opts.seeAllBottom,
    hasPinned: opts.hasPinned,
    serverSettled: opts.serverSettled,
    serverReturnedFullPage: opts.serverReturnedFullPage,
    excludedEntryIds: opts.excludedEntryIds,
  };
}

describe('mergeSearchGroups', () => {
  it('anchors local hits in place, enriches duplicates with server metadata, and appends server-only matches underneath', () => {
    const localNote1 = makeResult('note-1', 'notes', 'Beacon Guide');
    const localNote2 = makeResult('note-2', 'notes', 'Beacon Draft');

    const step1 = mergeSearchGroups({
      anchorKey: 'q=beacon|scope=notes',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('notes', {
          seeAllTop: makeSeeAll('notes'),
          localEntries: [localNote1, localNote2],
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    expect(step1.groups[0]!.entries.map((e) => e.id)).toEqual(['all-notes', 'note-1', 'note-2']);

    // Server returns higher-ranked semantic match `note-3`, plus `note-2` and `note-1` with FTS5 snippets.
    const serverRun1 = vi.fn();
    const step2 = mergeSearchGroups({
      anchorKey: 'q=beacon|scope=notes',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('notes', {
          seeAllTop: makeSeeAll('notes'),
          localEntries: [localNote1, localNote2],
          serverEntries: [
            makeResult('note-3', 'notes', 'Q4 Semantic Review'),
            makeResult('note-2', 'notes', 'Beacon Draft', {
              snippet: { text: 'FTS5 draft match', spans: [] },
            }),
            makeResult('note-1', 'notes', 'Beacon Guide', {
              snippet: { text: 'FTS5 guide match', spans: [] },
              tags: ['project'],
              run: serverRun1,
            }),
          ],
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'note-1',
      userMovedHighlight: true,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    // Anchored local hits keep their exact positions (1, 2) without reordering;
    // duplicates are enriched in place; server-only `note-3` appends cleanly underneath.
    const entries = step2.groups[0]!.entries;
    expect(entries.map((e) => e.id)).toEqual(['all-notes', 'note-1', 'note-2', 'note-3']);
    expect(entries[1]!.snippet?.text).toBe('FTS5 guide match');
    expect(entries[1]!.tags).toEqual(['project']);
    expect(entries[1]!.run).toBe(serverRun1);
    expect(entries[2]!.snippet?.text).toBe('FTS5 draft match');
  });

  it('deduplicates local Mail conversation vs. server message via secondary thread dedupeKey without changing row ID', () => {
    const localConv = makeResult('mail-msg_latest', 'mail', 'Project Kickoff', {
      dedupeKeys: ['mail-thread:thr_42'],
    });

    const step1 = mergeSearchGroups({
      anchorKey: 'q=kickoff',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', {
          localEntries: [localConv],
          seeAllBottom: makeSeeAll('mail'),
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    const serverRun = vi.fn();
    const serverOlderMsg = makeResult('mail-msg_older', 'mail', 'Project Kickoff', {
      dedupeKeys: ['mail-thread:thr_42'],
      snippet: { text: 'Matched body in older message', spans: [] },
      run: serverRun,
    });
    const serverSecondMsgSameThread = makeResult('mail-msg_second', 'mail', 'Re: Project Kickoff', {
      dedupeKeys: ['mail-thread:thr_42'],
    });

    const step2 = mergeSearchGroups({
      anchorKey: 'q=kickoff',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', {
          localEntries: [localConv],
          serverEntries: [serverOlderMsg, serverSecondMsgSameThread],
          seeAllBottom: makeSeeAll('mail'),
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'mail-msg_latest',
      userMovedHighlight: true,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    const entries = step2.groups[0]!.entries;
    expect(entries.map((e) => e.id)).toEqual(['mail-msg_latest', 'mail-msg_second', 'all-mail']);
    expect(entries[0]!.snippet?.text).toBe('Matched body in older message');
    expect(entries[0]!.run).toBe(serverRun);

    // Re-running a subsequent merge with the same server payload still keeps zero duplicates.
    const step3 = mergeSearchGroups({
      anchorKey: 'q=kickoff',
      prevAnchor: step2.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', {
          localEntries: [localConv],
          serverEntries: [serverOlderMsg, serverSecondMsgSameThread],
          seeAllBottom: makeSeeAll('mail'),
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'mail-msg_latest',
      userMovedHighlight: true,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });
    expect(step3.groups[0]!.entries.map((e) => e.id)).toEqual([
      'mail-msg_latest',
      'mail-msg_second',
      'all-mail',
    ]);
  });

  it('preserves the exact flat index of the highlighted item when server-only hits arrive in earlier groups or new groups', () => {
    const step1 = mergeSearchGroups({
      anchorKey: 'q=beacon|active=drive',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('drive', {
          seeAllTop: makeSeeAll('drive'),
          localEntries: [makeResult('drive-1', 'drive', 'Beacon Spec.txt')],
        }),
        makePillar('notes', {
          localEntries: [makeResult('note-1', 'notes', 'Beacon Guide')],
          seeAllBottom: makeSeeAll('notes'),
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    // User presses ArrowDown twice to highlight `note-1` (flat index 2).
    expect(step1.nextAnchor.flatEntryIds).toEqual(['all-drive', 'drive-1', 'note-1', 'all-notes']);

    // Server now returns:
    // - A new Drive server-only hit (`drive-2`) in a group ABOVE Notes
    // - A new Mail group (`mail-1`) that would canonically precede Notes
    // - A new Notes server-only hit (`note-2`) in the Notes group itself
    const step2 = mergeSearchGroups({
      anchorKey: 'q=beacon|active=drive',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('drive', {
          seeAllTop: makeSeeAll('drive'),
          localEntries: [makeResult('drive-1', 'drive', 'Beacon Spec.txt')],
          serverEntries: [
            makeResult('drive-1', 'drive', 'Beacon Spec.txt', {
              snippet: { text: 'Drive snippet', spans: [] },
            }),
            makeResult('drive-2', 'drive', 'Beacon Deep Archive.pdf'),
          ],
        }),
        makePillar('mail', {
          serverEntries: [makeResult('mail-1', 'mail', 'Beacon Invoice')],
          seeAllBottom: makeSeeAll('mail'),
        }),
        makePillar('notes', {
          localEntries: [makeResult('note-1', 'notes', 'Beacon Guide')],
          serverEntries: [
            makeResult('note-1', 'notes', 'Beacon Guide', {
              snippet: { text: 'Notes snippet', spans: [] },
            }),
            makeResult('note-2', 'notes', 'Beacon Full-Text Memo'),
          ],
          seeAllBottom: makeSeeAll('notes'),
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'note-1',
      userMovedHighlight: true,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    const flatIds = step2.groups.flatMap((g) => g.entries.map((e) => e.id));
    // Prefix 0..2 is 100% frozen: `note-1` remains at exact flat index 2!
    expect(flatIds.slice(0, 3)).toEqual(['all-drive', 'drive-1', 'note-1']);
    // Server-only Notes hit appends cleanly underneath `note-1` inside Notes.
    expect(flatIds).toContain('note-2');
    expect(flatIds.indexOf('note-2')).toBe(3);
    // New Mail group and deferred Drive overflow appear cleanly underneath without shifting index 2.
    expect(flatIds).toContain('mail-1');
    expect(flatIds).toContain('drive-2');
    expect(flatIds.indexOf('mail-1')).toBeGreaterThan(2);
    expect(flatIds.indexOf('drive-2')).toBeGreaterThan(2);
    // Existing Drive and Notes hits were enriched in place.
    const drive1 = step2.groups.flatMap((g) => g.entries).find((e) => e.id === 'drive-1');
    const note1 = step2.groups.flatMap((g) => g.entries).find((e) => e.id === 'note-1');
    expect(drive1?.snippet?.text).toBe('Drive snippet');
    expect(note1?.snippet?.text).toBe('Notes snippet');
  });

  it('protects index 0 from jumping when a higher-priority Pillar arrives from server on an unscoped page', () => {
    // On /settings (no See all), Notes local hit sits at index 0.
    const step1 = mergeSearchGroups({
      anchorKey: 'q=beacon|active=none',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('notes', {
          localEntries: [makeResult('note-1', 'notes', 'Beacon Guide')],
          seeAllBottom: makeSeeAll('notes'),
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    // Server returns Mail (canonically before Notes). Index 0 must stay `note-1`.
    const step2 = mergeSearchGroups({
      anchorKey: 'q=beacon|active=none',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', {
          serverEntries: [makeResult('mail-1', 'mail', 'Beacon Invoice')],
          seeAllBottom: makeSeeAll('mail'),
        }),
        makePillar('notes', {
          localEntries: [makeResult('note-1', 'notes', 'Beacon Guide')],
          serverEntries: [makeResult('note-1', 'notes', 'Beacon Guide')],
          seeAllBottom: makeSeeAll('notes'),
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    expect(step2.groups.map((g) => g.id)).toEqual(['pillar-notes', 'pillar-mail']);
    expect(step2.groups[0]!.entries[0]!.id).toBe('note-1');
  });

  it('keeps trailing Tasks last when highlight is above Tasks, and protects Tasks when highlighted', () => {
    const step1 = mergeSearchGroups({
      anchorKey: 'q=beacon|active=drive',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('drive', {
          seeAllTop: makeSeeAll('drive'),
          localEntries: [makeResult('drive-1', 'drive', 'Beacon Spec.txt')],
        }),
        makePillar('tasks', {
          localEntries: [makeResult('task-1', 'tasks', 'Beacon Task')],
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    // Highlight is at index 0 (Drive): newly arriving Contacts inserts before trailing Tasks.
    const withDriveHighlight = mergeSearchGroups({
      anchorKey: 'q=beacon|active=drive',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('drive', {
          seeAllTop: makeSeeAll('drive'),
          localEntries: [makeResult('drive-1', 'drive', 'Beacon Spec.txt')],
        }),
        makePillar('contacts', {
          serverEntries: [makeResult('contact-1', 'contacts', 'Beacon Coordinator')],
          seeAllBottom: makeSeeAll('contacts'),
        }),
        makePillar('tasks', {
          localEntries: [makeResult('task-1', 'tasks', 'Beacon Task')],
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'all-drive',
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });
    expect(withDriveHighlight.groups.map((g) => g.id)).toEqual([
      'pillar-drive',
      'pillar-contacts',
      'pillar-tasks',
    ]);

    // Highlight is on `task-1` (index 2): Contacts must append AFTER Tasks so `task-1` stays at index 2!
    const withTaskHighlight = mergeSearchGroups({
      anchorKey: 'q=beacon|active=drive',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('drive', {
          seeAllTop: makeSeeAll('drive'),
          localEntries: [makeResult('drive-1', 'drive', 'Beacon Spec.txt')],
        }),
        makePillar('contacts', {
          serverEntries: [makeResult('contact-1', 'contacts', 'Beacon Coordinator')],
          seeAllBottom: makeSeeAll('contacts'),
        }),
        makePillar('tasks', {
          localEntries: [makeResult('task-1', 'tasks', 'Beacon Task')],
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'task-1',
      userMovedHighlight: true,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });
    expect(withTaskHighlight.groups.map((g) => g.id)).toEqual([
      'pillar-drive',
      'pillar-tasks',
      'pillar-contacts',
    ]);
    expect(withTaskHighlight.nextAnchor.flatEntryIds[2]).toBe('task-1');
  });

  it('resets anchoring cleanly when the query key changes', () => {
    const step1 = mergeSearchGroups({
      anchorKey: 'q=beac',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('notes', { localEntries: [makeResult('note-1', 'notes', 'Beacon Guide')] }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    const step2 = mergeSearchGroups({
      anchorKey: 'q=beacon',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', { serverEntries: [makeResult('mail-1', 'mail', 'Beacon Invoice')] }),
        makePillar('notes', { localEntries: [makeResult('note-1', 'notes', 'Beacon Guide')] }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    expect(step2.groups.map((g) => g.id)).toEqual(['pillar-mail', 'pillar-notes']);
  });

  it('protects a highlighted See all or suffix Navigation row from shifting', () => {
    const navGroup: SearchGroup = {
      id: 'navigation',
      title: 'Go to',
      entries: [
        {
          id: 'settings-profile',
          label: 'Settings: Profile',
          kind: 'navigation',
          icon: Search,
          run: vi.fn(),
        },
      ],
    };

    const step1 = mergeSearchGroups({
      anchorKey: 'q=pro',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('notes', {
          localEntries: [makeResult('note-1', 'notes', 'Project Note')],
          seeAllBottom: makeSeeAll('notes'),
        }),
      ],
      suffixGroups: [navGroup],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    // User highlights `settings-profile` at flat index 2.
    expect(step1.nextAnchor.flatEntryIds).toEqual(['note-1', 'all-notes', 'settings-profile']);

    const step2 = mergeSearchGroups({
      anchorKey: 'q=pro',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('notes', {
          localEntries: [makeResult('note-1', 'notes', 'Project Note')],
          serverEntries: [
            makeResult('note-1', 'notes', 'Project Note'),
            makeResult('note-2', 'notes', 'Production Checklist'),
          ],
          seeAllBottom: makeSeeAll('notes'),
        }),
        makePillar('drive', {
          serverEntries: [makeResult('drive-1', 'drive', 'Proposal.pdf')],
          seeAllBottom: makeSeeAll('drive'),
        }),
      ],
      suffixGroups: [navGroup],
      highlightedEntryId: 'settings-profile',
      userMovedHighlight: true,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    const flatIds = step2.nextAnchor.flatEntryIds;
    expect(flatIds.slice(0, 3)).toEqual(['note-1', 'all-notes', 'settings-profile']);
    expect(flatIds.slice(3)).toEqual(['drive-1', 'all-drive', 'note-2']);
  });

  it('places Pillar results above suffix Go to / Commands when initial render had no Pillar rows and user did not navigate', () => {
    const navGroup: SearchGroup = {
      id: 'navigation',
      title: 'Go to',
      entries: [
        {
          id: 'settings-appearance',
          label: 'Settings: Appearance',
          kind: 'navigation',
          icon: Search,
          run: vi.fn(),
        },
      ],
    };

    // Render 1 on /settings (no See all row): async local search has not resolved yet,
    // so only `Go to` is shown.
    const step1 = mergeSearchGroups({
      anchorKey: 'q=theme|active=none',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [],
      suffixGroups: [navGroup],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });
    expect(step1.groups.map((g) => g.id)).toEqual(['navigation']);
    expect(step1.nextAnchor.hasPillarEntries).toBe(false);

    // Render 2: local/server results arrive -> Pillar groups MUST appear above `Go to`.
    const step2 = mergeSearchGroups({
      anchorKey: 'q=theme|active=none',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', { localEntries: [makeResult('mail-1', 'mail', 'Theme ideas')] }),
        makePillar('drive', { localEntries: [makeResult('drive-1', 'drive', 'theme-spec.pdf')] }),
      ],
      suffixGroups: [navGroup],
      highlightedEntryId: 'settings-appearance',
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });
    expect(step2.groups.map((g) => g.id)).toEqual(['pillar-mail', 'pillar-drive', 'navigation']);
  });

  it('drops deleted/stale local-only hits once server settles with a non-full page, while keeping them on full pages or when user highlighted them', () => {
    const step1 = mergeSearchGroups({
      anchorKey: 'q=invoice|scope=mail',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', {
          seeAllTop: makeSeeAll('mail'),
          localEntries: [
            makeResult('mail-gone', 'mail', 'Deleted Invoice'),
            makeResult('mail-kept', 'mail', 'Kept Invoice'),
          ],
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    // Server settles with a non-full page (2 < 5) omitting `mail-gone`:
    // when user hasn't moved highlight, `mail-gone` is dropped cleanly!
    const settledNonFull = mergeSearchGroups({
      anchorKey: 'q=invoice|scope=mail',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', {
          seeAllTop: makeSeeAll('mail'),
          localEntries: [
            makeResult('mail-gone', 'mail', 'Deleted Invoice'),
            makeResult('mail-kept', 'mail', 'Kept Invoice'),
          ],
          serverEntries: [
            makeResult('mail-kept', 'mail', 'Kept Invoice'),
            makeResult('mail-new', 'mail', 'New Invoice'),
          ],
          serverSettled: true,
          serverReturnedFullPage: false,
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'all-mail',
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });
    expect(settledNonFull.groups[0]!.entries.map((e) => e.id)).toEqual([
      'all-mail',
      'mail-kept',
      'mail-new',
    ]);

    // If server returned a full page (truncated by limit), keep local-only hit anchored.
    const settledFull = mergeSearchGroups({
      anchorKey: 'q=invoice|scope=mail',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('mail', {
          seeAllTop: makeSeeAll('mail'),
          localEntries: [
            makeResult('mail-gone', 'mail', 'Lower-Ranked Invoice'),
            makeResult('mail-kept', 'mail', 'Kept Invoice'),
          ],
          serverEntries: [
            makeResult('mail-kept', 'mail', 'Kept Invoice'),
            makeResult('mail-new', 'mail', 'New Invoice'),
          ],
          serverSettled: true,
          serverReturnedFullPage: true,
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'all-mail',
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });
    expect(settledFull.groups[0]!.entries.map((e) => e.id)).toEqual([
      'all-mail',
      'mail-gone',
      'mail-kept',
      'mail-new',
    ]);
  });

  it('promotes an exact pinned Task to index 0 even when Tasks already showed a partial ref match like T-120', () => {
    const step1 = mergeSearchGroups({
      anchorKey: 'q=T-12',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('tasks', {
          localEntries: [makeResult('task-120', 'tasks', 'T-120 partial')],
          hasPinned: false,
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: true,
      tasksIsPrimary: true,
    });
    expect(step1.groups[0]!.entries.map((e) => e.id)).toEqual(['task-120']);

    const step2 = mergeSearchGroups({
      anchorKey: 'q=T-12',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('tasks', {
          localEntries: [makeResult('task-120', 'tasks', 'T-120 partial')],
          serverEntries: [
            makeResult('task-12', 'tasks', 'Exact T-12', { pinned: true }),
            makeResult('task-120', 'tasks', 'T-120 partial'),
          ],
          hasPinned: true,
          serverSettled: true,
          serverReturnedFullPage: false,
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'task-120',
      userMovedHighlight: false,
      allowPinnedTasksPromotion: true,
      tasksIsPrimary: true,
    });
    expect(step2.groups[0]!.entries.map((e) => e.id)).toEqual(['task-12', 'task-120']);
  });

  it('drops Drive rows superseded by Notes via excludedEntryIds once Notes arrives', () => {
    const step1 = mergeSearchGroups({
      anchorKey: 'q=guide|active=drive',
      prevAnchor: null,
      prefixGroups: [],
      pillarGroups: [
        makePillar('drive', {
          seeAllTop: makeSeeAll('drive'),
          localEntries: [
            makeResult('drive-itm_note', 'drive', 'Guide.md'),
            makeResult('drive-itm_pdf', 'drive', 'Guide.pdf'),
          ],
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: null,
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    const step2 = mergeSearchGroups({
      anchorKey: 'q=guide|active=drive',
      prevAnchor: step1.nextAnchor,
      prefixGroups: [],
      pillarGroups: [
        makePillar('drive', {
          seeAllTop: makeSeeAll('drive'),
          localEntries: [makeResult('drive-itm_pdf', 'drive', 'Guide.pdf')],
          serverEntries: [makeResult('drive-itm_pdf', 'drive', 'Guide.pdf')],
          excludedEntryIds: new Set(['drive-itm_note']),
          serverSettled: true,
          serverReturnedFullPage: false,
        }),
        makePillar('notes', {
          serverEntries: [makeResult('note-itm_note', 'notes', 'Guide')],
          seeAllBottom: makeSeeAll('notes'),
          serverSettled: true,
          serverReturnedFullPage: false,
        }),
      ],
      suffixGroups: [],
      highlightedEntryId: 'all-drive',
      userMovedHighlight: false,
      allowPinnedTasksPromotion: false,
      tasksIsPrimary: false,
    });

    const allIds = step2.groups.flatMap((g) => g.entries.map((e) => e.id));
    expect(allIds).not.toContain('drive-itm_note');
    expect(allIds).toContain('note-itm_note');
    expect(allIds).toContain('drive-itm_pdf');
  });
});
