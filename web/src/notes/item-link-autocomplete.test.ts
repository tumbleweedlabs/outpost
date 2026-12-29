import {
  CompletionContext,
  type Completion,
  type CompletionResult,
} from '@codemirror/autocomplete';
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import type { RecentItem } from '../shell/recent-items';
import type { WorkspaceSearchResults } from '../tasks/api/types';
import { createMarkdownEditorState } from './editor-buffer';
import type { ItemLinkResolution, WorkspaceCapabilities } from './item-link-api';
import {
  completeItemLink,
  enabledItemLinkKinds,
  findItemLinkTrigger,
  findItemLinkTriggerInText,
  formatImmediateItemLink,
  formatNoteWikilink,
  insertItemLinkTrigger,
  itemLinkAutocompleteScope,
  loadItemLinkOptionGroups,
  type ItemLinkAutocompleteScope,
} from './item-link-autocomplete';
import { createStandaloneMarkdownState } from './markdown-editor';
import { finishParse } from './test-parse';

function makeScope(overrides: Partial<ItemLinkAutocompleteScope> = {}): ItemLinkAutocompleteScope {
  return {
    userID: 'usr_1',
    getCapabilities: () => undefined,
    getRecentItems: () => [],
    searchItems: vi.fn().mockResolvedValue({
      mail: [],
      calendar: [],
      contacts: [],
      drive: [],
      notes: [],
      tasks: [],
    } satisfies WorkspaceSearchResults),
    resolveCanonicalURI: vi.fn().mockResolvedValue({
      status: 'live',
      kind: 'email',
      target_id: 'msg_1',
      title: 'Subject',
      canonical_uri: 'outpost-item://email/msg_1?mid=abc%40example.test',
    } satisfies ItemLinkResolution),
    ...overrides,
  };
}

function makeNoteState(
  doc: string,
  pos: number,
  options: {
    mode?: 'styled' | 'raw';
    scope?: ItemLinkAutocompleteScope;
    readOnly?: boolean;
  } = {},
): EditorState {
  const extensions = [
    ...(options.scope ? [itemLinkAutocompleteScope.of(options.scope)] : []),
    ...(options.readOnly ? [EditorState.readOnly.of(true)] : []),
  ];
  return finishParse(
    createMarkdownEditorState({
      doc,
      mode: options.mode ?? 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: pos, head: pos },
      resourceExtensions: extensions,
    }),
  );
}

function createFakeView(initialState: EditorState) {
  let state = finishParse(initialState);
  const dom = { isConnected: true };
  const view = {
    get state() {
      return state;
    },
    dom,
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      state = finishParse(state.update(spec).state);
    },
    focus: vi.fn(),
  };
  return {
    view: view as unknown as EditorView,
    getState: () => state,
    setState: (next: EditorState) => {
      state = next;
    },
    disconnect: () => {
      dom.isConnected = false;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

function applyCompletionOption(
  view: EditorView,
  result: CompletionResult,
  option: Completion,
): void {
  expect(typeof option.apply).toBe('function');
  (option.apply as Exclude<Completion['apply'], string | undefined>)(
    view,
    option,
    result.from,
    result.to ?? view.state.selection.main.head,
  );
}

describe('findItemLinkTrigger boundaries and exclusions', () => {
  it('triggers at start of line, after whitespace, and after opening punctuation', () => {
    const cases: Array<{ doc: string; expectedFrom: number; expectedQuery: string }> = [
      { doc: '@', expectedFrom: 0, expectedQuery: '' },
      { doc: '@dana', expectedFrom: 0, expectedQuery: 'dana' },
      { doc: 'See @', expectedFrom: 4, expectedQuery: '' },
      { doc: 'See @T-07', expectedFrom: 4, expectedQuery: 'T-07' },
      { doc: 'Check (@launch', expectedFrom: 7, expectedQuery: 'launch' },
      { doc: 'Quote "@dana', expectedFrom: 7, expectedQuery: 'dana' },
      { doc: "Single '@dana", expectedFrom: 8, expectedQuery: 'dana' },
      { doc: 'Bracket [@dana', expectedFrom: 9, expectedQuery: 'dana' },
      { doc: 'Dash —@dana', expectedFrom: 6, expectedQuery: 'dana' },
      { doc: '> @quote', expectedFrom: 2, expectedQuery: 'quote' },
      { doc: '- [ ] @todo', expectedFrom: 6, expectedQuery: 'todo' },
      { doc: 'Mail alice@example.com and @dana', expectedFrom: 27, expectedQuery: 'dana' },
    ];

    for (const { doc, expectedFrom, expectedQuery } of cases) {
      const state = makeNoteState(doc, doc.length);
      expect(findItemLinkTrigger(state, doc.length), doc).toEqual({
        from: expectedFrom,
        to: doc.length,
        query: expectedQuery,
      });
    }
  });

  it('never triggers mid-word (email addresses), escaped, scoped paths, wikilinks, or link destinations', () => {
    const rejected = [
      'alice@',
      'alice@example.com',
      'first.last@example.org',
      'mailto:alice@example.com',
      'user_1@host',
      '\\@dana',
      '@@dana',
      'npm/@scope/pkg',
      '[link](@dana',
      '[[Note @dana',
      '[[@dana',
      'See @ ',
      'See @a  b',
    ];
    for (const doc of rejected) {
      const state = makeNoteState(doc, doc.length);
      expect(
        findItemLinkTrigger(state, doc.length, { explicit: true, active: true }),
        doc,
      ).toBeNull();
    }
  });

  it('allows multi-word queries only when active or explicit, and stops at sentence breaks', () => {
    const doc = 'See @Dana Vance';
    const state = makeNoteState(doc, doc.length);
    expect(findItemLinkTrigger(state, doc.length, { explicit: false, active: false })).toBeNull();
    expect(findItemLinkTrigger(state, doc.length, { explicit: false, active: true })).toEqual({
      from: 4,
      to: doc.length,
      query: 'Dana Vance',
    });
    expect(findItemLinkTrigger(state, doc.length, { explicit: true, active: false })).toEqual({
      from: 4,
      to: doc.length,
      query: 'Dana Vance',
    });

    const sentence = 'See @Dana. Next';
    const sentenceState = makeNoteState(sentence, sentence.length);
    expect(
      findItemLinkTrigger(sentenceState, sentence.length, { explicit: true, active: true }),
    ).toBeNull();
  });

  it('excludes fenced code blocks, indented code blocks, inline code, YAML frontmatter, and Obsidian comments', () => {
    const fenced = '```ts\n@dana\n```';
    const fencedPos = fenced.indexOf('@dana') + 5;
    expect(
      findItemLinkTrigger(makeNoteState(fenced, fencedPos), fencedPos, { explicit: true }),
    ).toBeNull();

    const indented = 'Intro\n\n    @dana';
    expect(
      findItemLinkTrigger(makeNoteState(indented, indented.length), indented.length, {
        explicit: true,
      }),
    ).toBeNull();

    const inlineCode = 'Run `@dana` now';
    const inlinePos = inlineCode.indexOf('@dana') + 5;
    expect(
      findItemLinkTrigger(makeNoteState(inlineCode, inlinePos), inlinePos, { explicit: true }),
    ).toBeNull();

    const frontmatter = '---\nowner: @dana\n---\n\nBody';
    const fmPos = frontmatter.indexOf('@dana') + 5;
    expect(
      findItemLinkTrigger(makeNoteState(frontmatter, fmPos, { mode: 'raw' }), fmPos, {
        explicit: true,
      }),
    ).toBeNull();

    const comment = 'Text %% @dana %% after';
    const commentPos = comment.indexOf('@dana') + 5;
    expect(
      findItemLinkTrigger(makeNoteState(comment, commentPos), commentPos, { explicit: true }),
    ).toBeNull();
  });
});

describe('completeItemLink recent items, search, and disabled Pillars', () => {
  it('shows recent items synchronously on bare @ with zero search requests, excluding self and disabled Pillars', async () => {
    const recent: RecentItem[] = [
      {
        kind: 'note',
        id: 'itm_self',
        title: 'Current Note',
        subtitle: 'Notes/Current Note.md',
        openedAt: 500,
      },
      { kind: 'email', id: 'msg_1', title: 'Roadmap', subtitle: 'Dana', openedAt: 400 },
      {
        kind: 'contact',
        id: 'cnt_1',
        title: 'Dana Vance',
        subtitle: 'dana@example.test',
        openedAt: 300,
      },
      {
        kind: 'task',
        id: 'tsk_1',
        title: 'Finalize launch',
        taskRef: 'T-04',
        subtitle: 'Inbox',
        openedAt: 200,
      },
      {
        kind: 'note',
        id: 'itm_dest',
        title: 'Destination',
        subtitle: 'Notes/Destination.md',
        openedAt: 100,
      },
    ];
    const searchItems = vi.fn();
    const caps: WorkspaceCapabilities = {
      features: { mail: false, calendar: true, contacts: true, drive: true },
    };
    const scope = makeScope({
      currentItemID: 'itm_self',
      getCapabilities: () => caps,
      getRecentItems: () => recent,
      searchItems,
    });

    const state = makeNoteState('See @', 5, { scope });
    const result = await completeItemLink(new CompletionContext(state, 5, false));

    expect(searchItems).not.toHaveBeenCalled();
    expect(result).not.toBeNull();
    expect(result!.from).toBe(4);
    expect(result!.to).toBe(5);
    expect(result!.filter).toBe(false);
    expect(result!.options.map((o) => o.label)).toEqual([
      'Dana Vance',
      'Finalize launch',
      'Destination',
    ]);
  });

  it('returns null on implicit bare @ when no recent items exist, and a non-inserting hint when explicit', async () => {
    const scope = makeScope({ getRecentItems: () => [] });
    const state = makeNoteState('@', 1, { scope });

    expect(await completeItemLink(new CompletionContext(state, 1, false))).toBeNull();

    const explicit = await completeItemLink(new CompletionContext(state, 1, true));
    expect(explicit).not.toBeNull();
    expect(explicit!.options).toHaveLength(1);
    expect(explicit!.options[0]!.label).toContain('Type to search');
  });

  it('queries GET /api/v1/search across enabled Pillars only when at least 1 char is typed', async () => {
    const caps: WorkspaceCapabilities = {
      features: { mail: false, calendar: true, contacts: true, drive: true },
    };
    expect(enabledItemLinkKinds(caps)).toEqual(['note', 'file', 'event', 'contact', 'task']);

    const searchItems = vi.fn().mockResolvedValue({
      mail: [],
      calendar: [
        {
          id: 'evt_1',
          calendar: 'Work',
          calendar_id: 'cal_1',
          start: '2026-12-14T09:00:00Z',
          recurrence_id: '2026-12-14T09:00:00Z',
          summary_highlight: { text: 'Weekly Standup', spans: [] },
        },
      ],
      contacts: [
        {
          id: 'cnt_1',
          address_book: 'Team',
          address_book_id: 'ab_1',
          emails: ['dana@example.test'],
          name_highlight: { text: 'Dana Vance', spans: [] },
          organization: 'Outpost',
        },
      ],
      drive: [
        {
          id: 'itm_f1',
          hidden: false,
          in_trash: false,
          kind: 'file',
          media_category: 'document',
          name: 'Q4 [Final].pdf',
          name_highlight: { text: 'Q4 [Final].pdf', spans: [] },
          path: 'Projects/Q4 [Final].pdf',
          path_highlight: { text: 'Projects/Q4 [Final].pdf', spans: [] },
          size_bytes: 1200,
          starred: false,
        },
      ],
      notes: [
        {
          id: 'itm_n1',
          note_folder_id: 'fld_n',
          path: 'Notes/Destination.md',
          path_highlight: { text: 'Notes/Destination.md', spans: [] },
          title: 'Destination',
          title_highlight: { text: 'Destination', spans: [] },
        },
      ],
      tasks: [
        {
          id: 'tsk_7',
          column_id: 'col_1',
          column_name: 'To Do',
          has_recurrence: false,
          is_done: false,
          priority: 'medium',
          ref: 'T-07',
          task_number: 7,
          title: 'Finalize [launch] budget',
          title_highlight: { text: 'Finalize [launch] budget', spans: [] },
        },
      ],
    } satisfies WorkspaceSearchResults);

    const scope = makeScope({ getCapabilities: () => caps, searchItems });
    const state = makeNoteState('See @d', 6, { scope });
    const result = await completeItemLink(new CompletionContext(state, 6, false));

    expect(searchItems).toHaveBeenCalledWith(
      { q: 'd', kinds: ['note', 'file', 'event', 'contact', 'task'], limit: 6 },
      expect.any(AbortSignal),
    );
    expect(result).not.toBeNull();
    expect(result!.options.map((o) => o.label)).toEqual([
      'Destination',
      'Q4 [Final].pdf',
      'Weekly Standup',
      'Dana Vance',
      'Finalize [launch] budget',
    ]);
  });
  it('omits the Note being edited from search results in prose and table cells, so @Maya in a note that mentions Maya links to the Contact', async () => {
    const results = {
      mail: [],
      calendar: [],
      contacts: [
        {
          id: 'cnt_maya',
          address_book: 'Team',
          address_book_id: 'ab_1',
          emails: ['maya@example.test'],
          name_highlight: { text: 'Maya Lin', spans: [] },
          organization: '',
        },
      ],
      drive: [],
      notes: [
        {
          id: 'itm_self',
          note_folder_id: 'fld_n',
          path: 'Notes/Plan.md',
          path_highlight: { text: 'Notes/Plan.md', spans: [] },
          title: 'Plan',
          title_highlight: { text: 'Plan', spans: [] },
        },
        {
          id: 'itm_other',
          note_folder_id: 'fld_n',
          path: 'Notes/Meeting.md',
          path_highlight: { text: 'Notes/Meeting.md', spans: [] },
          title: 'Meeting',
          title_highlight: { text: 'Meeting', spans: [] },
        },
      ],
      tasks: [],
    } satisfies WorkspaceSearchResults;
    const scope = makeScope({
      currentItemID: 'itm_self',
      searchItems: vi.fn().mockResolvedValue(results),
    });

    const state = makeNoteState('See @Maya', 9, { scope });
    const prose = await completeItemLink(new CompletionContext(state, 9, false));
    expect(prose!.options.map((o) => o.label)).toEqual(['Meeting', 'Maya Lin']);

    const groups = await loadItemLinkOptionGroups(scope, 'Maya', new AbortController().signal);
    expect(groups.flatMap((g) => g.items.map((item) => item.title))).toEqual([
      'Meeting',
      'Maya Lin',
    ]);

    const onlySelf = makeScope({
      currentItemID: 'itm_self',
      searchItems: vi
        .fn()
        .mockResolvedValue({ ...results, contacts: [], notes: [results.notes[0]!] }),
    });
    expect(await loadItemLinkOptionGroups(onlySelf, 'Plan', new AbortController().signal)).toEqual(
      [],
    );
  });
});

describe('insertion formatting and async canonical URI resolution', () => {
  it('formats Note wikilinks cleanly, disambiguates duplicate names, preserves frontmatter titles, and falls back for invalid wikilink chars', () => {
    expect(
      formatNoteWikilink({
        targetID: 'n1',
        title: 'Destination',
        subtitle: 'Notes/Destination.md',
      }),
    ).toBe('[[Destination]]');

    expect(
      formatNoteWikilink({ targetID: 'n1', title: 'Plan', subtitle: 'Notes/Work/Plan.md' }, [
        { targetID: 'n1', title: 'Plan', subtitle: 'Notes/Work/Plan.md' },
        { targetID: 'n2', title: 'Plan', subtitle: 'Notes/Personal/Plan.md' },
      ]),
    ).toBe('[[Work/Plan]]');

    expect(
      formatNoteWikilink({ targetID: 'n3', title: 'Q4 Goals', subtitle: 'Notes/q4-plan.md' }),
    ).toBe('[[q4-plan|Q4 Goals]]');

    expect(
      formatNoteWikilink({ targetID: 'n4', title: 'Draft [v2]', subtitle: 'Notes/Draft [v2].md' }),
    ).toBe('[Draft \\[v2\\]](outpost-item://note/n4)');
  });

  it('formats Contact, Task (using T- ref), and Drive file links with escaped Markdown labels', () => {
    expect(
      formatImmediateItemLink({ kind: 'contact', targetID: 'cnt_1', title: 'Dana [Team] Vance' }),
    ).toBe('[Dana \\[Team\\] Vance](outpost-item://contact/cnt_1)');

    expect(
      formatImmediateItemLink({
        kind: 'task',
        targetID: 'tsk_42',
        taskRef: 'T-07',
        title: 'Ship [v1]\\RC',
      }),
    ).toBe('[Ship \\[v1\\]\\\\RC](outpost-item://task/T-07)');

    expect(
      formatImmediateItemLink({ kind: 'file', targetID: 'itm_9', title: 'Spec [Draft].pdf' }),
    ).toBe('[Spec \\[Draft\\].pdf](outpost-item://file/itm_9)');
  });

  it('inserts [[Note]], Contact, Task, and Drive file immediately on pick', async () => {
    const scope = makeScope({
      getRecentItems: () => [
        {
          kind: 'note',
          id: 'itm_n1',
          title: 'Destination',
          subtitle: 'Notes/Destination.md',
          openedAt: 4,
        },
        {
          kind: 'contact',
          id: 'cnt_1',
          title: 'Dana Vance',
          subtitle: 'dana@example.test',
          openedAt: 3,
        },
        {
          kind: 'task',
          id: 'tsk_7',
          title: 'Ship [v1]',
          taskRef: 'T-07',
          subtitle: 'Inbox',
          openedAt: 2,
        },
        {
          kind: 'file',
          id: 'itm_f1',
          title: 'brief.txt',
          subtitle: 'Projects/brief.txt',
          openedAt: 1,
        },
      ],
    });

    const cases: Array<{ index: number; expected: string }> = [
      { index: 0, expected: 'See [[Destination]]' },
      { index: 1, expected: 'See [Dana Vance](outpost-item://contact/cnt_1)' },
      { index: 2, expected: 'See [Ship \\[v1\\]](outpost-item://task/T-07)' },
      { index: 3, expected: 'See [brief.txt](outpost-item://file/itm_f1)' },
    ];

    for (const { index, expected } of cases) {
      const state = makeNoteState('See @', 5, { scope });
      const result = (await completeItemLink(new CompletionContext(state, 5, false)))!;
      const fake = createFakeView(state);
      applyCompletionOption(fake.view, result, result.options[index]!);
      expect(fake.getState().doc.toString()).toBe(expected);
      expect(fake.getState().selection.main.head).toBe(expected.length);
    }
  });

  it('resolves durable canonical URIs for Email and recurring Calendar events before inserting and falls back on error', async () => {
    const resolveCanonicalURI = vi
      .fn<ItemLinkAutocompleteScope['resolveCanonicalURI']>()
      .mockResolvedValueOnce({
        status: 'live',
        kind: 'email',
        target_id: 'msg_1',
        title: 'Q4 [Roadmap]',
        canonical_uri: 'outpost-item://email/msg_1?mid=roadmap-1%40example.test',
      })
      .mockResolvedValueOnce({
        status: 'live',
        kind: 'event',
        target_id: 'evt_9',
        title: 'Weekly Standup',
        canonical_uri:
          'outpost-item://event/evt_9?uid=standup%40example.test&occ=2026-12-14T09%3A00%3A00Z&date=2026-12-14',
      })
      .mockRejectedValueOnce(new Error('network down'));

    const searchItems = vi.fn().mockResolvedValue({
      mail: [
        {
          id: 'msg_1',
          account_id: 'mac_1',
          etag: 'e1',
          folder_id: 'fld_1',
          folder_name: 'Inbox',
          folder_role: 'inbox',
          from: { name: 'Dana', address: 'dana@example.test' },
          has_attachments: false,
          has_html: false,
          is_answered: false,
          is_draft: false,
          is_flagged: false,
          is_pinned: false,
          is_read: true,
          received_at: '2026-12-05T10:00:00Z',
          size_bytes: 100,
          snippet: '',
          sort_at: '2026-12-05T10:00:00Z',
          subject: 'Q4 [Roadmap]',
          subject_highlight: { text: 'Q4 [Roadmap]', spans: [] },
          thread_id: 'thr_1',
          to: [],
          uid: 1,
        },
      ],
      calendar: [
        {
          id: 'evt_9',
          calendar: 'Work',
          calendar_id: 'cal_1',
          start: '2026-12-14T09:00:00Z',
          recurrence_id: '2026-12-14T09:00:00Z',
          summary_highlight: { text: 'Weekly Standup', spans: [] },
        },
      ],
      contacts: [],
      drive: [],
      notes: [],
      tasks: [],
    } satisfies WorkspaceSearchResults);

    const scope = makeScope({ searchItems, resolveCanonicalURI });
    const state = makeNoteState('See @week', 9, { scope });
    const result = (await completeItemLink(new CompletionContext(state, 9, false)))!;

    // 1. Email resolves ?mid= canonical URI.
    const emailOption = result.options.find((o) => o.label === 'Q4 [Roadmap]')!;
    const emailView = createFakeView(state);
    applyCompletionOption(emailView.view, result, emailOption);
    await flushMicrotasks();
    expect(resolveCanonicalURI).toHaveBeenNthCalledWith(
      1,
      { kind: 'email', targetID: 'msg_1' },
      expect.any(AbortSignal),
    );
    expect(emailView.getState().doc.toString()).toBe(
      'See [Q4 \\[Roadmap\\]](outpost-item://email/msg_1?mid=roadmap-1%40example.test)',
    );

    // 2. Recurring Calendar event passes recurrenceID & date and inserts durable ?uid=&occ=&date=.
    const eventOption = result.options.find((o) => o.label === 'Weekly Standup')!;
    const eventView = createFakeView(state);
    applyCompletionOption(eventView.view, result, eventOption);
    await flushMicrotasks();
    expect(resolveCanonicalURI).toHaveBeenNthCalledWith(
      2,
      {
        kind: 'event',
        targetID: 'evt_9',
        recurrenceID: '2026-12-14T09:00:00Z',
        date: '2026-12-14',
      },
      expect.any(AbortSignal),
    );
    expect(eventView.getState().doc.toString()).toBe(
      'See [Weekly Standup](outpost-item://event/evt_9?uid=standup%40example.test&occ=2026-12-14T09%3A00%3A00Z&date=2026-12-14)',
    );

    // 3. Lookup failure falls back cleanly to outpost-item://<kind>/<id>.
    const fallbackView = createFakeView(state);
    applyCompletionOption(fallbackView.view, result, emailOption);
    await flushMicrotasks();
    expect(fallbackView.getState().doc.toString()).toBe(
      'See [Q4 \\[Roadmap\\]](outpost-item://email/msg_1)',
    );
  });

  it('aborts async Email/Event insertion cleanly when doc, cursor, or view connection drifts during resolution', async () => {
    let resolvePending!: (value: ItemLinkResolution) => void;
    const resolveCanonicalURI = vi.fn().mockImplementation(
      () =>
        new Promise<ItemLinkResolution>((resolve) => {
          resolvePending = resolve;
        }),
    );
    const scope = makeScope({
      getRecentItems: () => [{ kind: 'email', id: 'msg_1', title: 'Roadmap', openedAt: 1 }],
      resolveCanonicalURI,
    });

    // Case A: Document changes while request is in flight.
    const stateA = makeNoteState('See @', 5, { scope });
    const resultA = (await completeItemLink(new CompletionContext(stateA, 5, false)))!;
    const viewA = createFakeView(stateA);
    applyCompletionOption(viewA.view, resultA, resultA.options[0]!);
    viewA.view.dispatch({ changes: { from: 5, insert: 'extra' } });
    resolvePending({
      status: 'live',
      kind: 'email',
      target_id: 'msg_1',
      title: 'Roadmap',
      canonical_uri: 'outpost-item://email/msg_1?mid=m1',
    });
    await flushMicrotasks();
    expect(viewA.getState().doc.toString()).toBe('See @extra');

    // Case B: Cursor moves while request is in flight.
    const stateB = makeNoteState('See @', 5, { scope });
    const resultB = (await completeItemLink(new CompletionContext(stateB, 5, false)))!;
    const viewB = createFakeView(stateB);
    applyCompletionOption(viewB.view, resultB, resultB.options[0]!);
    viewB.view.dispatch({ selection: EditorSelection.cursor(0) });
    resolvePending({
      status: 'live',
      kind: 'email',
      target_id: 'msg_1',
      title: 'Roadmap',
      canonical_uri: 'outpost-item://email/msg_1?mid=m1',
    });
    await flushMicrotasks();
    expect(viewB.getState().doc.toString()).toBe('See @');

    // Case C: View unmounts while request is in flight.
    const stateC = makeNoteState('See @', 5, { scope });
    const resultC = (await completeItemLink(new CompletionContext(stateC, 5, false)))!;
    const viewC = createFakeView(stateC);
    applyCompletionOption(viewC.view, resultC, resultC.options[0]!);
    viewC.disconnect();
    resolvePending({
      status: 'live',
      kind: 'email',
      target_id: 'msg_1',
      title: 'Roadmap',
      canonical_uri: 'outpost-item://email/msg_1?mid=m1',
    });
    await flushMicrotasks();
    expect(viewC.getState().doc.toString()).toBe('See @');

    // Case D: Fast typist presses Enter or space right after accepting while lookup is in flight (L3).
    const stateD = makeNoteState('See @', 5, { scope });
    const resultD = (await completeItemLink(new CompletionContext(stateD, 5, false)))!;
    const viewD = createFakeView(stateD);
    applyCompletionOption(viewD.view, resultD, resultD.options[0]!);
    viewD.view.dispatch({
      changes: { from: 5, insert: ' next' },
      selection: EditorSelection.cursor(10),
    });
    resolvePending({
      status: 'live',
      kind: 'email',
      target_id: 'msg_1',
      title: 'Roadmap',
      canonical_uri: 'outpost-item://email/msg_1?mid=m1',
    });
    await flushMicrotasks();
    expect(viewD.getState().doc.toString()).toBe(
      'See [Roadmap](outpost-item://email/msg_1?mid=m1) next',
    );
    expect(viewD.getState().selection.main.head).toBe(
      'See [Roadmap](outpost-item://email/msg_1?mid=m1) next'.length,
    );
  });
  it('uses outpost-item://note/<id> when host does not support wikilinks (Drive .md) and resolves unambiguous server wikilinks when supported', async () => {
    // Drive Markdown outside Notes/: supportsNoteWikilinks=false inserts a clickable outpost-item://note/ link.
    const driveScope = makeScope({
      supportsNoteWikilinks: false,
      getRecentItems: () => [
        {
          kind: 'note',
          id: 'itm_n1',
          title: 'Destination',
          subtitle: 'Notes/Destination.md',
          openedAt: 10,
        },
      ],
    });
    const driveState = makeNoteState('See @', 5, { scope: driveScope });
    const driveResult = (await completeItemLink(new CompletionContext(driveState, 5, false)))!;
    const driveView = createFakeView(driveState);
    applyCompletionOption(driveView.view, driveResult, driveResult.options[0]!);
    expect(driveView.getState().doc.toString()).toBe(
      'See [Destination](outpost-item://note/itm_n1)',
    );

    // Notes folder / Scratchpad with server-side wikilink disambiguation (M2):
    const resolveNoteWikilinkTarget = vi
      .fn<NonNullable<ItemLinkAutocompleteScope['resolveNoteWikilinkTarget']>>()
      .mockResolvedValueOnce('Work/Plan')
      .mockRejectedValueOnce(new Error('offline'));
    const noteScope = makeScope({
      supportsNoteWikilinks: true,
      getRecentItems: () => [
        {
          kind: 'note',
          id: 'itm_plan',
          title: 'Plan',
          subtitle: 'Notes/Work/Plan.md',
          openedAt: 10,
        },
      ],
      resolveNoteWikilinkTarget,
    });
    const noteState = makeNoteState('See @', 5, { scope: noteScope });
    const noteResult = (await completeItemLink(new CompletionContext(noteState, 5, false)))!;
    const noteView = createFakeView(noteState);
    applyCompletionOption(noteView.view, noteResult, noteResult.options[0]!);
    await flushMicrotasks();
    expect(resolveNoteWikilinkTarget).toHaveBeenCalledTimes(1);
    expect(noteView.getState().doc.toString()).toBe('See [[Work/Plan]]');

    // Fallback when server lookup fails:
    const fallbackView = createFakeView(noteState);
    applyCompletionOption(fallbackView.view, noteResult, noteResult.options[0]!);
    await flushMicrotasks();
    expect(fallbackView.getState().doc.toString()).toBe('See [[Plan]]');
  });
});

describe('insertItemLinkTrigger command', () => {
  it('inserts @ cleanly at line start, after whitespace/opening punctuation, auto-spaces mid-word, and avoids duplicate @@', () => {
    const runCommand = (doc: string, anchor: number, head = anchor, readOnly = false) => {
      const state = createMarkdownEditorState({
        doc,
        mode: 'styled',
        modeCompartment: new Compartment(),
        initialSelection: { anchor, head },
        resourceExtensions: readOnly ? [EditorState.readOnly.of(true)] : [],
      });
      const fake = createFakeView(state);
      const ok = insertItemLinkTrigger(fake.view);
      return { ok, doc: fake.getState().doc.toString(), head: fake.getState().selection.main.head };
    };

    expect(runCommand('', 0)).toEqual({ ok: true, doc: '@', head: 1 });
    expect(runCommand('See ', 4)).toEqual({ ok: true, doc: 'See @', head: 5 });
    expect(runCommand('See (', 5)).toEqual({ ok: true, doc: 'See (@', head: 6 });
    expect(runCommand('Hello', 5)).toEqual({ ok: true, doc: 'Hello @', head: 7 });
    // Already right after a valid bare `@`: do not double-insert `@@`.
    expect(runCommand('See @', 5)).toEqual({ ok: true, doc: 'See @', head: 5 });
    // Read-only returns false and leaves doc untouched.
    expect(runCommand('Hello', 5, 5, true)).toEqual({ ok: false, doc: 'Hello', head: 5 });

    // Non-empty single-line selection turns into `@<selection>` instead of deleting text (L1).
    expect(runCommand('Ping Nora today', 5, 9)).toEqual({
      ok: true,
      doc: 'Ping @Nora today',
      head: 10,
    });
    expect(runCommand('PingNora', 4, 8)).toEqual({ ok: true, doc: 'Ping @Nora', head: 10 });
    // Multi-line selection preserves text and appends ` @` at end instead of deleting.
    expect(runCommand('Line 1\nLine 2', 0, 13)).toEqual({
      ok: true,
      doc: 'Line 1\nLine 2 @',
      head: 15,
    });
  });

  it('refuses to insert a stray @ inside code blocks, inline code, frontmatter, Obsidian comments, or unclosed [[ (L2)', () => {
    const checkRefused = (doc: string, pos: number, mode: 'styled' | 'raw' = 'styled') => {
      const fake = createFakeView(makeNoteState(doc, pos, { mode }));
      expect(insertItemLinkTrigger(fake.view), doc).toBe(false);
      expect(fake.getState().doc.toString(), doc).toBe(doc);
    };

    const fenced = '```ts\nconst x = 1;\n```';
    checkRefused(fenced, fenced.indexOf('const'));

    const inlineCode = 'Run `cmd` now';
    checkRefused(inlineCode, inlineCode.indexOf('cmd') + 3);

    const frontmatter = '---\nowner: alice\n---\n\nBody';
    checkRefused(frontmatter, frontmatter.indexOf('alice') + 5, 'raw');

    const comment = 'Text %% note %% end';
    checkRefused(comment, comment.indexOf('note') + 4);

    checkRefused('Link [[Some Note', 'Link [[Some Note'.length);
    checkRefused('See [label](', 'See [label]('.length);
  });
});

describe('standalone surface gating (Scratchpad & Workbench vs Task descriptions)', () => {
  it('enables @ Item Link autocomplete on Scratchpad and Workbench while excluding Task descriptions', async () => {
    const scope = makeScope({
      getRecentItems: () => [
        {
          kind: 'contact',
          id: 'cnt_1',
          title: 'Dana Vance',
          subtitle: 'dana@example.test',
          openedAt: 10,
        },
      ],
    });

    for (const surface of ['scratchpad', 'workbench'] as const) {
      const state = finishParse(
        createStandaloneMarkdownState({
          doc: 'See @',
          surface,
          itemLinkAutocomplete: scope,
          initialSelection: { anchor: 5, head: 5 },
        }),
      );
      expect(state.facet(itemLinkAutocompleteScope), `surface=${surface}`).toBe(scope);
      const res = await completeItemLink(new CompletionContext(state, 5, false));
      expect(
        res?.options.map((o) => o.label),
        `surface=${surface}`,
      ).toEqual(['Dana Vance']);
    }

    // Task description must NOT receive cross-Pillar @ autocomplete even if passed in config.
    const taskState = finishParse(
      createStandaloneMarkdownState({
        doc: 'See @',
        surface: 'task',
        itemLinkAutocomplete: scope,
        initialSelection: { anchor: 5, head: 5 },
      }),
    );
    expect(taskState.facet(itemLinkAutocompleteScope)).toBeUndefined();
    expect(await completeItemLink(new CompletionContext(taskState, 5, false))).toBeNull();
  });
});

describe('@ Item Links inside table cells', () => {
  it('matches @ triggers in cell text, respects pipe boundaries in tables only, and escapes pipes when inserting in Raw tables', async () => {
    expect(findItemLinkTriggerInText('@maya', 5)).toEqual({ from: 0, to: 5, query: 'maya' });
    expect(findItemLinkTriggerInText('Owner: @maya', 12)).toEqual({
      from: 7,
      to: 12,
      query: 'maya',
    });
    expect(findItemLinkTriggerInText('|@maya', 6, { inTable: true })).toEqual({
      from: 1,
      to: 6,
      query: 'maya',
    });
    expect(findItemLinkTriggerInText('a|@maya', 7, { inTable: false })).toBeNull();
    expect(findItemLinkTriggerInText('@maya | other', 13, { inTable: true })).toBeNull();
    expect(findItemLinkTriggerInText('alice@example.com', 17)).toBeNull();

    // Ordinary prose with `a|@maya` must not open the picker, while a Raw Markdown table `|@maya` does.
    const prosePipe = makeNoteState('a|@maya', 7);
    expect(findItemLinkTrigger(prosePipe, 7)).toBeNull();
    const rawTablePipeDoc = '| A | B |\n| --- | --- |\n|@maya | B |';
    const rawTablePipePos = rawTablePipeDoc.indexOf('@maya') + 5;
    const rawTablePipeState = makeNoteState(rawTablePipeDoc, rawTablePipePos);
    expect(findItemLinkTrigger(rawTablePipeState, rawTablePipePos)).toEqual({
      from: rawTablePipePos - 5,
      to: rawTablePipePos,
      query: 'maya',
    });

    const scope = makeScope({
      getRecentItems: () => [
        {
          kind: 'contact',
          id: 'cnt_pipe',
          title: 'Ops | Lead',
          subtitle: 'ops@example.test',
          openedAt: 20,
        },
      ],
    });
    const doc = '| Col A | Col B |\n| --- | --- |\n| @ | done |';
    const atEnd = doc.indexOf('@') + 1;
    let state = finishParse(
      createMarkdownEditorState({
        doc,
        mode: 'raw',
        modeCompartment: new Compartment(),
        resourceExtensions: [itemLinkAutocompleteScope.of(scope)],
      }),
    ).update({ selection: EditorSelection.cursor(atEnd) }).state;

    const result = await completeItemLink(new CompletionContext(state, atEnd, false));
    expect(result?.options).toHaveLength(1);
    const option = result!.options[0]!;
    const apply = option.apply as (
      view: EditorView,
      c: Completion,
      from: number,
      to: number,
    ) => void;
    const fakeView = {
      get state() {
        return state;
      },
      dom: { isConnected: true },
      dispatch: (spec: Parameters<EditorState['update']>[0]) => {
        state = state.update(spec).state;
      },
    } as unknown as EditorView;
    apply(fakeView, option, result!.from, result!.to ?? atEnd);
    expect(state.doc.toString()).toBe(
      '| Col A | Col B |\n| --- | --- |\n| [Ops \\| Lead](outpost-item://contact/cnt_pipe) | done |',
    );
  });
});
