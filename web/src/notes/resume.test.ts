import { Compartment, EditorSelection, Text } from '@codemirror/state';
import type { EditorView, ViewUpdate } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { APIError } from '../api/result';
import { createWebQueryClient, setWorkspaceSSETokenHealthy } from '../routing/query-client';
import * as notesApi from './api';
import {
  concealedFrontmatterMinPos,
  createMarkdownEditorState,
  defaultEditorAnchor,
} from './editor-buffer';
import { createEditorActivityScrollPreserver } from './editor-position';
import { createStandaloneMarkdownState } from './markdown-editor';
import {
  clampEditorSelection,
  clampSelectionOffset,
  noteToResume,
  resolveInitialEditorPosition,
  retireLegacyEditorPositions,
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

function createFakeEditorView(
  options: {
    anchor?: number;
    head?: number;
    scrollTop?: number;
    scrollLeft?: number;
    scrollHeight?: number;
    clientHeight?: number;
    phonePageScroll?: boolean;
  } = {},
) {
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
      fakeWin.scrollY = Math.max(
        0,
        Math.min(top, Math.max(0, scrollingElement.scrollHeight - fakeWin.innerHeight)),
      );
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue.delete(id);
    },
    addEventListener: (type: string, listener: EventListener) =>
      winTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) =>
      winTarget.removeEventListener(type, listener),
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
    addEventListener: (type: string, listener: EventListener) =>
      docTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) =>
      docTarget.removeEventListener(type, listener),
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
    addEventListener: (type: string, listener: EventListener) =>
      scrollDOMTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) =>
      scrollDOMTarget.removeEventListener(type, listener),
  };

  const dom = {
    isConnected: true,
    clientHeight: options.clientHeight ?? 600,
    clientWidth: 800,
    ownerDocument: fakeDoc,
    closest: (selector: string) =>
      options.phonePageScroll && selector === '.notes-workspace[data-phone-screen="note"]'
        ? {}
        : null,
    addEventListener: (type: string, listener: EventListener) =>
      domTarget.addEventListener(type, listener),
    removeEventListener: (type: string, listener: EventListener) =>
      domTarget.removeEventListener(type, listener),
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

describe('retired localStorage editor positions cleanup', () => {
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes legacy outpost.notes.positions.<userID> without disturbing outpost.notes.last.<userID> or other users', () => {
    storage.setItem(
      'outpost.notes.positions.user-1',
      JSON.stringify({
        v: 1,
        entries: [{ key: 'note:a', anchor: 50, head: 50, scrollTop: 900, scrollLeft: 0 }],
      }),
    );
    storage.setItem('outpost.notes.positions.user-2', JSON.stringify({ v: 1, entries: [] }));
    storage.setItem('outpost.notes.last.user-1', JSON.stringify({ note: 'itm_1' }));

    retireLegacyEditorPositions('user-1');

    expect(storage.getItem('outpost.notes.positions.user-1')).toBeNull();
    expect(storage.getItem('outpost.notes.positions.user-2')).not.toBeNull();
    expect(storage.getItem('outpost.notes.last.user-1')).toBe(JSON.stringify({ note: 'itm_1' }));
  });

  it('ignores empty userID and blocked localStorage without throwing', () => {
    vi.stubGlobal('localStorage', {
      removeItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => retireLegacyEditorPositions('')).not.toThrow();
    expect(() => retireLegacyEditorPositions('user-1')).not.toThrow();
  });
});

describe('selection clamping, frontmatter skipping, and fresh-open precedence', () => {
  it('clamps out-of-bounds and non-finite offsets safely after external edits', () => {
    expect(clampSelectionOffset(500, 120)).toBe(120);
    expect(clampSelectionOffset(-10, 120)).toBe(0);
    expect(clampSelectionOffset(Number.NaN, 120, 25)).toBe(25);
    expect(clampSelectionOffset(10, 120, 25)).toBe(25);
    expect(clampSelectionOffset(10, 0, 25)).toBe(0);

    expect(clampEditorSelection({ anchor: 900, head: 400 }, 200, 30)).toEqual({
      anchor: 200,
      head: 200,
    });
    expect(clampEditorSelection({ anchor: 5, head: 80 }, 200, 30)).toEqual({
      anchor: 30,
      head: 80,
    });
    expect(clampEditorSelection({ anchor: 150, head: 100 }, 200, 0)).toEqual({
      anchor: 150,
      head: 100,
    });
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

    const styledState = createMarkdownEditorState({
      doc,
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 8, head: 14 },
    });
    expect(styledState.selection.main.anchor).toBe(bodyStart);
    expect(styledState.selection.main.head).toBe(bodyStart);

    const rawState = createMarkdownEditorState({
      doc,
      mode: 'raw',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 8, head: 14 },
    });
    expect(rawState.selection.main.anchor).toBe(8);
    expect(rawState.selection.main.head).toBe(14);

    const fmOnly = Text.of(['---', 'title: Only', '---']);
    expect(concealedFrontmatterMinPos(fmOnly, 'styled')).toBe(0);

    const crlfDoc = '---\r\ntitle: CRLF\r\n---\r\nBody line\r\nSecond line';
    const crlfState = createMarkdownEditorState({
      doc: crlfDoc,
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: 4, head: 4 },
    });
    expect(crlfState.selection.main.anchor).toBe(crlfState.doc.line(4).from);
  });

  it('starts createStandaloneMarkdownState cleanly at offset 0 on fresh opens', () => {
    const state = createStandaloneMarkdownState({
      doc: 'Long scratchpad content\nLine 2\nLine 3',
      surface: 'scratchpad',
    });
    expect(state.selection.main.anchor).toBe(0);
    expect(state.selection.main.head).toBe(0);
  });

  it('enforces fresh-open precedence: autoFocusTitle > jumpLine > default top of note (no remembered position)', () => {
    const doc = '---\ntitle: Spec\n---\n# Spec\n\nLine 6\nLine 7\nLine 8';
    const text = Text.of(doc.split('\n'));
    const minOffset = concealedFrontmatterMinPos(text, 'styled');
    const defaultAnchor = defaultEditorAnchor(text, 'styled');

    const base = {
      docLength: text.length,
      lineCount: text.lines,
      lineFrom: (n: number) => text.line(n).from,
      minOffset,
      defaultAnchor,
    };

    expect(resolveInitialEditorPosition({ ...base, autoFocusTitle: true, jumpLine: 7 })).toEqual({
      kind: 'title',
    });
    expect(resolveInitialEditorPosition({ ...base, jumpLine: 7 })).toEqual({
      kind: 'jump',
      anchor: text.line(7).from,
      head: text.line(7).from,
    });
    expect(resolveInitialEditorPosition({ ...base, jumpLine: 99 })).toEqual({
      kind: 'default',
      anchor: text.line(5).from,
      head: text.line(5).from,
    });
    expect(resolveInitialEditorPosition(base)).toEqual({
      kind: 'default',
      anchor: text.line(5).from,
      head: text.line(5).from,
    });
  });
});

describe('in-memory Activity scroll preserver', () => {
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps scroll and document-anchored topPos strictly in memory, survives display: none reset, and calls view.requestMeasure() on reveal', () => {
    const dispatched: unknown[] = [];
    const fake = createFakeEditorView({
      anchor: 900,
      head: 900,
      scrollTop: 0,
      scrollHeight: 3000,
      clientHeight: 600,
    });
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
    viewWithAnchor.lineBlockAtHeight = (height: number) => ({
      from: Math.floor(height / 2),
      top: Math.floor(height / 2) * 2,
    });
    viewWithAnchor.dispatch = (spec: unknown) => {
      dispatched.push(spec);
      fake.scrollDOM.scrollTop = 1600;
    };

    const preserver = createEditorActivityScrollPreserver(fake.view);
    preserver.attach();

    // User scrolls to 1600.
    fake.scrollDOM.scrollTop = 1600;
    fake.scrollDOMTarget.dispatch('scroll');
    expect(preserver.getSnapshot()).toEqual({
      scrollTop: 1600,
      scrollLeft: 0,
      anchor: { topPos: 798, topOffset: 0 },
    });
    // Zero localStorage writes.
    expect(storage.length).toBe(0);

    // Simulate Chromium applying `display: none` BEFORE captureAndDetach runs:
    // clientHeight/clientWidth drop to 0 and scrollTop resets to 0.
    fake.scrollDOM.clientHeight = 0;
    fake.scrollDOM.clientWidth = 0;
    fake.scrollDOM.scrollTop = 0;
    preserver.captureAndDetach();

    // Saved snapshot must NOT be clobbered by the display: none reset!
    expect(preserver.getSnapshot()?.scrollTop).toBe(1600);

    // Simulate Activity reveal: layout box returns, scrollTop starts at 0.
    fake.scrollDOM.clientHeight = 600;
    fake.scrollDOM.clientWidth = 800;
    fake.scrollDOM.scrollTop = 0;
    const measuresBefore = fake.measureCalls;

    preserver.restoreOnReveal();
    expect(fake.measureCalls).toBeGreaterThan(measuresBefore);
    fake.flushFrames();
    expect(dispatched.length).toBeGreaterThanOrEqual(1);
    expect(fake.scrollDOM.scrollTop).toBe(1600);
    expect(storage.length).toBe(0);

    preserver.dispose();
  });

  it('calls view.requestMeasure() on reveal even when scrolled at top, and cancels active restore on user wheel or user edit', () => {
    const fake = createFakeEditorView({
      anchor: 0,
      head: 0,
      scrollTop: 0,
      scrollHeight: 1000,
      clientHeight: 600,
    });
    const preserver = createEditorActivityScrollPreserver(fake.view);
    preserver.attach();
    preserver.captureAndDetach();
    preserver.restoreOnReveal();
    expect(fake.measureCalls).toBeGreaterThanOrEqual(1);

    // Scroll deep, hide, reveal with underestimated initial height, then expand height.
    fake.scrollDOM.scrollHeight = 3000;
    fake.scrollDOM.scrollTop = 1600;
    fake.scrollDOMTarget.dispatch('scroll');
    preserver.captureAndDetach();

    fake.scrollDOM.scrollHeight = 1000;
    fake.scrollDOM.scrollTop = 0;
    preserver.restoreOnReveal();
    expect(fake.scrollDOM.scrollTop).toBe(400);

    fake.scrollDOM.scrollHeight = 3000;
    fake.flushFrames();
    expect(fake.scrollDOM.scrollTop).toBe(1600);

    // User wheel cancels an active restore immediately.
    preserver.captureAndDetach();
    fake.scrollDOM.scrollTop = 0;
    preserver.restoreOnReveal();
    fake.domTarget.dispatch('wheel');
    fake.scrollDOM.scrollTop = 250;
    fake.scrollDOMTarget.dispatch('scroll');
    fake.flushFrames();
    expect(fake.scrollDOM.scrollTop).toBe(250);

    // User-triggered editor update cancels active restore too.
    preserver.captureAndDetach();
    fake.scrollDOM.scrollTop = 0;
    preserver.restoreOnReveal();
    preserver.onEditorUpdate({
      docChanged: true,
      selectionSet: true,
      transactions: [{ isUserEvent: (kind: string) => kind === 'input' }],
    } as unknown as ViewUpdate);
    fake.scrollDOM.scrollTop = 100;
    fake.flushFrames();
    expect(fake.scrollDOM.scrollTop).toBe(100);

    // Reset clears saved snapshot (for switching documents inside one view).
    preserver.reset();
    expect(preserver.getSnapshot()).toBeNull();
    preserver.dispose();
  });

  it('preserves window scroll on phone page-scroll editors across Activity hide and reveal', () => {
    const fake = createFakeEditorView({
      anchor: 333,
      head: 333,
      scrollTop: 920,
      scrollHeight: 3000,
      clientHeight: 700,
      phonePageScroll: true,
    });

    const preserver = createEditorActivityScrollPreserver(fake.view);
    preserver.attach();
    fake.fakeWin.scrollTo(0, 920);
    fake.winTarget.dispatch('scroll');

    // Simulate display: none hide on phone.
    fake.dom.clientHeight = 0;
    fake.dom.clientWidth = 0;
    fake.fakeWin.scrollTo(0, 0);
    preserver.captureAndDetach();
    expect(preserver.getSnapshot()?.scrollTop).toBe(920);

    // Reveal restores window scroll.
    fake.dom.clientHeight = 700;
    fake.dom.clientWidth = 390;
    preserver.restoreOnReveal();
    fake.flushFrames();
    expect(fake.fakeWin.scrollY).toBe(920);
    preserver.dispose();
  });
});

describe('validateWarmNote', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns true for notes still in a Notes folder, false on 404/410 or moved out, and rethrows transient errors', async () => {
    const signal = new AbortController().signal;

    vi.spyOn(notesApi, 'getNoteRequest').mockResolvedValueOnce({
      in_note_folder: true,
    } as notesApi.NoteDocument);
    await expect(validateWarmNote('itm_ok', signal)).resolves.toBe(true);

    vi.spyOn(notesApi, 'getNoteRequest').mockResolvedValueOnce({
      in_note_folder: false,
    } as notesApi.NoteDocument);
    await expect(validateWarmNote('itm_moved', signal)).resolves.toBe(false);

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(
      new APIError(404, 'not_found', 'Note not found'),
    );
    await expect(validateWarmNote('itm_missing', signal)).resolves.toBe(false);

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(new APIError(410, 'gone', 'Gone'));
    await expect(validateWarmNote('itm_gone', signal)).resolves.toBe(false);

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(
      new APIError(502, 'bad_gateway', 'Restarting'),
    );
    await expect(validateWarmNote('itm_502', signal)).rejects.toMatchObject({ status: 502 });

    vi.spyOn(notesApi, 'getNoteRequest').mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(validateWarmNote('itm_offline', signal)).rejects.toThrow('Failed to fetch');
  });
});

describe('noteToResume cache fast path', () => {
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves the newest note from fresh prewarmed QueryClient data with healthy SSE and falls back when stale, SSE-down, or empty', async () => {
    const qc = createWebQueryClient();
    const userID = 'usr_notes_warm';
    const sseToken = Symbol('notes-resume-sse');
    const getSpy = vi.spyOn(apiClient, 'GET');
    const getNoteSpy = vi.spyOn(notesApi, 'getNoteRequest');
    const allListKey = [
      'notes',
      userID,
      'list',
      {
        view: 'all',
        parentID: null,
        sort: 'modified',
        direct: false,
        preview: true,
        pinned: false,
        serverRecent: false,
      },
    ] as const;

    try {
      setWorkspaceSSETokenHealthy(sseToken, true);
      qc.setQueryData(allListKey, {
        pages: [
          {
            items: [
              { id: 'itm_older', modified_at: '2026-12-20T10:00:00Z' },
              { id: 'itm_newest', modified_at: '2026-12-24T15:00:00Z' },
            ],
          },
        ],
        pageParams: [undefined],
      });

      const picked = await noteToResume(userID, new AbortController().signal, qc);
      expect(picked).toEqual({ note: 'itm_newest' });
      expect(getSpy).not.toHaveBeenCalled();

      // Remembered last note prewarmed in QueryClient resolves with 0 HTTP requests while fresh & SSE healthy.
      storage.setItem(
        `outpost.notes.last.${userID}`,
        JSON.stringify({ note: 'itm_saved', in: 'all' }),
      );
      qc.setQueryData(['notes', userID, 'note', 'itm_saved'], {
        id: 'itm_saved',
        in_note_folder: true,
      });
      const remembered = await noteToResume(userID, new AbortController().signal, qc);
      expect(remembered).toEqual({ note: 'itm_saved', in: 'all' });
      expect(getNoteSpy).not.toHaveBeenCalled();
      expect(getSpy).not.toHaveBeenCalled();

      // When SSE is unhealthy (e.g. cold reload before SSE connects), cached data is stale -> falls back to server!
      setWorkspaceSSETokenHealthy(sseToken, false);
      getNoteSpy.mockResolvedValueOnce({
        id: 'itm_saved',
        in_note_folder: true,
      } as notesApi.NoteDocument);
      const validated = await noteToResume(userID, new AbortController().signal, qc);
      expect(validated).toEqual({ note: 'itm_saved', in: 'all' });
      expect(getNoteSpy).toHaveBeenCalledTimes(1);

      // Empty cached list also falls back to server even when SSE is healthy.
      setWorkspaceSSETokenHealthy(sseToken, true);
      storage.removeItem(`outpost.notes.last.${userID}`);
      qc.setQueryData(allListKey, { pages: [{ items: [] }], pageParams: [undefined] });
      getSpy.mockResolvedValueOnce({
        data: { items: [{ id: 'itm_server', modified_at: '2026-12-24T16:00:00Z' }] },
        response: new Response(null, { status: 200 }),
      } as never);
      const fromServer = await noteToResume(userID, new AbortController().signal, qc);
      expect(fromServer).toEqual({ note: 'itm_server' });
      expect(getSpy).toHaveBeenCalledTimes(1);
    } finally {
      setWorkspaceSSETokenHealthy(sseToken, false);
      qc.clear();
    }
  });
});
