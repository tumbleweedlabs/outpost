/*
 * Shared Mail Composer & SignatureEditor integration for :shortcode: emoji
 * autocomplete. Imports strictly from ../../components/emoji (never
 * codemirror-emoji.ts) so /mail never pulls @codemirror/*.
 */
import { Extension, type Editor } from '@tiptap/react';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  EmojiShortcodeMenu,
  findShortcodeTrigger,
  useEmojiShortcodeMenu,
  type EmojiShortcodeMenuController,
} from '../../components/emoji';

export const EMOJI_INSERT_META = 'composeEmojiInsert';
export const TIPTAP_EMOJI_SHORTCODE_PRIORITY = 1100;

/**
 * Returns the editor element for Base UI `finalFocus` only when focus is still
 * inside the emoji picker, on its trigger button, on the editor itself, or on
 * `document.body`. If the user intentionally clicked/tabbed into another field
 * (such as Subject or To), returns `false` so focus is not pulled back.
 */
export function resolveEmojiPickerFinalFocus(editorEl: HTMLElement | null): HTMLElement | boolean {
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    active !== document.body &&
    active !== editorEl &&
    !active.closest('.emoji-picker-popover') &&
    active.dataset.testid !== 'compose-insert-emoji'
  ) {
    return false;
  }
  return editorEl ?? true;
}

export const emojiShortcodePluginKey = new PluginKey<PluginTrackerState>('composeEmojiShortcode');

export type TipTapInputKind = 'none' | 'typing' | 'selection' | 'non-typing-doc';

interface PluginTrackerState {
  readonly lastInputKind: TipTapInputKind;
  readonly seq: number;
}

/**
 * Classifies a ProseMirror transaction so :shortcode: autocomplete opens only
 * on user typing/deleting — never on caret moves, paste, drop, cut, undo/redo,
 * programmatic setContent, or emoji insertion itself.
 */
export function classifyTipTapTransaction(tr: Transaction): TipTapInputKind {
  if (!tr.docChanged && !tr.selectionSet) return 'none';
  if (!tr.docChanged) return 'selection';
  const uiEvent = tr.getMeta('uiEvent');
  const isNonTyping =
    Boolean(tr.getMeta('paste')) ||
    uiEvent === 'paste' ||
    uiEvent === 'drop' ||
    uiEvent === 'cut' ||
    isHistoryTransaction(tr) ||
    tr.getMeta('addToHistory') === false ||
    Boolean(tr.getMeta('preventUpdate')) ||
    Boolean(tr.getMeta(EMOJI_INSERT_META));
  return isNonTyping ? 'non-typing-doc' : 'typing';
}

export interface AnchorRect {
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
}

export interface TipTapBlockContext {
  readonly text: string;
  readonly cursorIndex: number;
  readonly blockStart: number;
  readonly offsetToDocPos: readonly number[];
}

interface BlockMap {
  readonly blockStart: number;
  readonly offsetToDocPos: readonly number[];
}

/**
 * Returns true when the cursor sits inside a code block or inline code mark,
 * where :shortcode: autocomplete must stay strictly disabled.
 */
export function isTipTapCodeContext(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth >= 0; depth--) {
    const node = $from.node(depth);
    if (node.type.name === 'codeBlock' || Boolean(node.type.spec.code)) {
      return true;
    }
  }
  const activeMarks = state.storedMarks ?? $from.marks();
  if (activeMarks.some((mark) => mark.type.name === 'code')) {
    return true;
  }
  if ($from.nodeBefore?.marks.some((mark) => mark.type.name === 'code')) {
    return true;
  }
  return false;
}

/**
 * Extracts the current textblock's plain text and UTF-16 offset -> ProseMirror
 * document position mapping for :shortcode: detection. Returns null when the
 * selection is non-empty, not inside a textblock, or inside code/codeBlock.
 */
export function extractTipTapBlockContext(state: EditorState): TipTapBlockContext | null {
  if (!state.selection.empty || isTipTapCodeContext(state)) return null;
  const { $from } = state.selection;
  const parent = $from.parent;
  if (!parent.isTextblock) return null;

  const blockStart = $from.start();
  const cursorOffsetInParent = $from.parentOffset;
  let text = '';
  let cursorIndex = -1;
  const offsetToDocPos: number[] = [];

  parent.forEach((child, childOffset) => {
    const childDocStart = blockStart + childOffset;
    if (cursorIndex === -1 && cursorOffsetInParent === childOffset) {
      cursorIndex = text.length;
    }
    if (child.isText && child.text) {
      for (let i = 0; i < child.text.length; i++) {
        offsetToDocPos.push(childDocStart + i);
        if (cursorIndex === -1 && cursorOffsetInParent === childOffset + i) {
          cursorIndex = text.length + i;
        }
      }
      text += child.text;
    } else {
      // Treat hardBreak (<br>) as a newline so :shortcode right after Shift+Enter
      // triggers cleanly; treat other inline leaves (like images) as non-whitespace.
      offsetToDocPos.push(childDocStart);
      text += child.type.name === 'hardBreak' ? '\n' : '\uFFFC';
    }
  });

  offsetToDocPos.push(blockStart + parent.content.size);
  if (cursorIndex === -1) {
    if (cursorOffsetInParent === parent.content.size) {
      cursorIndex = text.length;
    } else {
      return null;
    }
  }

  return { text, cursorIndex, blockStart, offsetToDocPos };
}

export function hasCodeMarkInRange(state: EditorState, from: number, to: number): boolean {
  const codeMark = state.schema.marks.code;
  if (!codeMark || from >= to) return false;
  return state.doc.rangeHasMark(from, to, codeMark);
}

function coordsForTipTapPos(view: EditorView, pos: number): AnchorRect | null {
  try {
    const clamped = Math.max(0, Math.min(pos, view.state.doc.content.size));
    const coords = view.coordsAtPos(clamped);
    return { left: coords.left, top: coords.top, bottom: coords.bottom };
  } catch {
    return null;
  }
}

export interface TipTapEmojiExtensionCallbacks {
  readonly handleKeyDown: (view: EditorView, event: KeyboardEvent) => boolean;
  readonly onBlur: () => void;
  readonly onCompositionEnd: (view: EditorView) => void;
  readonly onTrackedUpdate: (view: EditorView, kind: TipTapInputKind) => void;
  readonly onDestroy?: () => void;
}

/**
 * Builds the priority-1100 TipTap extension (above composeSubmit's 1000) that
 * tracks typing vs selection/paste/undo transactions and intercepts keyboard
 * navigation and Escape before composeSubmit runs.
 */
export function createComposeEmojiShortcodeExtension(
  callbacks: TipTapEmojiExtensionCallbacks,
): Extension {
  return Extension.create({
    name: 'composeEmojiShortcode',
    priority: TIPTAP_EMOJI_SHORTCODE_PRIORITY,
    addProseMirrorPlugins() {
      return [
        new Plugin<PluginTrackerState>({
          key: emojiShortcodePluginKey,
          state: {
            init: () => ({ lastInputKind: 'none', seq: 0 }),
            apply(tr, prev) {
              const kind = classifyTipTapTransaction(tr);
              if (kind === 'none') return prev;
              return { lastInputKind: kind, seq: prev.seq + 1 };
            },
          },
          props: {
            handleKeyDown(view, event) {
              if (view.composing || event.isComposing) return false;
              return callbacks.handleKeyDown(view, event);
            },
            handleDOMEvents: {
              blur() {
                callbacks.onBlur();
                return false;
              },
              compositionend(view) {
                callbacks.onCompositionEnd(view);
                return false;
              },
            },
          },
          view() {
            let lastSeq = 0;
            return {
              update(view) {
                const tracked = emojiShortcodePluginKey.getState(view.state);
                if (!tracked || tracked.seq === lastSeq) return;
                lastSeq = tracked.seq;
                if (view.composing) return;
                callbacks.onTrackedUpdate(view, tracked.lastInputKind);
              },
              destroy() {
                callbacks.onDestroy?.();
              },
            };
          },
        }),
      ];
    },
  });
}

export interface TipTapEmojiShortcodeHandle {
  readonly extension: Extension;
  readonly controller: EmojiShortcodeMenuController;
  readonly anchorRect: AnchorRect | null;
  bindEditor: (editor: Editor | null) => void;
  closeMenu: () => void;
}

/**
 * TipTap/ProseMirror :shortcode: autocomplete hook shared by ComposeEditor
 * and SignatureEditor. Registers at priority 1100 (above composeSubmit's 1000)
 * so Escape dismisses only the shortcode menu without closing the compose sheet.
 */
export function useTipTapEmojiShortcode(): TipTapEmojiShortcodeHandle {
  const editorRef = useRef<Editor | null>(null);
  const [boundEditor, setBoundEditor] = useState<Editor | null>(null);
  const blockMapRef = useRef<BlockMap | null>(null);
  const [anchorRect, setAnchorRect] = useState<AnchorRect | null>(null);

  const controller = useEmojiShortcodeMenu({
    onInsert: (emoji, trigger) => {
      const editor = editorRef.current;
      const map = blockMapRef.current;
      if (!editor || editor.isDestroyed || !map) return;
      const docFrom = map.offsetToDocPos[trigger.from];
      const docTo = map.offsetToDocPos[trigger.to];
      if (docFrom === undefined || docTo === undefined) return;
      const { state } = editor;
      if (docFrom < 0 || docTo > state.doc.content.size || docFrom > docTo) return;
      const currentText = state.doc.textBetween(docFrom, docTo, '\n', '\uFFFC');
      if (!currentText.startsWith(':')) return;
      if (isTipTapCodeContext(state) || hasCodeMarkInRange(state, docFrom, docTo)) return;

      const tr = state.tr
        .insertText(emoji, docFrom, docTo)
        .setMeta(EMOJI_INSERT_META, true)
        .scrollIntoView();
      editor.view.dispatch(tr);
      editor.view.focus();
      setAnchorRect(null);
    },
  });

  const controllerRef = useRef(controller);
  controllerRef.current = controller;

  const closeMenu = useCallback(() => {
    blockMapRef.current = null;
    controllerRef.current.reset();
    setAnchorRect(null);
  }, []);

  const bindEditor = useCallback((editor: Editor | null) => {
    editorRef.current = editor;
    setBoundEditor((prev) => (prev === editor ? prev : editor));
  }, []);

  const evaluateView = useCallback(
    (view: EditorView, fromInput: boolean, lastBlockStartRef: { current: number | null }) => {
      const context = extractTipTapBlockContext(view.state);
      if (!context) {
        blockMapRef.current = null;
        lastBlockStartRef.current = null;
        controllerRef.current.reset();
        setAnchorRect(null);
        return;
      }

      if (lastBlockStartRef.current !== null && lastBlockStartRef.current !== context.blockStart) {
        // Paragraph changed: clear any dismissed trigger from another paragraph.
        controllerRef.current.reset();
      }
      lastBlockStartRef.current = context.blockStart;

      const match = findShortcodeTrigger(context.text, context.cursorIndex);
      if (match) {
        const docFrom = context.offsetToDocPos[match.from];
        const docTo = context.offsetToDocPos[match.to];
        if (
          docFrom === undefined ||
          docTo === undefined ||
          hasCodeMarkInRange(view.state, docFrom, docTo)
        ) {
          blockMapRef.current = null;
          controllerRef.current.reset();
          setAnchorRect(null);
          return;
        }
        blockMapRef.current = {
          blockStart: context.blockStart,
          offsetToDocPos: context.offsetToDocPos,
        };
        controllerRef.current.updateFromText(context.text, context.cursorIndex, { fromInput });
        const coords = coordsForTipTapPos(view, docFrom);
        if (coords) setAnchorRect(coords);
        return;
      }

      blockMapRef.current = null;
      controllerRef.current.updateFromText(context.text, context.cursorIndex, { fromInput });
      setAnchorRect(null);
    },
    [],
  );

  const evaluateViewRef = useRef(evaluateView);
  evaluateViewRef.current = evaluateView;

  const extension = useMemo(() => {
    const lastBlockStartRef = { current: null as number | null };
    return createComposeEmojiShortcodeExtension({
      handleKeyDown: (_view, event) => controllerRef.current.handleKeyDown(event),
      onBlur: () => {
        blockMapRef.current = null;
        lastBlockStartRef.current = null;
        controllerRef.current.reset();
        setAnchorRect(null);
      },
      onCompositionEnd: (view) => {
        queueMicrotask(() => {
          if (view.isDestroyed || view.composing || !view.hasFocus()) return;
          evaluateViewRef.current(view, true, lastBlockStartRef);
        });
      },
      onTrackedUpdate: (view, kind) => {
        if (kind === 'non-typing-doc') {
          blockMapRef.current = null;
          lastBlockStartRef.current = null;
          controllerRef.current.reset();
          setAnchorRect(null);
          return;
        }
        evaluateViewRef.current(view, kind === 'typing', lastBlockStartRef);
      },
      onDestroy: () => {
        blockMapRef.current = null;
        lastBlockStartRef.current = null;
      },
    });
  }, []);

  // Keep combobox/listbox ARIA attributes in sync on the TipTap contenteditable element.
  useEffect(() => {
    if (!boundEditor || boundEditor.isDestroyed) return;
    const dom = boundEditor.view.dom;
    if (controller.isOpen) {
      dom.setAttribute('aria-expanded', 'true');
      dom.setAttribute('aria-controls', controller.menuId);
      if (controller.activeOptionId) {
        dom.setAttribute('aria-activedescendant', controller.activeOptionId);
      } else {
        dom.removeAttribute('aria-activedescendant');
      }
    } else {
      dom.removeAttribute('aria-expanded');
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
    }
    return () => {
      dom.removeAttribute('aria-expanded');
      dom.removeAttribute('aria-controls');
      dom.removeAttribute('aria-activedescendant');
    };
  }, [boundEditor, controller.activeOptionId, controller.isOpen, controller.menuId]);

  // Recompute anchor position on open (including after first-ever async dataset load)
  // and while scrolling/resizing.
  useLayoutEffect(() => {
    if (!controller.isOpen || !controller.trigger || !boundEditor || boundEditor.isDestroyed)
      return;

    const refresh = () => {
      const map = blockMapRef.current;
      const trigger = controllerRef.current.trigger;
      if (!map || !trigger || boundEditor.isDestroyed) return;
      const docFrom = map.offsetToDocPos[trigger.from];
      if (docFrom === undefined) return;
      const coords = coordsForTipTapPos(boundEditor.view, docFrom);
      if (coords) setAnchorRect(coords);
    };

    refresh();
    window.addEventListener('scroll', refresh, true);
    window.addEventListener('resize', refresh);
    return () => {
      window.removeEventListener('scroll', refresh, true);
      window.removeEventListener('resize', refresh);
    };
  }, [boundEditor, controller.isOpen, controller.trigger]);

  return {
    extension,
    controller,
    anchorRect,
    bindEditor,
    closeMenu,
  };
}

const MIRROR_STYLE_PROPS = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'letterSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'tabSize',
] as const;

/**
 * Measures viewport coordinates `{ left, top, bottom }` for a character index
 * inside a `<textarea>` using an offscreen mirror div. Accounts for scroll
 * offsets and clamps within the visible textarea bounds.
 */
export function measureTextareaCaretRect(textarea: HTMLTextAreaElement, index: number): AnchorRect {
  const rect = textarea.getBoundingClientRect();
  const computed = getComputedStyle(textarea);
  const borderLeft = parseFloat(computed.borderLeftWidth) || 0;
  const borderTop = parseFloat(computed.borderTopWidth) || 0;
  const fallbackLineHeight =
    parseFloat(computed.lineHeight) || (parseFloat(computed.fontSize) || 14) * 1.4;

  const mirror = textarea.ownerDocument.createElement('div');
  mirror.style.position = 'fixed';
  mirror.style.visibility = 'hidden';
  mirror.style.pointerEvents = 'none';
  mirror.style.top = '0';
  mirror.style.left = '-9999px';
  mirror.style.whiteSpace = 'pre-wrap';
  mirror.style.overflowWrap = 'break-word';
  mirror.style.wordWrap = 'break-word';
  mirror.style.boxSizing = 'border-box';
  mirror.style.border = '0';
  mirror.style.width = textarea.clientWidth > 0 ? `${textarea.clientWidth}px` : computed.width;

  for (const prop of MIRROR_STYLE_PROPS) {
    mirror.style[prop] = computed[prop];
  }

  const clamped = Math.max(0, Math.min(index, textarea.value.length));
  mirror.textContent = textarea.value.slice(0, clamped);
  const marker = textarea.ownerDocument.createElement('span');
  marker.textContent = textarea.value[clamped] || '\u200b';
  mirror.appendChild(marker);
  textarea.ownerDocument.body.appendChild(mirror);

  const offsetLeft = marker.offsetLeft;
  const offsetTop = marker.offsetTop;
  const lineHeight = marker.offsetHeight || fallbackLineHeight;
  mirror.remove();

  const rawLeft = rect.left + borderLeft + offsetLeft - textarea.scrollLeft;
  const rawTop = rect.top + borderTop + offsetTop - textarea.scrollTop;
  const clampedLeft = rect.width > 0 ? Math.max(rect.left, Math.min(rawLeft, rect.right)) : rawLeft;
  const clampedTop =
    rect.height > 0 ? Math.max(rect.top, Math.min(rawTop, rect.bottom - lineHeight)) : rawTop;

  return {
    left: clampedLeft,
    top: clampedTop,
    bottom: clampedTop + lineHeight,
  };
}

/**
 * Floating top-layer host for <EmojiShortcodeMenu>. Using `popover="manual"`
 * ensures the listbox paints above docked/expanded `<dialog popover="manual">`
 * compose sheets without being clipped by `.compose-sheet { overflow: hidden }`,
 * while automatically clamping to the viewport and flipping above the caret
 * when near the bottom edge.
 */
export function FloatingEmojiShortcodeMenu({
  controller,
  anchorRect,
}: {
  controller: EmojiShortcodeMenuController;
  anchorRect: AnchorRect | null;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  const visible = controller.isOpen && anchorRect !== null;

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !visible || typeof host.showPopover !== 'function') return;
    try {
      if (!host.matches(':popover-open')) host.showPopover();
    } catch {
      return;
    }
    return () => {
      try {
        if (host.matches(':popover-open')) host.hidePopover();
      } catch {
        // Ignore if already disconnected.
      }
    };
  }, [visible]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !visible || !anchorRect) return;

    const menuRect = host.getBoundingClientRect();
    const menuWidth = menuRect.width || 240;
    const menuHeight = menuRect.height || 220;
    const margin = 8;
    const gap = 4;

    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;

    const belowTop = anchorRect.bottom + gap;
    const aboveTop = anchorRect.top - menuHeight - gap;
    let top = belowTop;
    if (belowTop + menuHeight > viewportHeight - margin && aboveTop >= margin) {
      top = aboveTop;
    } else if (
      belowTop + menuHeight > viewportHeight - margin &&
      anchorRect.top > viewportHeight - anchorRect.bottom
    ) {
      top = Math.max(margin, aboveTop);
    } else {
      top = Math.max(margin, Math.min(belowTop, viewportHeight - menuHeight - margin));
    }

    const left = Math.max(margin, Math.min(anchorRect.left, viewportWidth - menuWidth - margin));
    host.style.left = `${Math.round(left)}px`;
    host.style.top = `${Math.round(top)}px`;
  }, [anchorRect, visible, controller.items.length]);

  if (!visible || !anchorRect) return null;

  return (
    <div
      ref={hostRef}
      popover="manual"
      className="compose-emoji-shortcode-host"
      style={{
        left: `${Math.round(anchorRect.left)}px`,
        top: `${Math.round(anchorRect.bottom + 4)}px`,
      }}
    >
      <EmojiShortcodeMenu
        id={controller.menuId}
        items={controller.items}
        activeIndex={controller.activeIndex}
        skinTone={controller.skinTone}
        onActiveIndexChange={controller.setActiveIndex}
        onSelect={(_match, _emoji) => {
          // Select by matching index so skin tone & recents update consistently through controller.
          const index = controller.items.indexOf(_match);
          controller.select(index >= 0 ? index : undefined);
        }}
      />
    </div>
  );
}
