/*
 * Live viewport & caret persistence for mounted CodeMirror 6 views.
 *
 * Keeps scroll and selection restoration smooth across CodeMirror's initial
 * viewport measurement pass without ever fighting user scroll/typing or
 * overwriting stored positions during an incomplete mount (e.g. StrictMode).
 */
import type { EditorView, ViewUpdate } from '@codemirror/view';
import { saveEditorPosition } from './resume';

export const SAVE_POSITION_DEBOUNCE_MS = 200;
const MAX_RESTORE_FRAMES = 8;
const SETTLED_FRAMES_NEEDED = 2;

export interface ScrollOffsets {
  scrollTop: number;
  scrollLeft: number;
}

export function isPageScrollEditor(view: EditorView): boolean {
  return view.dom.closest('.notes-workspace[data-phone-screen="note"]') !== null;
}

export function readEditorScroll(view: EditorView): ScrollOffsets {
  const win = view.dom.ownerDocument.defaultView;
  if (isPageScrollEditor(view) && win) {
    return {
      scrollTop: Math.max(0, win.scrollY),
      scrollLeft: Math.max(0, win.scrollX),
    };
  }
  return {
    scrollTop: Math.max(0, view.scrollDOM.scrollTop),
    scrollLeft: Math.max(0, view.scrollDOM.scrollLeft),
  };
}

export function writeEditorScroll(view: EditorView, scrollTop: number, scrollLeft: number): void {
  const top = Math.max(0, scrollTop);
  const left = Math.max(0, scrollLeft);
  const win = view.dom.ownerDocument.defaultView;
  if (isPageScrollEditor(view) && win) {
    win.scrollTo(left, top);
    return;
  }
  view.scrollDOM.scrollTop = top;
  view.scrollDOM.scrollLeft = left;
}

function readScrollMetrics(view: EditorView): { scrollHeight: number; maxTop: number; maxLeft: number } {
  const doc = view.dom.ownerDocument;
  const win = doc.defaultView;
  if (isPageScrollEditor(view) && win) {
    const scroller = doc.scrollingElement ?? doc.documentElement;
    const scrollHeight = scroller.scrollHeight;
    return {
      scrollHeight,
      maxTop: Math.max(0, scrollHeight - win.innerHeight),
      maxLeft: Math.max(0, scroller.scrollWidth - win.innerWidth),
    };
  }
  const el = view.scrollDOM;
  const scrollHeight = el.scrollHeight;
  return {
    scrollHeight,
    maxTop: Math.max(0, scrollHeight - el.clientHeight),
    maxLeft: Math.max(0, el.scrollWidth - el.clientWidth),
  };
}

export interface EditorPositionController {
  restore: (scrollTop: number, scrollLeft: number) => void;
  cancelRestore: () => void;
  onExplicitJump: () => void;
  onEditorUpdate: (update: ViewUpdate) => void;
  switchTarget: (nextUserID: string, nextItemKey: string, suppressSaveUntilInteraction?: boolean) => void;
  flush: () => void;
  dispose: () => void;
}

export interface EditorPositionControllerOptions {
  userID: string;
  itemKey: string;
  debounceMs?: number;
  /** Skip saving until the user interacts with the editor body (used when `autoFocusTitle` owns initial focus). */
  suppressSaveUntilInteraction?: boolean;
}

export function createEditorPositionController(
  view: EditorView,
  options: EditorPositionControllerOptions,
): EditorPositionController {
  let userID = options.userID;
  let itemKey = options.itemKey;
  const debounceMs = options.debounceMs ?? SAVE_POSITION_DEBOUNCE_MS;
  let suppressSaveUntilInteraction = Boolean(options.suppressSaveUntilInteraction);

  const doc = view.dom.ownerDocument;
  const win = doc.defaultView;
  let disposed = false;
  let restoring = false;
  let rafID: number | null = null;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let lastScroll: ScrollOffsets = readEditorScroll(view);

  function cancelFrame() {
    if (rafID !== null) {
      win?.cancelAnimationFrame(rafID);
      rafID = null;
    }
  }

  function clearSaveTimer() {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function cancelRestore() {
    if (!restoring && rafID === null) return;
    cancelFrame();
    restoring = false;
    if (!disposed && view.dom.isConnected) {
      lastScroll = readEditorScroll(view);
    }
  }

  function onExplicitJump() {
    suppressSaveUntilInteraction = false;
    cancelRestore();
  }

  function flush() {
    clearSaveTimer();
    if (disposed || restoring || suppressSaveUntilInteraction || !userID || !itemKey) return;
    const scroll = view.dom.isConnected ? readEditorScroll(view) : lastScroll;
    lastScroll = scroll;
    const { anchor, head } = view.state.selection.main;
    saveEditorPosition(userID, itemKey, {
      anchor,
      head,
      scrollTop: scroll.scrollTop,
      scrollLeft: scroll.scrollLeft,
    });
  }

  function scheduleSave() {
    if (disposed || restoring || suppressSaveUntilInteraction) return;
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush();
    }, debounceMs);
  }

  function restore(scrollTop: number, scrollLeft: number) {
    if (disposed) return;
    cancelRestore();
    clearSaveTimer();
    suppressSaveUntilInteraction = false;

    const targetTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
    const targetLeft = Math.max(0, Number.isFinite(scrollLeft) ? scrollLeft : 0);
    if (targetTop === 0 && targetLeft === 0) {
      writeEditorScroll(view, 0, 0);
      lastScroll = { scrollTop: 0, scrollLeft: 0 };
      return;
    }

    restoring = true;
    writeEditorScroll(view, targetTop, targetLeft);
    view.requestMeasure();

    if (!win || typeof win.requestAnimationFrame !== 'function') {
      lastScroll = readEditorScroll(view);
      restoring = false;
      return;
    }

    let frame = 0;
    let settled = 0;
    let prevHeight = readScrollMetrics(view).scrollHeight;

    const step = () => {
      rafID = null;
      if (disposed || !restoring || !view.dom.isConnected) {
        restoring = false;
        return;
      }
      frame += 1;
      writeEditorScroll(view, targetTop, targetLeft);
      view.requestMeasure();

      const current = readEditorScroll(view);
      const metrics = readScrollMetrics(view);
      const expectedTop = Math.min(targetTop, metrics.maxTop);
      const expectedLeft = Math.min(targetLeft, metrics.maxLeft);
      const reached =
        Math.abs(current.scrollTop - expectedTop) <= 1 &&
        Math.abs(current.scrollLeft - expectedLeft) <= 1;
      const heightStable = metrics.scrollHeight === prevHeight;
      prevHeight = metrics.scrollHeight;

      if (reached && heightStable) {
        settled += 1;
      } else {
        settled = 0;
      }

      if (settled >= SETTLED_FRAMES_NEEDED || frame >= MAX_RESTORE_FRAMES) {
        restoring = false;
        lastScroll = readEditorScroll(view);
        return;
      }
      rafID = win.requestAnimationFrame(step);
    };

    rafID = win.requestAnimationFrame(step);
  }

  function handleUserInput() {
    if (disposed) return;
    suppressSaveUntilInteraction = false;
    if (restoring) {
      cancelRestore();
    }
  }

  function handleWindowUserInput() {
    if (disposed || !isPageScrollEditor(view)) return;
    handleUserInput();
  }

  function handleScrollDOMScroll() {
    if (disposed || restoring || isPageScrollEditor(view)) return;
    suppressSaveUntilInteraction = false;
    lastScroll = readEditorScroll(view);
    scheduleSave();
  }

  function handleWindowScroll() {
    if (disposed || restoring || !isPageScrollEditor(view)) return;
    suppressSaveUntilInteraction = false;
    lastScroll = readEditorScroll(view);
    scheduleSave();
  }

  function handleVisibilityChange() {
    if (doc.visibilityState === 'hidden') {
      flush();
    }
  }

  function onEditorUpdate(update: ViewUpdate) {
    if (disposed || (!update.docChanged && !update.selectionSet)) return;
    const userTriggered = update.transactions.some(
      (tr) =>
        tr.isUserEvent('input') ||
        tr.isUserEvent('delete') ||
        tr.isUserEvent('select') ||
        tr.isUserEvent('move') ||
        tr.isUserEvent('undo') ||
        tr.isUserEvent('redo'),
    );
    if (userTriggered) {
      suppressSaveUntilInteraction = false;
      if (restoring) {
        cancelRestore();
      }
    }
    if (!restoring && !suppressSaveUntilInteraction) {
      scheduleSave();
    }
  }

  function switchTarget(nextUserID: string, nextItemKey: string, nextSuppress = false) {
    if (disposed) return;
    flush();
    cancelRestore();
    clearSaveTimer();
    userID = nextUserID;
    itemKey = nextItemKey;
    suppressSaveUntilInteraction = nextSuppress;
    lastScroll = readEditorScroll(view);
  }

  function dispose() {
    if (disposed) return;
    flush();
    cancelFrame();
    clearSaveTimer();
    restoring = false;
    disposed = true;
    view.scrollDOM.removeEventListener('scroll', handleScrollDOMScroll);
    view.dom.removeEventListener('wheel', handleUserInput);
    view.dom.removeEventListener('pointerdown', handleUserInput);
    view.dom.removeEventListener('touchstart', handleUserInput);
    view.dom.removeEventListener('keydown', handleUserInput);
    win?.removeEventListener('scroll', handleWindowScroll);
    win?.removeEventListener('wheel', handleWindowUserInput);
    win?.removeEventListener('touchstart', handleWindowUserInput);
    win?.removeEventListener('pagehide', flush);
    win?.removeEventListener('beforeunload', flush);
    doc.removeEventListener('visibilitychange', handleVisibilityChange);
  }

  view.scrollDOM.addEventListener('scroll', handleScrollDOMScroll, { passive: true });
  view.dom.addEventListener('wheel', handleUserInput, { passive: true });
  view.dom.addEventListener('pointerdown', handleUserInput, { passive: true });
  view.dom.addEventListener('touchstart', handleUserInput, { passive: true });
  view.dom.addEventListener('keydown', handleUserInput, { passive: true });
  win?.addEventListener('scroll', handleWindowScroll, { passive: true });
  win?.addEventListener('wheel', handleWindowUserInput, { passive: true });
  win?.addEventListener('touchstart', handleWindowUserInput, { passive: true });
  win?.addEventListener('pagehide', flush);
  win?.addEventListener('beforeunload', flush);
  doc.addEventListener('visibilitychange', handleVisibilityChange);

  return {
    restore,
    cancelRestore,
    onExplicitJump,
    onEditorUpdate,
    switchTarget,
    flush,
    dispose,
  };
}
