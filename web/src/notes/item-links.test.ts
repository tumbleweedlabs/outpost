import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import { createMarkdownEditorState, createRawExtension } from './editor-buffer';
import {
  isPillarDisabledInCapabilities,
  planItemLinkNavigation,
  type ItemLinkResolution,
} from './item-link-api';
import {
  escapeItemLinkLabel,
  formatItemLinkMarkdown,
  formatItemLinkURI,
  parseItemLinkURI,
  type ItemLinkKind,
} from './item-link-uri';
import {
  collectItemLinkCandidates,
  itemLinkScope,
  ItemLinkWidget,
  itemLinkWidgets,
} from './item-links';
import { createStandaloneMarkdownState, type StandaloneEditorSurface } from './markdown-editor';
import { finishParse } from './test-parse';

function visibleItemWidgets(
  state: EditorState,
): Array<{ from: number; to: number; widget: ItemLinkWidget }> {
  const out: Array<{ from: number; to: number; widget: ItemLinkWidget }> = [];
  const field = state.field(itemLinkWidgets, false);
  if (!field) return out;
  const cursor = field.visible.iter();
  while (cursor.value) {
    const widget = cursor.value.spec.widget;
    if (widget instanceof ItemLinkWidget) {
      out.push({ from: cursor.from, to: cursor.to, widget });
    }
    cursor.next();
  }
  return out;
}

interface FakeNode {
  tag: string;
  textContent: string;
  className: string;
  title?: string;
  type?: string;
  isConnected: boolean;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  children: Array<FakeNode | string>;
  listeners: Map<string, Array<(event: unknown) => void>>;
  append: (...items: Array<FakeNode | string>) => void;
  addEventListener: (type: string, fn: (event: unknown) => void) => void;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  closest: (selector: string) => FakeNode | null;
}

function makeFakeElement(tag: string): FakeNode {
  const el: FakeNode = {
    tag,
    textContent: '',
    className: '',
    isConnected: true,
    dataset: {},
    attrs: {},
    children: [],
    listeners: new Map(),
    append(...items) {
      this.children.push(...items);
    },
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    removeAttribute(name) {
      delete this.attrs[name];
    },
    closest(selector) {
      const tags = selector.split(',').map((s) => s.trim().toLowerCase());
      return tags.includes(this.tag.toLowerCase()) ? this : null;
    },
  };
  return el;
}

function fakeText(node: FakeNode | string): string {
  if (typeof node === 'string') return node;
  if (node.children.length === 0) return node.textContent;
  return node.children.map(fakeText).join('');
}

describe('item-link-uri helpers', () => {
  it('parses and formats all six Pillar kinds cleanly', () => {
    const kinds: Array<{ kind: ItemLinkKind; targetID: string }> = [
      { kind: 'contact', targetID: 'cnt_0195a1b2-c3d4-7000-8000-000000000001' },
      { kind: 'email', targetID: 'msg_0195a1b2-c3d4-7000-8000-000000000002' },
      { kind: 'task', targetID: 'T-12' },
      { kind: 'event', targetID: 'evt_0195a1b2-c3d4-7000-8000-000000000003' },
      { kind: 'file', targetID: 'itm_0195a1b2-c3d4-7000-8000-000000000004' },
      { kind: 'note', targetID: 'itm_0195a1b2-c3d4-7000-8000-000000000005' },
    ];
    for (const entry of kinds) {
      const uri = formatItemLinkURI(entry);
      expect(uri).toBe(`outpost-item://${entry.kind}/${entry.targetID}`);
      const parsed = parseItemLinkURI(uri);
      expect(parsed).toEqual({
        kind: entry.kind,
        targetID: entry.targetID,
        rawURI: uri,
      });
    }
  });

  it('round-trips email ?mid= and calendar ?uid=&occ=&date= healing parameters', () => {
    const emailURI = formatItemLinkURI({
      kind: 'email',
      targetID: 'msg_abc',
      fallbackKey: '<msg-42@example.test>',
    });
    expect(emailURI).toBe('outpost-item://email/msg_abc?mid=msg-42%40example.test');
    expect(parseItemLinkURI(emailURI)).toEqual({
      kind: 'email',
      targetID: 'msg_abc',
      fallbackKey: 'msg-42@example.test',
      rawURI: emailURI,
    });

    const eventURI = formatItemLinkURI({
      kind: 'event',
      targetID: 'evt_123',
      fallbackKey: 'weekly-standup@example.test',
      recurrenceID: '2026-12-14T09:00:00Z',
      date: '2026-12-14',
    });
    expect(eventURI).toBe(
      'outpost-item://event/evt_123?uid=weekly-standup%40example.test&occ=2026-12-14T09%3A00%3A00Z&date=2026-12-14',
    );
    expect(parseItemLinkURI(eventURI)).toEqual({
      kind: 'event',
      targetID: 'evt_123',
      fallbackKey: 'weekly-standup@example.test',
      recurrenceID: '2026-12-14T09:00:00Z',
      date: '2026-12-14',
      rawURI: eventURI,
    });
  });

  it('ignores malformed calendar dates and oversized occurrence IDs while preserving valid event identity', () => {
    const parsed = parseItemLinkURI(
      `outpost-item://event/evt_1?uid=abc&date=2026-02-30&occ=${'x'.repeat(36)}`,
    );
    expect(parsed).toEqual({
      kind: 'event',
      targetID: 'evt_1',
      fallbackKey: 'abc',
      rawURI: 'outpost-item://event/evt_1?uid=abc',
    });
  });

  it('rejects non-item schemes (including MCP outpost://), unknown kinds, and unsafe strings', () => {
    const rejected = [
      'outpost://notes/123',
      'https://example.com',
      'javascript:alert(1)',
      'outpost-item://unknown/123',
      'outpost-item://task/',
      'outpost-item://task/T-01/extra',
      'outpost-item://task/T-01#frag',
      'outpost-item://task/%E0%A4%A',
      'outpost-item://task/T-01\n',
      'outpost-item://task/with space',
      '<outpost-item://task/T-01>',
    ];
    for (const raw of rejected) {
      expect(parseItemLinkURI(raw), raw).toBeNull();
    }
    // Angle-bracketed Markdown destination is accepted only when unescapeMarkdown is enabled.
    expect(parseItemLinkURI('<outpost-item://task/T-01>', { unescapeMarkdown: true })).toEqual({
      kind: 'task',
      targetID: 'T-01',
      rawURI: 'outpost-item://task/T-01',
    });
  });

  it('escapes Markdown link labels safely for ticket #712 reuse', () => {
    expect(escapeItemLinkLabel('Q4 [Draft]\\Plan\nUpdate')).toBe('Q4 \\[Draft\\]\\\\Plan Update');
    expect(formatItemLinkMarkdown('Budget [2026]', 'outpost-item://file/itm_1')).toBe(
      '[Budget \\[2026\\]](outpost-item://file/itm_1)',
    );
  });
});

describe('ItemLinkWidget and Styled editor integration', () => {
  it('replaces unfocused outpost-item:// links in Styled Notes and reveals source when selection touches them', () => {
    const doc = [
      'See [Dana Vance](outpost-item://contact/cnt_1) and [Q4 **Roadmap**](outpost-item://email/msg_1?mid=m1%40ex.test).',
      'Footer line',
    ].join('\n');
    const modeCompartment = new Compartment();
    const state = finishParse(
      createMarkdownEditorState({
        doc,
        mode: 'styled',
        modeCompartment,
        initialSelection: { anchor: doc.length, head: doc.length },
      }),
    );

    const widgets = visibleItemWidgets(state);
    expect(widgets).toHaveLength(2);
    expect(widgets[0]!.widget.parsed.kind).toBe('contact');
    expect(widgets[0]!.widget.plainLabel).toBe('Dana Vance');
    expect(widgets[1]!.widget.parsed.kind).toBe('email');
    expect(widgets[1]!.widget.parsed.fallbackKey).toBe('m1@ex.test');
    expect(widgets[1]!.widget.plainLabel).toBe('Q4 Roadmap');

    // Moving caret inside the first link reveals its raw Markdown source while keeping the second concealed.
    const firstFrom = widgets[0]!.from;
    const touched = state.update({ selection: EditorSelection.cursor(firstFrom + 4) }).state;
    const remaining = visibleItemWidgets(touched);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.widget.parsed.kind).toBe('email');

    // Switching to Raw mode removes all item link widgets.
    const rawState = state.update({
      effects: modeCompartment.reconfigure(createRawExtension()),
    }).state;
    expect(visibleItemWidgets(rawState)).toHaveLength(0);
  });

  it('skips code blocks, inline code, and YAML frontmatter', () => {
    const doc = [
      '---',
      'ref: "[Ignored](outpost-item://task/T-01)"',
      '---',
      '',
      'Inline `[Code](outpost-item://task/T-02)` and live [Real Task](outpost-item://task/T-03).',
      '',
      '```md',
      '[Fenced](outpost-item://task/T-04)',
      '```',
    ].join('\n');
    const state = finishParse(
      createMarkdownEditorState({
        doc,
        mode: 'styled',
        modeCompartment: new Compartment(),
        initialSelection: { anchor: doc.length, head: doc.length },
      }),
    );
    const candidates = collectItemLinkCandidates(state);
    expect(candidates.map((c) => c.parsed.targetID)).toEqual(['T-03']);
  });

  it('enables item link widgets on Scratchpad and Workbench while gating them OFF on Task descriptions', () => {
    const doc = 'Check [Kickoff](outpost-item://event/evt_1?uid=u1&date=2026-12-10)\nEnd';
    const surfaces: Array<{ surface: StandaloneEditorSurface; expected: number }> = [
      { surface: 'scratchpad', expected: 1 },
      { surface: 'workbench', expected: 1 },
      { surface: 'task', expected: 0 },
    ];
    for (const { surface, expected } of surfaces) {
      const state = finishParse(
        createStandaloneMarkdownState({
          doc,
          surface,
          initialSelection: { anchor: doc.length, head: doc.length },
        }),
      );
      expect(visibleItemWidgets(state), `surface=${surface}`).toHaveLength(expected);
    }
  });

  it('renders kind icon, label, click handler, and omits Edit button in read-only mode', () => {
    const open = vi.fn();
    const doc = 'Open [Roadmap](outpost-item://email/msg_1?mid=r1%40ex.test)\nNext';
    const state = finishParse(
      createMarkdownEditorState({
        doc,
        mode: 'styled',
        modeCompartment: new Compartment(),
        initialSelection: { anchor: doc.length, head: doc.length },
        resourceExtensions: [itemLinkScope.of({ open })],
      }),
    );
    const widget = visibleItemWidgets(state)[0]!.widget;

    const fakeDoc = {
      createElement: (tag: string) => makeFakeElement(tag),
      createElementNS: (_ns: string, tag: string) => makeFakeElement(tag),
      createTextNode: (text: string) => text,
    };
    const fakeView = {
      dom: { ownerDocument: fakeDoc },
      posAtDOM: () => 5,
    } as unknown as EditorView;

    const wrapper = widget.toDOM(fakeView) as unknown as FakeNode;
    expect(wrapper.className).toBe('cm-styled-item-link');
    expect(wrapper.dataset.itemKind).toBe('email');
    expect(wrapper.children).toHaveLength(2);
    const trigger = wrapper.children[0] as FakeNode;
    const edit = wrapper.children[1] as FakeNode;
    expect(trigger.tag).toBe('button');
    expect(trigger.dataset.itemKind).toBe('email');
    expect(fakeText(trigger)).toBe('Roadmap');
    expect((trigger.children[0] as FakeNode).attrs['data-item-icon']).toBe('email');
    expect(edit.tag).toBe('button');
    expect(edit.textContent).toBe('Edit');

    // Clicking trigger invokes scope.open with parsed URI.
    for (const fn of trigger.listeners.get('click') ?? []) {
      fn({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
    }
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'email', targetID: 'msg_1', fallbackKey: 'r1@ex.test' }),
      'Roadmap',
    );

    // Read-only widget omits the Edit button.
    const roWidget = new ItemLinkWidget(widget.parsed, widget.plainLabel, widget.labelNodes, true, {
      open,
    });
    const roWrapper = roWidget.toDOM(fakeView) as unknown as FakeNode;
    expect(roWrapper.children).toHaveLength(1);
  });
});

describe('planItemLinkNavigation and Pillar capabilities', () => {
  const base = (overrides: Partial<ItemLinkResolution>): ItemLinkResolution => ({
    status: 'live',
    kind: 'file',
    target_id: 'itm_1',
    title: 'Spec.pdf',
    canonical_uri: 'outpost-item://file/itm_1',
    ...overrides,
  });

  it('routes every live Pillar kind accurately', () => {
    expect(
      planItemLinkNavigation(base({ kind: 'contact', target_id: 'cnt_1' }), {
        kind: 'contact',
        targetID: 'cnt_1',
      }),
    ).toEqual({
      action: 'navigate',
      to: '/contacts',
      search: { contact: 'cnt_1' },
    });

    expect(
      planItemLinkNavigation(base({ kind: 'task', target_id: 'tsk_1', ref: 'T-07' }), {
        kind: 'task',
        targetID: 'T-07',
      }),
    ).toEqual({
      action: 'navigate',
      to: '/tasks/$taskRef',
      params: { taskRef: 'T-07' },
      search: {},
    });

    expect(
      planItemLinkNavigation(
        base({
          kind: 'task',
          target_id: 'tsk_sub',
          ref: 'T-08',
          parent_ref: 'T-07',
          archived: true,
        }),
        { kind: 'task', targetID: 'T-08' },
      ),
    ).toEqual({
      action: 'navigate',
      to: '/tasks/$taskRef',
      params: { taskRef: 'T-07' },
      search: { view: 'archive' },
    });

    expect(
      planItemLinkNavigation(base({ kind: 'email', target_id: 'msg_9', thread_id: 'thr_1' }), {
        kind: 'email',
        targetID: 'msg_9',
      }),
    ).toEqual({
      action: 'navigate',
      to: '/mail',
      search: { message: 'msg_9' },
    });

    expect(
      planItemLinkNavigation(base({ kind: 'email', target_id: 'drf_9', is_draft: true }), {
        kind: 'email',
        targetID: 'drf_9',
      }),
    ).toEqual({
      action: 'open-draft',
      draftID: 'drf_9',
    });

    expect(
      planItemLinkNavigation(
        base({
          kind: 'event',
          target_id: 'evt_5',
          date: '2026-12-14',
          recurrence_id: '2026-12-14T09:00:00Z',
        }),
        { kind: 'event', targetID: 'evt_5' },
      ),
    ).toEqual({
      action: 'navigate',
      to: '/calendar',
      search: {
        event: 'evt_5',
        date: '2026-12-14',
        occurrence: '2026-12-14T09:00:00Z',
        occurrenceDate: '2026-12-14',
      },
    });

    // Drive: folder vs Note in Notes/ vs standalone Markdown vs regular/hidden file
    expect(
      planItemLinkNavigation(
        base({ kind: 'file', target_id: 'itm_dir', is_folder: true, hidden: true }),
        { kind: 'file', targetID: 'itm_dir' },
      ),
    ).toEqual({
      action: 'navigate',
      to: '/drive',
      search: { folder: 'itm_dir', hidden: true },
    });

    expect(
      planItemLinkNavigation(base({ kind: 'note', target_id: 'itm_note', in_note_folder: true }), {
        kind: 'note',
        targetID: 'itm_note',
      }),
    ).toEqual({
      action: 'navigate',
      to: '/notes/$noteId',
      params: { noteId: 'itm_note' },
      search: {},
    });

    expect(
      planItemLinkNavigation(
        base({
          kind: 'note',
          target_id: 'itm_md',
          parent_id: 'itm_proj',
          in_note_folder: false,
          rel_path: 'Projects/README.md',
        }),
        { kind: 'note', targetID: 'itm_md' },
      ),
    ).toEqual({
      action: 'navigate',
      to: '/drive',
      search: { folder: 'itm_proj', file: 'itm_md' },
    });

    expect(
      planItemLinkNavigation(
        base({
          kind: 'file',
          target_id: 'itm_env',
          parent_id: 'itm_proj',
          hidden: true,
          rel_path: 'Projects/.env',
        }),
        { kind: 'file', targetID: 'itm_env' },
      ),
    ).toEqual({
      action: 'navigate',
      to: '/drive',
      search: { folder: 'itm_proj', preview: 'itm_env', hidden: true },
    });
  });

  it('routes trashed targets to Trash with a clear notice and reports deleted targets with non-destructive toast', () => {
    expect(
      planItemLinkNavigation(base({ status: 'trashed', kind: 'note', target_id: 'itm_1' }), {
        kind: 'note',
        targetID: 'itm_1',
      }),
    ).toEqual({
      action: 'navigate',
      to: '/notes',
      search: { in: 'deleted' },
      toast: 'This note is in Trash.',
    });

    expect(
      planItemLinkNavigation(
        base({ status: 'trashed', kind: 'file', target_id: 'itm_2', is_folder: false }),
        { kind: 'file', targetID: 'itm_2' },
      ),
    ).toEqual({
      action: 'navigate',
      to: '/drive',
      search: { view: 'trash' },
      toast: 'This file is in Trash.',
    });

    expect(
      planItemLinkNavigation(
        base({ status: 'trashed', kind: 'task', target_id: 'tsk_3', ref: 'T-03' }),
        { kind: 'task', targetID: 'T-03' },
      ),
    ).toEqual({
      action: 'navigate',
      to: '/tasks/$taskRef',
      params: { taskRef: 'T-03' },
      search: { view: 'trash' },
      toast: 'This task is in Trash.',
    });

    expect(
      planItemLinkNavigation(base({ status: 'trashed', kind: 'email', target_id: 'msg_4' }), {
        kind: 'email',
        targetID: 'msg_4',
      }),
    ).toEqual({
      action: 'navigate',
      to: '/mail',
      search: { message: 'msg_4' },
      toast: 'This email is in Trash.',
    });

    expect(
      planItemLinkNavigation(
        base({ status: 'deleted', kind: 'event', target_id: 'evt_gone', title: '' }),
        { kind: 'event', targetID: 'evt_gone' },
      ),
    ).toEqual({
      action: 'toast',
      message: 'This calendar event was deleted.',
      pruneRecent: true,
    });
  });

  it('detects disabled Pillars from Workspace capabilities', () => {
    const caps = { features: { mail: false, calendar: true, contacts: false, drive: false } };
    expect(isPillarDisabledInCapabilities(caps, 'email')).toBe(true);
    expect(isPillarDisabledInCapabilities(caps, 'event')).toBe(false);
    expect(isPillarDisabledInCapabilities(caps, 'contact')).toBe(true);
    expect(isPillarDisabledInCapabilities(caps, 'file')).toBe(true);
    expect(isPillarDisabledInCapabilities(caps, 'note')).toBe(true);
    expect(isPillarDisabledInCapabilities(caps, 'task')).toBe(false);
    expect(isPillarDisabledInCapabilities(undefined, 'email')).toBe(false);
  });
});
