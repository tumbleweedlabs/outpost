import { Compartment, EditorSelection, Text } from '@codemirror/state';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIError } from '../api/result';
import * as notesApi from './api';
import {
  concealedFrontmatterMinPos,
  createMarkdownEditorState,
  defaultEditorAnchor,
} from './editor-buffer';
import { createEditorPositionController, SAVE_POSITION_DEBOUNCE_MS } from './editor-position';
import { createStandaloneMarkdownState } from './markdown-editor';
import {
  clampEditorSelection,
  clampSelectionOffset,
  editorPositionKey,
  MAX_EDITOR_POSITIONS,
  readEditorPosition,
  resolveInitialEditorPosition,
  saveEditorPosition,
  validateWarmNote,
} from './resume';

function createMemoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, String(v));
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
    clear: () => {
      data.clear();
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };
}

class FakeEventTarget {
  private listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, listener: EventListener) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener({ type } as Event);
    }
  }
}

function createFakeEditorView(options: {
  anchor?: number;
  head?: number;
  scrollTop?: number;
  scrollLeft?: number;
  scrollHeight?: number;
  clientHeight?: number;
  phonePageScroll?: boolean;
} = {}) {
  const winTarget = new FakeEventTarget();
  const docTarget = new FakeEventTarget();
  const domTarget = new FakeEventTarget();
  const scrollDOMTarget = new FakeEventTarget();

  let rafSeq = 0;
  const rafQueue = new Map<number, FrameRequestCallback>();

  const fakeWin = {
    scrollY: options.phonePageScroll ? (options.scrollTop ?? 0) : 0,
    scrollX: options.phonePageScroll ? (options.scrollLeft ?? 0) : 0,
    innerHeight: options.clientHeight ?? 600,
    innerWidth: 390,
    scrollTo: (left: number, top: number) => {
      fakeWin.scrollX = Math.max(0, left);
      fakeWin.scrollY = Math.max(0, Math.min(top, Math.max(0, scrollingElement.scrollHeight - fakeWin.innerHeight)));
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    addEventListener: (type: string, listener: EventListener) => winTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) => winTarget.removeEventListener(type, listener),
  };

  const scrollingElement = {
    scrollHeight: options.scrollHeight ?? 3000,
    scrollWidth: 390,
  };

  const fakeDoc = {
    visibilityState: 'visible' as DocumentVisibilityState,
    defaultView: fakeWin,
    scrollingElement,
    documentElement: scrollingElement,
    addEventListener: (type: string, listener: EventListener) => docTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) => docTarget.removeEventListener(type, listener),
  };

  let rawScrollTop = options.phonePageScroll ? 0 : (options.scrollTop ?? 0);
  let rawScrollLeft = options.phonePageScroll ? 0 : (options.scrollLeft ?? 0);
  const scrollDOM = {
    get scrollTop() {
      return rawScrollTop;
    },
    set scrollTop(value: number) {
      const maxTop = Math.max(0, scrollDOM.scrollHeight - scrollDOM.clientHeight);
      rawScrollTop = Math.max(0, Math.min(value, maxTop));
    },
    get scrollLeft() {
      return rawScrollLeft;
    },
    set scrollLeft(value: number) {
      const maxLeft = Math.max(0, scrollDOM.scrollWidth - scrollDOM.clientWidth);
      rawScrollLeft = Math.max(0, Math.min(value, maxLeft));
    },
    scrollHeight: options.scrollHeight ?? 3000,
    scrollWidth: 800,
    clientHeight: options.clientHeight ?? 600,
    clientWidth: 800,
    addEventListener: (type: string, listener: EventListener) => scrollDOMTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) => scrollDOMTarget.removeEventListener(type, listener),
  };

  const dom = {
    isConnected: true,
    ownerDocument: fakeDoc,
    closest: (selector: string) => (
      options.phonePageScroll && selector === '.notes-workspace[data-phone-screen="note"]' ? {} : null
    ),
    addEventListener: (type: string, listener: EventListener) => domTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) => domTarget.removeEventListener(type, listener),
  };

  const viewState = {
    selection: EditorSelection.single(options.anchor ?? 0, options.head ?? options.anchor ?? 0),
  };

  let measureCalls = 0;
  const view = {
    dom,
    scrollDOM,
    get state() {
      return viewState;
    },
    requestMeasure: () => {
      measureCalls += 1;
    },
  } as unknown as EditorView;

  return {
    view,
    viewState,
    dom,
    scrollDOM,
    fakeWin,
    fakeDoc,
    winTarget,
    docTarget,
    domTarget,
    scrollDOMTarget,
    get measureCalls() {
      return measureCalls;
    },
    setSelection(anchor: number, head = anchor) {
      viewState.selection = EditorSelection.single(anchor, head);
    },
    stepFrame() {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
      return entries.length;
    },
    flushFrames(limit = 20) {
      let ran = 0;
      while (rafQueue.size > 0 && ran < limit) {
        ran += 1;
        this.stepFrame();
      }
      return ran;
    },
  };
}

describe('editor position resume store', () => {
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('saves and reads per-user, per-item positions including reversed selections and scroll offsets', () => {
    const keyA = editorPositionKey('notes', 'note-a');
    const keyB = editorPositionKey('notes', 'note-b');

    saveEditorPosition('user-1', keyA, { anchor: 420, head: 380, scrollTop: 1245.5, scrollLeft: 18 });
    saveEditorPosition('user-1', keyB, { anchor: 90, head: 90, scrollTop: 300, scrollLeft: 0 });
    saveEditorPosition('user-2', keyA, { anchor: 12, head: 12, scrollTop: 50, scrollLeft: 0 });

    expect(readEditorPosition('user-1', keyA)).toEqual({
      anchor: 420,
      head: 380,
      scrollTop: 1245.5,
      scrollLeft: 18,
    });
    expect(readEditorPosition('user-1', keyB)).toEqual({
      anchor: 90,
      head: 90,
      scrollTop: 300,
      scrollLeft: 0,
    });
    expect(readEditorPosition('user-2', keyA)).toEqual({
      anchor: 12,
      head: 12,
      scrollTop: 50,
      scrollLeft: 0,
    });
    expect(readEditorPosition('user-2', keyB)).toBeUndefined();
  });

  it('keeps full-pane Scratchpad, Workbench Scratchpad, and regular Notes under separate keys', () => {
    const paneKey = editorPositionKey('scratchpad');
    const workbenchKey = editorPositionKey('workbench');
    const noteNamedScratchpad = editorPositionKey('notes', 'scratchpad');

    expect(new Set([paneKey, workbenchKey, noteNamedScratchpad]).size).toBe(3);

    saveEditorPosition('user-1', paneKey, { anchor: 600, head: 600, scrollTop: 950, scrollLeft: 0 });
    saveEditorPosition('user-1', workbenchKey, { anchor: 120, head: 120, scrollTop: 140, scrollLeft: 0 });
    saveEditorPosition('user-1', noteNamedScratchpad, { anchor: 25, head: 25, scrollTop: 0, scrollLeft: 0 });

    expect(readEditorPosition('user-1', paneKey)).toEqual({ anchor: 600, head: 600, scrollTop: 950, scrollLeft: 0 });
    expect(readEditorPosition('user-1', workbenchKey)).toEqual({ anchor: 120, head: 120, scrollTop: 140, scrollLeft: 0 });
    expect(readEditorPosition('user-1', noteNamedScratchpad)).toEqual({ anchor: 25, head: 25, scrollTop: 0, scrollLeft: 0 });
  });

  it('enforces bounded LRU eviction at MAX_EDITOR_POSITIONS (100), preserving recency even for numeric IDs', () => {
    expect(MAX_EDITOR_POSITIONS).toBe(100);

    // Save 100 numeric-like note IDs (`1`..`100`).
    for (let i = 1; i <= 100; i++) {
      saveEditorPosition('user-1', String(i), { anchor: i * 10, head: i * 10, scrollTop: i * 20, scrollLeft: 0 });
    }
    // Revisit `1` so it becomes the most recently used entry.
    saveEditorPosition('user-1', '1', { anchor: 999, head: 999, scrollTop: 888, scrollLeft: 0 });

    // Save 15 more entries (`101`..`115`): `2`..`16` should be evicted while `1` and `17`..`115` remain.
    for (let i = 101; i <= 115; i++) {
      saveEditorPosition('user-1', String(i), { anchor: i * 10, head: i * 10, scrollTop: i * 20, scrollLeft: 0 });
    }

    expect(readEditorPosition('user-1', '1')).toEqual({ anchor: 999, head: 999, scrollTop: 888, scrollLeft: 0 });
    for (let i = 2; i <= 16; i++) {
      expect(readEditorPosition('user-1', String(i))).toBeUndefined();
    }
    expect(readEditorPosition('user-1', '17')).toEqual({ anchor: 170, head: 170, scrollTop: 340, scrollLeft: 0 });
    expect(readEditorPosition('user-1', '115')).toEqual({ anchor: 1150, head: 1150, scrollTop: 2300, scrollLeft: 0 });

    const stored = JSON.parse(storage.getItem('outpost.notes.positions.user-1') ?? '{}') as { entries: unknown[] };
    expect(stored.entries).toHaveLength(100);
  });

  it('handles corrupt JSON and blocked localStorage without throwing', () => {
    storage.setItem('outpost.notes.positions.user-1', '{not valid json');
    expect(readEditorPosition('user-1', 'note:a')).toBeUndefined();

    storage.setItem(
      'outpost.notes.positions.user-1',
      JSON.stringify({
        v: 1,
        entries: [
          { key: 'note:bad', anchor: 'oops', head: 1, scrollTop: 0, scrollLeft: 0 },
          { key: 'note:good', anchor: 50, head: 60, scrollTop: 200, scrollLeft: 5 },
        ],
      }),
    );
    expect(readEditorPosition('user-1', 'note:bad')).toBeUndefined();
    expect(readEditorPosition('user-1', 'note:good')).toEqual({ anchor: 50, head: 60, scrollTop: 200, scrollLeft: 5 });

    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      },
    });
    expect(() => saveEditorPosition('user-1', 'note:a', { anchor: 1, head: 1, scrollTop: 10, scrollLeft: 0 })).not.toThrow();
    expect(readEditorPosition('user-1', 'note:a')).toBeUndefined();
  });
});

describe('selection clamping, frontmatter skipping, and opening precedence', () => {
  it('clamps out-of-bounds and non-finite offsets safely after external edits', () => {
    expect(clampSelectionOffset(500, 120)).toBe(120);
    expect(clampSelectionOffset(-10, 120)).toBe(0);
    expect(clampSelectionOffset(Number.NaN, 120, 25)).toBe(25);
    expect(clampSelectionOffset(10, 120, 25)).toBe(25);
    expect(clampSelectionOffset(10, 0, 25)).toBe(0);

    expect(clampEditorSelection({ anchor: 900, head: 400 }, 200, 30)).toEqual({ anchor: 200, head: 200 });
    expect(clampEditorSelection({ anchor: 5, head: 80 }, 200, 30)).toEqual({ anchor: 30, head: 80 });
    expect(clampEditorSelection({ anchor: 150, head: 100 }, 200, 0)).toEqual({ anchor: 150, head: 100 });
  });

  it('skips concealed YAML frontmatter in Styled mode while preserving offsets in Raw mode and CRLF docs', () => {
    const doc = '---\ntitle: Plan\ntags: [work]\n---\n# Plan\n\nBody paragraph here.';
    const text = Text.of(doc.split('\n'));
    const bodyStart = text.line(5).from;
    const afterTitle = text.line(6).from;

    expect(concealedFrontmatterMinPos(text, 'styled')).toBe(bodyStart);
    expect(concealedFrontmatterMinPos(text, 'raw')).toBe(0);
    expect(defaultEditorAnchor(text, 'styled')).toBe(afterTitle);
    expect(defaultEditorAnchor(text, 'raw')).toBe(0);

    // Restoring a selection that fell inside YAML frontmatter clamps past frontmatter in Styled mode.
    const styledState = createMarkdownEditorState({
      doc,
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 8, head: 14 },
    });
    expect(styledState.selection.main.anchor).toBe(bodyStart);
    expect(styledState.selection.main.head).toBe(bodyStart);

    // In Raw mode, offsets inside frontmatter are preserved verbatim.
    const rawState = createMarkdownEditorState({
      doc,
      mode: 'raw',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 8, head: 14 },
    });
    expect(rawState.selection.main.anchor).toBe(8);
    expect(rawState.selection.main.head).toBe(14);

    // Frontmatter-only document has no concealed body line, so minOffset is 0.
    const fmOnly = Text.of(['---', 'title: Only', '---']);
    expect(concealedFrontmatterMinPos(fmOnly, 'styled')).toBe(0);

    // CRLF document clamps cleanly using CodeMirror internal LF offsets.
    const crlfDoc = '---\r\ntitle: CRLF\r\n---\r\nBody line\r\nSecond line';
    const crlfState = createMarkdownEditorState({
      doc: crlfDoc,
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 4, head: 4 },
    });
    expect(crlfState.selection.main.anchor).toBe(crlfState.doc.line(4).from);
  });

  it('clamps initialSelection cleanly in createStandaloneMarkdownState', () => {
    const state = createStandaloneMarkdownState({
      doc: 'Short scratchpad',
      surface: 'scratchpad',
      initialSelection: { anchor: 500, head: 6 },
    });
    expect(state.selection.main.anchor).toBe('Short scratchpad'.length);
    expect(state.selection.main.head).toBe(6);
  });

  it('enforces strict precedence: autoFocusTitle > jumpLine > remembered > default Styled caret', () => {
    const doc = '---\ntitle: Spec\n---\n# Spec\n\nLine 6\nLine 7\nLine 8';
    const text = Text.of(doc.split('\n'));
    const minOffset = concealedFrontmatterMinPos(text, 'styled');
    const defaultAnchor = defaultEditorAnchor(text, 'styled');
    const remembered = { anchor: text.line(8).from, head: text.line(8).to, scrollTop: 640, scrollLeft: 12 };

    const base = {
      docLength: text.length,
      lineCount: text.lines,
      lineFrom: (n: number) => text.line(n).from,
      minOffset,
      defaultAnchor,
    };

    // 1. autoFocusTitle beats jumpLine, remembered, and default.
    expect(resolveInitialEditorPosition({
      ...base,
      autoFocusTitle: true,
      jumpLine: 7,
      remembered,
    })).toEqual({ kind: 'title' });

    // 2. Explicit jumpLine beats remembered and default.
    expect(resolveInitialEditorPosition({
      ...base,
      jumpLine: 7,
      remembered,
    })).toEqual({ kind: 'jump', anchor: text.line(7).from, head: text.line(7).from });

    // Out-of-range jumpLine falls through to remembered.
    expect(resolveInitialEditorPosition({
      ...base,
      jumpLine: 99,
      remembered,
    })).toEqual({
      kind: 'remembered',
      anchor: text.line(8).from,
      head: text.line(8).to,
      scrollTop: 640,
      scrollLeft: 12,
    });

    // 3. Remembered beats default, and clamps past concealed frontmatter and doc length (including topPos).
    expect(resolveInitialEditorPosition({
      ...base,
      remembered: { anchor: 4, head: 9999, scrollTop: 420, scrollLeft: 0, topPos: 2, topOffset: 9 },
    })).toEqual({
      kind: 'remembered',
      anchor: minOffset,
      head: text.length,
      scrollTop: 420,
      scrollLeft: 0,
      topPos: minOffset,
      topOffset: 9,
    });

    // 4. Default Styled initial caret skips frontmatter and leading `# Title`.
    expect(resolveInitialEditorPosition(base)).toEqual({
      kind: 'default',
      anchor: text.line(5).from,
      head: text.line(5).from,
    });
  });
});

describe('editor position persistence controller', () => {
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    vi.useFakeTimers();
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('saves debounced on scroll/selection and flushes synchronously on dispose, pagehide, and visibilitychange', () => {
    const fake = createFakeEditorView({ anchor: 10, head: 10, scrollTop: 0 });
    const key = editorPositionKey('notes', 'note-1');
    const controller = createEditorPositionController(fake.view, { userID: 'u1', itemKey: key });

    // Scroll + move selection; debounced save should not write immediately.
    fake.setSelection(240, 260);
    fake.scrollDOM.scrollTop = 780;
    fake.scrollDOMTarget.dispatch('scroll');
    expect(readEditorPosition('u1', key)).toBeUndefined();

    // After debounce interval, position is saved.
    vi.advanceTimersByTime(SAVE_POSITION_DEBOUNCE_MS);
    expect(readEditorPosition('u1', key)).toEqual({ anchor: 240, head: 260, scrollTop: 780, scrollLeft: 0 });

    // Visibility hidden flushes synchronously before debounce expires.
    fake.setSelection(500, 500);
    fake.scrollDOM.scrollTop = 1200;
    fake.scrollDOMTarget.dispatch('scroll');
    fake.fakeDoc.visibilityState = 'hidden';
    fake.docTarget.dispatch('visibilitychange');
    expect(readEditorPosition('u1', key)).toEqual({ anchor: 500, head: 500, scrollTop: 1200, scrollLeft: 0 });

    // pagehide flushes synchronously too.
    fake.setSelection(610, 610);
    fake.scrollDOM.scrollTop = 1450;
    fake.winTarget.dispatch('pagehide');
    expect(readEditorPosition('u1', key)).toEqual({ anchor: 610, head: 610, scrollTop: 1450, scrollLeft: 0 });

    // Dispose flushes latest state synchronously even without waiting for debounce.
    fake.setSelection(700, 725);
    fake.scrollDOM.scrollTop = 1700;
    controller.dispose();
    expect(readEditorPosition('u1', key)).toEqual({ anchor: 700, head: 725, scrollTop: 1700, scrollLeft: 0 });
  });

  it('does not overwrite saved scroll if disposed before restore settles (e.g. StrictMode double mount)', () => {
    const key = editorPositionKey('notes', 'note-strict');
    saveEditorPosition('u1', key, { anchor: 900, head: 900, scrollTop: 1400, scrollLeft: 0 });

    // Simulate mount where initial scrollHeight hasn't expanded yet (0 -> clamped).
    const fake = createFakeEditorView({ anchor: 900, head: 900, scrollTop: 0, scrollHeight: 600, clientHeight: 600 });
    const controller = createEditorPositionController(fake.view, { userID: 'u1', itemKey: key });
    controller.restore(1400, 0);

    // Immediate cleanup before any animation frame runs must NOT clobber 1400 with 0.
    controller.dispose();
    expect(readEditorPosition('u1', key)).toEqual({ anchor: 900, head: 900, scrollTop: 1400, scrollLeft: 0 });
  });

  it('re-applies scroll across measurement growth frames and cancels immediately on user input or explicit jump', () => {
    const key = editorPositionKey('notes', 'note-long');
    // Start with underestimated scrollHeight (like CodeMirror before wrapped lines measure).
    const fake = createFakeEditorView({ anchor: 800, head: 800, scrollTop: 0, scrollHeight: 1000, clientHeight: 600 });
    const controller = createEditorPositionController(fake.view, { userID: 'u1', itemKey: key });

    controller.restore(1600, 0);
    // Clamped initially to maxTop = 400.
    expect(fake.scrollDOM.scrollTop).toBe(400);

    // CodeMirror finishes measuring wrapped paragraphs -> scrollHeight expands to 3000.
    fake.scrollDOM.scrollHeight = 3000;
    fake.flushFrames();
    expect(fake.scrollDOM.scrollTop).toBe(1600);
    expect(fake.measureCalls).toBeGreaterThan(1);

    // Now test user wheel cancelling an active restore immediately.
    const fake2 = createFakeEditorView({ anchor: 800, head: 800, scrollTop: 0, scrollHeight: 3000, clientHeight: 600 });
    const controller2 = createEditorPositionController(fake2.view, { userID: 'u1', itemKey: key });
    controller2.restore(1600, 0);
    fake2.domTarget.dispatch('wheel');
    fake2.scrollDOM.scrollTop = 250;
    fake2.scrollDOMTarget.dispatch('scroll');
    fake2.flushFrames();
    // Restore was cancelled, so scroll stays at user's 250 rather than snapping back to 1600.
    expect(fake2.scrollDOM.scrollTop).toBe(250);
    controller2.dispose();
    expect(readEditorPosition('u1', key)?.scrollTop).toBe(250);
    controller.dispose();
  });

  it('preserves existing saved position when opened with autoFocusTitle even if programmatic scroll events fire', () => {
    const key = editorPositionKey('notes', 'note-rename');
    saveEditorPosition('u1', key, { anchor: 500, head: 500, scrollTop: 1100, scrollLeft: 0 });

    const fake = createFakeEditorView({ anchor: 0, head: 0, scrollTop: 0, phonePageScroll: true });
    const controller = createEditorPositionController(fake.view, {
      userID: 'u1',
      itemKey: key,
      suppressSaveUntilInteraction: true,
    });
    // Programmatic scroll (e.g. phone router scrolling window to 0 after Rename) must NOT lift suppression.
    fake.fakeWin.scrollTo(0, 0);
    fake.winTarget.dispatch('scroll');
    vi.advanceTimersByTime(SAVE_POSITION_DEBOUNCE_MS);
    controller.dispose();
    expect(readEditorPosition('u1', key)).toEqual({ anchor: 500, head: 500, scrollTop: 1100, scrollLeft: 0 });

    // An explicit jump (e.g. Outline click) lifts suppression and saves the jumped position.
    const fake2 = createFakeEditorView({ anchor: 0, head: 0, scrollTop: 0 });
    const controller2 = createEditorPositionController(fake2.view, {
      userID: 'u1',
      itemKey: key,
      suppressSaveUntilInteraction: true,
    });
    controller2.onExplicitJump();
    fake2.setSelection(120, 120);
    fake2.scrollDOM.scrollTop = 320;
    controller2.onEditorUpdate({
      docChanged: false,
      selectionSet: true,
      transactions: [],
    } as unknown as ViewUpdate);
    controller2.dispose();
    expect(readEditorPosition('u1', key)).toEqual({ anchor: 120, head: 120, scrollTop: 320, scrollLeft: 0 });
  });

  it('does not cancel an active restore on non-editing keydown (e.g. modifier keys or shortcuts)', () => {
    const key = editorPositionKey('notes', 'note-keydown');
    const fake = createFakeEditorView({ anchor: 800, head: 800, scrollTop: 0, scrollHeight: 1000, clientHeight: 600 });
    const controller = createEditorPositionController(fake.view, { userID: 'u1', itemKey: key });

    controller.restore(1600, 0);
    expect(fake.scrollDOM.scrollTop).toBe(400);

    // Modifier/shortcut keydown on editor DOM must not stop the restore loop.
    fake.domTarget.dispatch('keydown');
    fake.scrollDOM.scrollHeight = 3000;
    fake.flushFrames();
    expect(fake.scrollDOM.scrollTop).toBe(1600);
    controller.dispose();
  });

  it('saves and restores document-anchored topPos + topOffset across height changes', () => {
    const key = editorPositionKey('notes', 'note-anchored');
    saveEditorPosition('u1', key, { anchor: 900, head: 900, scrollTop: 1500, scrollLeft: 12, topPos: 820, topOffset: 14 });
    expect(readEditorPosition('u1', key)).toEqual({
      anchor: 900,
      head: 900,
      scrollTop: 1500,
      scrollLeft: 12,
      topPos: 820,
      topOffset: 14,
    });

    const dispatched: unknown[] = [];
    const fake = createFakeEditorView({ anchor: 900, head: 900, scrollTop: 0, scrollHeight: 3000, clientHeight: 600 });
    const viewWithAnchor = fake.view as unknown as {
      state: { doc: { length: number }; selection: EditorSelection };
      dispatch: (spec: unknown) => void;
      lineBlockAt: (pos: number) => { from: number; top: number };
      lineBlockAtHeight: (height: number) => { from: number; top: number };
      documentPadding: { top: number };
    };
    viewWithAnchor.state.doc = { length: 2000 };
    viewWithAnchor.documentPadding = { top: 4 };
    viewWithAnchor.lineBlockAt = (pos: number) => ({ from: pos, top: pos * 2 });
    viewWithAnchor.lineBlockAtHeight = (height: number) => ({ from: Math.floor(height / 2), top: Math.floor(height / 2) * 2 });
    viewWithAnchor.dispatch = (spec: unknown) => {
      dispatched.push(spec);
      fake.scrollDOM.scrollTop = 1654;
    };

    const controller = createEditorPositionController(fake.view, { userID: 'u1', itemKey: key });
    controller.restore(1500, 0, { topPos: 820, topOffset: 14 });
    fake.flushFrames();
    expect(dispatched.length).toBeGreaterThanOrEqual(1);
    expect(fake.scrollDOM.scrollTop).toBe(1654);

    // Dispose records updated topPos/topOffset alongside scrollTop.
    controller.dispose();
    const saved = readEditorPosition('u1', key);
    expect(saved?.scrollTop).toBe(1654);
    expect(saved?.topPos).toBe(825);
    expect(saved?.topOffset).toBe(0);
  });

  it('flushes the previous document before switching targets and tracks window scroll on phone note screens', () => {
    const keyA = editorPositionKey('notes', 'note-phone-a');
    const keyB = editorPositionKey('notes', 'note-phone-b');
    const fake = createFakeEditorView({
      anchor: 333,
      head: 333,
      scrollTop: 840,
      scrollHeight: 3000,
      clientHeight: 700,
      phonePageScroll: true,
    });

    const controller = createEditorPositionController(fake.view, { userID: 'u1', itemKey: keyA });
    fake.fakeWin.scrollTo(0, 920);
    fake.winTarget.dispatch('scroll');
    controller.switchTarget('u1', keyB);
    expect(readEditorPosition('u1', keyA)).toEqual({ anchor: 333, head: 333, scrollTop: 920, scrollLeft: 0 });

    controller.restore(450, 0);
    fake.flushFrames();
    expect(fake.fakeWin.scrollY).toBe(450);
    controller.dispose();
    expect(readEditorPosition('u1', keyB)).toEqual({ anchor: 333, head: 333, scrollTop: 450, scrollLeft: 0 });
  });
});

describe('validateWarmNote', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns true for notes still in a Notes folder, false on 404/410 or moved out, and rethrows transient errors', async () => {
    const signal = new AbortController().signal;

    vi.spyOn(notesApi, 'getNoteRequest').mockResolvedValueOnce({ in_note_folder: true } as notesApi.NoteDocument);
    await expect(validateWarmNote('itm_ok', signal)).resolves.toBe(true);

    vi.spyOn(notesApi, 'getNoteRequest').mockResolvedValueOnce({ in_note_folder: false } as notesApi.NoteDocument);
    await expect(validateWarmNote('itm_moved', signal)).resolves.toBe(false);

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(new APIError(404, 'not_found', 'Note not found'));
    await expect(validateWarmNote('itm_missing', signal)).resolves.toBe(false);

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(new APIError(410, 'gone', 'Gone'));
    await expect(validateWarmNote('itm_gone', signal)).resolves.toBe(false);

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(new APIError(502, 'bad_gateway', 'Restarting'));
    await expect(validateWarmNote('itm_502', signal)).rejects.toMatchObject({ status: 502 });

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(validateWarmNote('itm_offline', signal)).rejects.toThrow('Failed to fetch');
  });
});
