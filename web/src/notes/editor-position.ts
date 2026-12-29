/*
 * In-memory CodeMirror 6 scroll & document-anchor preserver for React 19
 * `<Activity>` hide/reveal cycles.
 *
 * Keeps no persistent localStorage state: fresh Note and Scratchpad opens always
 * start at the top, while switching Apps preserves exact viewport scroll across
 * Chromium's `display: none` layout-box teardown and calls `view.requestMeasure()`
 * on reveal.
 */
import { EditorView, type ViewUpdate } from '@codemirror/view';
import {
  clampSelectionOffset,
  isPageScrollEditor,
  readEditorScroll,
  writeEditorScroll,
  type ScrollAnchor,
} from '@outpost/notes-editor-core';

export {
  isPageScrollEditor,
  readEditorScroll,
  writeEditorScroll,
  type ScrollAnchor,
  type ScrollOffsets,
} from '@outpost/notes-editor-core';

const MAX_RESTORE_FRAMES = 8;
const SETTLED_FRAMES_NEEDED = 2;

export interface EditorScrollSnapshot {
  scrollTop: number;
  scrollLeft: number;
  anchor?: ScrollAnchor;
}

export interface EditorActivityScrollPreserver {
  attach: () => void;
  captureAndDetach: () => void;
  restoreOnReveal: () => void;
  reset: () => void;
  cancelRestore: () => void;
  onEditorUpdate: (update: ViewUpdate) => void;
  getSnapshot: () => EditorScrollSnapshot | null;
  dispose: () => void;
}

function hasLiveLayout(view: EditorView): boolean {
  if (!view.dom.isConnected) return false;
  if (isPageScrollEditor(view)) {
    const height = view.dom.clientHeight;
    const width = view.dom.clientWidth;
    // In real browsers, `display: none` sets both clientWidth and clientHeight to 0.
    return height > 0 || width > 0;
  }
  return view.scrollDOM.clientHeight > 0 || view.scrollDOM.clientWidth > 0;
}

function writeEditorScrollLeft(view: EditorView, scrollLeft: number): void {
  const left = Math.max(0, scrollLeft);
  const win = view.dom.ownerDocument.defaultView;
  if (isPageScrollEditor(view) && win) {
    if (Math.abs(win.scrollX - left) > 1) {
      win.scrollTo(left, win.scrollY);
    }
    return;
  }
  if (Math.abs(view.scrollDOM.scrollLeft - left) > 1) {
    view.scrollDOM.scrollLeft = left;
  }
}

function readTopAnchor(view: EditorView, scrollTop: number): ScrollAnchor | undefined {
  if (scrollTop <= 0 || typeof view.lineBlockAtHeight !== 'function') return undefined;
  try {
    let docOffset: number;
    if (isPageScrollEditor(view)) {
      const docTop = view.documentTop;
      if (typeof docTop !== 'number' || !Number.isFinite(docTop) || docTop >= 0) {
        return undefined;
      }
      docOffset = -docTop;
    } else {
      const paddingTop = view.documentPadding?.top ?? 0;
      if (scrollTop <= paddingTop) return undefined;
      docOffset = scrollTop - paddingTop;
    }
    const block = view.lineBlockAtHeight(docOffset);
    return {
      topPos: block.from,
      topOffset: Math.max(0, docOffset - block.top),
    };
  } catch {
    return undefined;
  }
}

function readScrollMetrics(view: EditorView): {
  scrollHeight: number;
  maxTop: number;
  maxLeft: number;
} {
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

export function createEditorActivityScrollPreserver(
  view: EditorView,
): EditorActivityScrollPreserver {
  const doc = view.dom.ownerDocument;
  const win = doc.defaultView;
  let disposed = false;
  let attached = false;
  let restoring = false;
  let rafID: number | null = null;
  let snapshot: EditorScrollSnapshot | null = null;

  function cancelFrame() {
    if (rafID !== null) {
      win?.cancelAnimationFrame(rafID);
      rafID = null;
    }
  }

  function captureLiveSnapshot() {
    if (disposed || !hasLiveLayout(view)) return;
    const { scrollTop, scrollLeft } = readEditorScroll(view);
    const anchor = readTopAnchor(view, scrollTop);
    snapshot = anchor ? { scrollTop, scrollLeft, anchor } : { scrollTop, scrollLeft };
  }

  function cancelRestore() {
    if (!restoring && rafID === null) return;
    cancelFrame();
    restoring = false;
    captureLiveSnapshot();
  }

  function handleUserInput() {
    if (disposed) return;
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
    captureLiveSnapshot();
  }

  function handleWindowScroll() {
    if (disposed || restoring || !isPageScrollEditor(view)) return;
    captureLiveSnapshot();
  }

  function attach() {
    if (disposed || attached) return;
    attached = true;
    view.scrollDOM.addEventListener('scroll', handleScrollDOMScroll, { passive: true });
    view.dom.addEventListener('wheel', handleUserInput, { passive: true });
    view.dom.addEventListener('pointerdown', handleUserInput, { passive: true });
    view.dom.addEventListener('touchstart', handleUserInput, { passive: true });
    win?.addEventListener('scroll', handleWindowScroll, { passive: true });
    win?.addEventListener('wheel', handleWindowUserInput, { passive: true });
    win?.addEventListener('touchstart', handleWindowUserInput, { passive: true });
  }

  function detach() {
    if (!attached) return;
    attached = false;
    view.scrollDOM.removeEventListener('scroll', handleScrollDOMScroll);
    view.dom.removeEventListener('wheel', handleUserInput);
    view.dom.removeEventListener('pointerdown', handleUserInput);
    view.dom.removeEventListener('touchstart', handleUserInput);
    win?.removeEventListener('scroll', handleWindowScroll);
    win?.removeEventListener('wheel', handleWindowUserInput);
    win?.removeEventListener('touchstart', handleWindowUserInput);
  }

  function captureAndDetach() {
    if (disposed) return;
    if (!restoring) {
      captureLiveSnapshot();
    }
    cancelFrame();
    restoring = false;
    detach();
  }

  function restoreOnReveal() {
    if (disposed) return;
    attach();
    cancelFrame();
    restoring = false;
    view.requestMeasure();

    const saved = snapshot;
    if (!saved) return;

    const targetTop = Math.max(0, Number.isFinite(saved.scrollTop) ? saved.scrollTop : 0);
    const targetLeft = Math.max(0, Number.isFinite(saved.scrollLeft) ? saved.scrollLeft : 0);
    if (targetTop === 0 && targetLeft === 0) return;

    const anchor = saved.anchor;
    const useAnchor =
      anchor !== undefined &&
      targetTop > 0 &&
      typeof view.dispatch === 'function' &&
      typeof view.lineBlockAt === 'function';

    restoring = true;

    if (useAnchor) {
      const clampedPos = clampSelectionOffset(anchor.topPos, view.state.doc.length, 0);
      const yMargin = -Math.max(0, Number.isFinite(anchor.topOffset) ? anchor.topOffset : 0);
      const applyAnchor = () => {
        view.dispatch({
          effects: EditorView.scrollIntoView(clampedPos, { y: 'start', yMargin }),
        });
        if (targetLeft > 0) writeEditorScrollLeft(view, targetLeft);
        view.requestMeasure();
      };

      applyAnchor();

      if (!win || typeof win.requestAnimationFrame !== 'function') {
        restoring = false;
        captureLiveSnapshot();
        return;
      }

      let frame = 0;
      let settled = 0;
      let prevTop = readEditorScroll(view).scrollTop;
      let prevHeight = readScrollMetrics(view).scrollHeight;

      const step = () => {
        rafID = null;
        if (disposed || !restoring || !view.dom.isConnected) {
          restoring = false;
          return;
        }
        frame += 1;
        const current = readEditorScroll(view);
        const metrics = readScrollMetrics(view);
        const topStable = Math.abs(current.scrollTop - prevTop) <= 1;
        const heightStable = metrics.scrollHeight === prevHeight;

        if (
          frame === 1 ||
          !heightStable ||
          (current.scrollTop === 0 && targetTop > 0 && metrics.maxTop > 0)
        ) {
          applyAnchor();
        } else if (targetLeft > 0) {
          writeEditorScrollLeft(view, targetLeft);
        }

        const after = readEditorScroll(view);
        const afterMetrics = readScrollMetrics(view);
        const leftReached =
          Math.abs(after.scrollLeft - Math.min(targetLeft, afterMetrics.maxLeft)) <= 1;
        if (frame > 1 && topStable && heightStable && leftReached) {
          settled += 1;
        } else {
          settled = 0;
        }
        prevTop = after.scrollTop;
        prevHeight = afterMetrics.scrollHeight;

        if (settled >= SETTLED_FRAMES_NEEDED || frame >= MAX_RESTORE_FRAMES) {
          restoring = false;
          captureLiveSnapshot();
          return;
        }
        rafID = win.requestAnimationFrame(step);
      };

      rafID = win.requestAnimationFrame(step);
      return;
    }

    writeEditorScroll(view, targetTop, targetLeft);
    view.requestMeasure();

    if (!win || typeof win.requestAnimationFrame !== 'function') {
      restoring = false;
      captureLiveSnapshot();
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
        captureLiveSnapshot();
        return;
      }
      rafID = win.requestAnimationFrame(step);
    };

    rafID = win.requestAnimationFrame(step);
  }

  function onEditorUpdate(update: ViewUpdate) {
    if (disposed || !restoring || (!update.docChanged && !update.selectionSet)) return;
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
      cancelRestore();
    }
  }

  function reset() {
    cancelFrame();
    restoring = false;
    snapshot = null;
  }

  function dispose() {
    if (disposed) return;
    cancelFrame();
    restoring = false;
    disposed = true;
    detach();
    snapshot = null;
  }

  return {
    attach,
    captureAndDetach,
    restoreOnReveal,
    reset,
    cancelRestore,
    onEditorUpdate,
    getSnapshot: () => snapshot,
    dispose,
  };
}
