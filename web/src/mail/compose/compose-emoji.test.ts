import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Extension, getExtensionField, getSchema, Node, sortExtensions } from '@tiptap/core';
import { history, undo } from '@tiptap/pm/history';
import { keymap } from '@tiptap/pm/keymap';
import { EditorState, TextSelection, type Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { describe, expect, it } from 'vitest';
import {
  applyShortcodeReplacement,
  findShortcodeTrigger,
  loadEmojiDataset,
  searchEmojiShortcodes,
} from '../../components/emoji';
import {
  classifyTipTapTransaction,
  createComposeEmojiShortcodeExtension,
  EMOJI_INSERT_META,
  extractTipTapBlockContext,
  hasCodeMarkInRange,
  isTipTapCodeContext,
  TIPTAP_EMOJI_SHORTCODE_PRIORITY,
} from './compose-emoji';
import { messageFormatting } from './editor';
import { InlineImage } from './inline-image';
import { applyPlainTextInsert, isNonTypingPlainTextInput } from './plain-text';

const InlineAtom = Node.create({
  name: 'inlineAtom',
  group: 'inline',
  inline: true,
  atom: true,
});

const schema = getSchema([messageFormatting(), InlineImage, InlineAtom]);

describe('TipTap :shortcode: extraction & code exclusion', () => {
  it('extracts trigger text and exact ProseMirror doc positions across marks, hardBreaks, and inline images', () => {
    // <p><strong>Hey</strong> :roc</p>
    const boldMark = schema.marks.bold!.create();
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('Hey', [boldMark]),
        schema.text(' :roc'),
      ]),
    ]);
    const endPos = doc.content.size - 1;
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, endPos) });

    const ctx = extractTipTapBlockContext(state);
    expect(ctx).not.toBeNull();
    expect(ctx!.text).toBe('Hey :roc');
    expect(ctx!.cursorIndex).toBe(8);

    const trigger = findShortcodeTrigger(ctx!.text, ctx!.cursorIndex);
    expect(trigger).toEqual({ from: 4, to: 8, query: 'roc', hasTrailingColon: false });

    const docFrom = ctx!.offsetToDocPos[trigger!.from]!;
    const docTo = ctx!.offsetToDocPos[trigger!.to]!;
    const nextState = state.apply(state.tr.insertText('🚀', docFrom, docTo));
    expect(nextState.doc.textContent).toBe('Hey 🚀');
    expect(nextState.doc.firstChild!.firstChild!.marks.some((m) => m.type.name === 'bold')).toBe(true);

    // After a Shift+Enter <br> hardBreak: start-of-line triggers cleanly.
    const breakDoc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('Line 1'),
        schema.nodes.hardBreak!.create(),
        schema.text(':rocket:'),
      ]),
    ]);
    const breakEnd = breakDoc.content.size - 1;
    const breakState = EditorState.create({ doc: breakDoc, selection: TextSelection.create(breakDoc, breakEnd) });
    const breakCtx = extractTipTapBlockContext(breakState)!;
    const breakTrigger = findShortcodeTrigger(breakCtx.text, breakCtx.cursorIndex);
    expect(breakTrigger).toEqual({ from: 7, to: 15, query: 'rocket', hasTrailingColon: true });
    const replaced = breakState.apply(
      breakState.tr.insertText(
        '🚀',
        breakCtx.offsetToDocPos[breakTrigger!.from]!,
        breakCtx.offsetToDocPos[breakTrigger!.to]!,
      ),
    );
    expect(replaced.doc.textBetween(0, replaced.doc.content.size, '\n', '\n')).toBe('Line 1\n🚀');

    // Inline atom without separating space does NOT trigger; with space DOES trigger.
    const atomNoSpace = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.nodes.inlineAtom!.create(),
        schema.text(':roc'),
      ]),
    ]);
    const atomNoSpaceState = EditorState.create({
      doc: atomNoSpace,
      selection: TextSelection.create(atomNoSpace, atomNoSpace.content.size - 1),
    });
    const atomNoSpaceCtx = extractTipTapBlockContext(atomNoSpaceState)!;
    expect(findShortcodeTrigger(atomNoSpaceCtx.text, atomNoSpaceCtx.cursorIndex)).toBeNull();

    const atomWithSpace = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.nodes.inlineAtom!.create(),
        schema.text(' :roc'),
      ]),
    ]);
    const atomWithSpaceState = EditorState.create({
      doc: atomWithSpace,
      selection: TextSelection.create(atomWithSpace, atomWithSpace.content.size - 1),
    });
    const atomWithSpaceCtx = extractTipTapBlockContext(atomWithSpaceState)!;
    expect(findShortcodeTrigger(atomWithSpaceCtx.text, atomWithSpaceCtx.cursorIndex)?.query).toBe('roc');
  });

  it('returns null on non-empty selections and stays strictly disabled inside code marks and codeBlock nodes', () => {
    // Non-empty selection.
    const plainDoc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text(':rocket')]),
    ]);
    const rangeState = EditorState.create({
      doc: plainDoc,
      selection: TextSelection.create(plainDoc, 1, 5),
    });
    expect(extractTipTapBlockContext(rangeState)).toBeNull();

    // Code block (<pre><code>:roc</code></pre>).
    const codeBlockDoc = schema.node('doc', null, [
      schema.node('codeBlock', null, [schema.text(':roc')]),
    ]);
    const codeBlockState = EditorState.create({
      doc: codeBlockDoc,
      selection: TextSelection.create(codeBlockDoc, codeBlockDoc.content.size - 1),
    });
    expect(isTipTapCodeContext(codeBlockState)).toBe(true);
    expect(extractTipTapBlockContext(codeBlockState)).toBeNull();

    // Inline code mark (<code>:roc</code>).
    const codeMark = schema.marks.code!.create();
    const inlineCodeDoc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('Use '), schema.text(':roc', [codeMark])]),
    ]);
    const inlineCodeState = EditorState.create({
      doc: inlineCodeDoc,
      selection: TextSelection.create(inlineCodeDoc, inlineCodeDoc.content.size - 1),
    });
    expect(isTipTapCodeContext(inlineCodeState)).toBe(true);
    expect(extractTipTapBlockContext(inlineCodeState)).toBeNull();
    expect(hasCodeMarkInRange(inlineCodeState, 5, 9)).toBe(true);

    // Stored code mark active before typing.
    const storedCodeState = EditorState.create({
      doc: plainDoc,
      selection: TextSelection.create(plainDoc, 1),
      storedMarks: [codeMark],
    });
    expect(isTipTapCodeContext(storedCodeState)).toBe(true);
    expect(extractTipTapBlockContext(storedCodeState)).toBeNull();
  });

  it('classifies typing/deleting vs selection moves, paste, drop, cut, undo, and programmatic edits', () => {
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('hello')]),
    ]);
    let state = EditorState.create({
      doc,
      selection: TextSelection.create(doc, 6),
      plugins: [history()],
    });

    // Regular typing.
    const typeTr = state.tr.insertText(' :roc');
    expect(classifyTipTapTransaction(typeTr)).toBe('typing');
    state = state.apply(typeTr);

    // Regular deleting.
    const deleteTr = state.tr.delete(state.selection.from - 1, state.selection.from);
    expect(classifyTipTapTransaction(deleteTr)).toBe('typing');

    // Caret click / selection-only move.
    const selectTr = state.tr.setSelection(TextSelection.create(state.doc, 3));
    expect(classifyTipTapTransaction(selectTr)).toBe('selection');

    // Paste, drop, cut, programmatic setContent, emoji insert.
    expect(classifyTipTapTransaction(state.tr.insertText(' :smile').setMeta('paste', true))).toBe('non-typing-doc');
    expect(classifyTipTapTransaction(state.tr.insertText(' :smile').setMeta('uiEvent', 'paste'))).toBe('non-typing-doc');
    expect(classifyTipTapTransaction(state.tr.insertText(' :smile').setMeta('uiEvent', 'drop'))).toBe('non-typing-doc');
    expect(classifyTipTapTransaction(state.tr.delete(1, 3).setMeta('uiEvent', 'cut'))).toBe('non-typing-doc');
    expect(classifyTipTapTransaction(state.tr.insertText(' :smile').setMeta('addToHistory', false))).toBe('non-typing-doc');
    expect(classifyTipTapTransaction(state.tr.insertText(' :smile').setMeta('preventUpdate', true))).toBe('non-typing-doc');
    expect(classifyTipTapTransaction(state.tr.insertText('🚀').setMeta(EMOJI_INSERT_META, true))).toBe('non-typing-doc');

    // History undo transaction.
    let undoTrKind: string | null = null;
    undo(state, (tr) => {
      undoTrKind = classifyTipTapTransaction(tr);
    });
    expect(undoTrKind).toBe('non-typing-doc');
  });
});

describe('TipTap Escape priority over composeSubmit', () => {
  it('runs composeEmojiShortcode before composeSubmit so Escape closes only the menu, then falls through when closed', () => {
    let menuOpen = true;
    let emojiEscapeCalls = 0;
    let sheetEscapeCalls = 0;
    let submitCalls = 0;

    const emojiExt = createComposeEmojiShortcodeExtension({
      handleKeyDown: (_view, event) => {
        if (!menuOpen) return false;
        if (event.key === 'Escape') {
          emojiEscapeCalls += 1;
          menuOpen = false;
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
        return false;
      },
      onBlur: () => undefined,
      onCompositionEnd: () => undefined,
      onTrackedUpdate: () => undefined,
    });

    const composeSubmitExt = Extension.create({
      name: 'composeSubmit',
      priority: 1000,
      addKeyboardShortcuts: () => ({
        'Mod-Enter': () => {
          submitCalls += 1;
          return true;
        },
        Escape: () => {
          sheetEscapeCalls += 1;
          return true;
        },
      }),
    });

    expect(TIPTAP_EMOJI_SHORTCODE_PRIORITY).toBeGreaterThan(1000);

    // Order plugins with TipTap's own sortExtensions, mirroring ExtensionManager.plugins.
    const sorted = sortExtensions([composeSubmitExt, emojiExt].reverse());
    expect(sorted.map((ext) => ext.name)).toEqual(['composeEmojiShortcode', 'composeSubmit']);

    const orderedPlugins: Plugin[] = sorted.flatMap((ext) => {
      const ctx = { name: ext.name, options: ext.options, storage: {}, editor: {} as never, type: null };
      const plugins: Plugin[] = [];
      const shortcuts = getExtensionField<() => Record<string, () => boolean>>(ext, 'addKeyboardShortcuts', ctx);
      if (shortcuts) {
        const bindings = Object.fromEntries(
          Object.entries(shortcuts()).map(([shortcut, fn]) => [shortcut, () => fn()]),
        );
        plugins.push(keymap(bindings));
      }
      const pmPlugins = getExtensionField<() => Plugin[]>(ext, 'addProseMirrorPlugins', ctx);
      if (pmPlugins) plugins.push(...pmPlugins());
      return plugins;
    });

    const dispatchKeyDown = (key: string, extra: Partial<KeyboardEvent> = {}, viewComposing = false) => {
      let prevented = false;
      let stopped = false;
      const event = {
        key,
        keyCode: key === 'Escape' ? 27 : key === 'Enter' ? 13 : 0,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        isComposing: false,
        ...extra,
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
      } as KeyboardEvent;
      const fakeView = { composing: viewComposing } as unknown as EditorView;
      for (const plugin of orderedPlugins) {
        const handler = plugin.props.handleKeyDown;
        if (handler && handler.call(plugin, fakeView, event)) {
          return { handled: true, prevented, stopped };
        }
      }
      return { handled: false, prevented, stopped };
    };

    // While IME is composing, Escape does NOT get swallowed by the emoji plugin.
    const composingRes = dispatchKeyDown('Escape', { isComposing: true }, true);
    expect(emojiEscapeCalls).toBe(0);
    expect(menuOpen).toBe(true);
    expect(composingRes.handled).toBe(true); // composeSubmit keymap still ran in fake dispatch
    sheetEscapeCalls = 0;

    // 1st real Escape: dismissed ONLY by composeEmojiShortcode; composeSubmit never fires.
    const first = dispatchKeyDown('Escape');
    expect(first).toEqual({ handled: true, prevented: true, stopped: true });
    expect(emojiEscapeCalls).toBe(1);
    expect(sheetEscapeCalls).toBe(0);
    expect(submitCalls).toBe(0);
    expect(menuOpen).toBe(false);

    // 2nd Escape (menu now closed): falls through to composeSubmit's Escape handler.
    const second = dispatchKeyDown('Escape');
    expect(second.handled).toBe(true);
    expect(emojiEscapeCalls).toBe(1);
    expect(sheetEscapeCalls).toBe(1);
  });
});

describe('PlainTextBody emoji & :shortcode: helpers', () => {
  it('replaces :shortcode: triggers with UTF-8 emojis and advances caret accurately across astral emojis', async () => {
    const dataset = await loadEmojiDataset();
    const rocketMatches = searchEmojiShortcodes(dataset, 'rocke');
    expect(rocketMatches[0]?.entry.unicode).toBe('🚀');

    const text = 'Ship it :rocke today';
    const trigger = findShortcodeTrigger(text, 14);
    expect(trigger).toEqual({ from: 8, to: 14, query: 'rocke', hasTrailingColon: false });

    const replaced = applyShortcodeReplacement(text, trigger!, '🚀');
    expect(replaced).toEqual({
      text: 'Ship it 🚀 today',
      cursorPos: 8 + '🚀'.length,
    });

    // Optional trailing colon is also consumed.
    const withColon = 'Ship :rocket: now';
    const colonTrigger = findShortcodeTrigger(withColon, 13)!;
    expect(applyShortcodeReplacement(withColon, colonTrigger, '🚀')).toEqual({
      text: 'Ship 🚀 now',
      cursorPos: 5 + '🚀'.length,
    });
  });

  it('inserts picker emojis at active caret or replaces selection cleanly and filters non-typing inputTypes', () => {
    expect(applyPlainTextInsert('Hello world', 5, 5, ' 🎉')).toEqual({
      text: 'Hello 🎉 world',
      caret: 5 + ' 🎉'.length,
    });
    expect(applyPlainTextInsert('Hello world', 6, 11, '👍🏽')).toEqual({
      text: 'Hello 👍🏽',
      caret: 6 + '👍🏽'.length,
    });
    expect(applyPlainTextInsert('Hi', 99, 99, '🚀')).toEqual({
      text: 'Hi🚀',
      caret: 2 + '🚀'.length,
    });

    expect(isNonTypingPlainTextInput('insertFromPaste')).toBe(true);
    expect(isNonTypingPlainTextInput('insertFromDrop')).toBe(true);
    expect(isNonTypingPlainTextInput('historyUndo')).toBe(true);
    expect(isNonTypingPlainTextInput('historyRedo')).toBe(true);
    expect(isNonTypingPlainTextInput('deleteByCut')).toBe(true);
    expect(isNonTypingPlainTextInput('insertText')).toBe(false);
    expect(isNonTypingPlainTextInput('deleteContentBackward')).toBe(false);
    expect(isNonTypingPlainTextInput(undefined)).toBe(false);
  });

  it('never imports CodeMirror from any Mail composer emoji file', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    for (const file of ['compose-emoji.tsx', 'editor.tsx', 'plain-text.tsx', 'compose-sheet.tsx', 'signature-editor.tsx']) {
      const source = readFileSync(resolve(dir, file), 'utf8');
      expect(source).not.toMatch(/(?:import|export)\s[\s\S]*?from\s+['"][^'"]*(?:@codemirror\/|codemirror-emoji)/);
    }
  });
});
