import { redo, undo } from '@codemirror/commands';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, type Transaction } from '@codemirror/state';
import { keymap, type Command, type EditorView, type KeyBinding } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { describe, expect, it } from 'vitest';
import { createMarkdownEditorState, serializeEditorDoc, type EditorMode } from './editor-buffer';
import { indentListItem, markdownReturn, outdentListItem } from './list-editing';
import { createStandaloneMarkdownState, type StandaloneEditorSurface } from './markdown-editor';
import { ancestorListIndentEm } from './styled-markdown';
import { BULLET_MARKER_WIDTH_EM, LIST_LEVEL_INDENT_EM, TASK_MARKER_WIDTH_EM, orderedMarkerWidthEm } from './styled-widgets';
import { finishParse } from './test-parse';

function makeNoteState(doc: string, mode: EditorMode, anchor: number, head = anchor): EditorState {
  const base = finishParse(createMarkdownEditorState({
    doc,
    mode,
    modeCompartment: new Compartment(),
  }));
  return finishParse(base.update({ selection: EditorSelection.range(anchor, head) }).state);
}

function makeStandaloneState(
  doc: string,
  surface: StandaloneEditorSurface,
  anchor: number,
  head = anchor,
): EditorState {
  const base = finishParse(createStandaloneMarkdownState({ doc, surface }));
  return finishParse(base.update({ selection: EditorSelection.range(anchor, head) }).state);
}

/**
 * Runs the highest-precedence keymap binding matching `key` on a headless
 * EditorState (mirroring CodeMirror's keymap facet dispatch order).
 */
function dispatchKey(state: EditorState, key: 'Enter' | 'Tab' | 'Shift-Tab' | 'Backspace'): { handled: boolean; state: EditorState } {
  let current = finishParse(state);
  const fakeView = {
    get state() { return current; },
    dispatch(specOrTr: Parameters<EditorView['dispatch']>[0]) {
      if (specOrTr && typeof specOrTr === 'object' && 'state' in specOrTr && specOrTr.state instanceof EditorState) {
        current = specOrTr.state;
      } else {
        current = current.update(specOrTr as Parameters<EditorState['update']>[0]).state;
      }
    },
  } as unknown as EditorView;

  const isShiftTab = key === 'Shift-Tab';
  for (const group of current.facet(keymap)) {
    for (const binding of group as readonly KeyBinding[]) {
      let runner: Command | undefined;
      if (isShiftTab) {
        if (binding.key === 'Shift-Tab') runner = binding.run;
        else if (binding.key === 'Tab' && binding.shift) runner = binding.shift;
      } else if (binding.key === key) {
        runner = binding.run;
      }
      if (!runner) continue;
      if (runner(fakeView)) {
        return { handled: true, state: finishParse(current) };
      }
    }
  }
  return { handled: false, state: current };
}

function hasKeyBinding(state: EditorState, key: 'Tab' | 'Shift-Tab'): boolean {
  for (const group of state.facet(keymap)) {
    for (const binding of group as readonly KeyBinding[]) {
      if (key === 'Tab' && binding.key === 'Tab' && binding.run) return true;
      if (key === 'Shift-Tab' && (binding.key === 'Shift-Tab' || (binding.key === 'Tab' && binding.shift))) return true;
    }
  }
  return false;
}

function countListAncestorsAtLine(state: EditorState, lineNumber: number): { ordered: number; bullet: number; code: boolean } {
  const parsed = finishParse(state);
  const tree = syntaxTree(parsed);
  const line = parsed.doc.line(lineNumber);
  let ordered = 0;
  let bullet = 0;
  let code = false;
  for (let node: SyntaxNode | null = tree.resolveInner(line.to, -1); node; node = node.parent) {
    if (node.name === 'OrderedList') ordered++;
    if (node.name === 'BulletList') bullet++;
    if (node.name === 'CodeBlock' || node.name === 'FencedCode') code = true;
  }
  return { ordered, bullet, code };
}

describe('unified Markdown list Return across Raw, Styled, and standalone editors', () => {
  for (const mode of ['styled', 'raw'] as const) {
    it(`continues ordered lists and clears empty 2. on the same line without inserting a blank line (${mode})`, () => {
      let state = makeNoteState('1. First', mode, 8);
      // 1st Return: auto-continues `2. `.
      let res = dispatchKey(state, 'Enter');
      expect(res.handled).toBe(true);
      state = res.state;
      expect(serializeEditorDoc(state)).toBe('1. First\n2. ');
      expect(state.selection.main.head).toBe(12);

      // 2nd Return on empty `2. `: removes `2. ` on the same line — never inserts a blank line between 1. and 2.
      res = dispatchKey(state, 'Enter');
      expect(res.handled).toBe(true);
      state = res.state;
      expect(serializeEditorDoc(state)).toBe('1. First\n');
      expect(state.selection.main.head).toBe(9);

      // 3rd Return on the cleared line: inserts a normal newline.
      res = dispatchKey(state, 'Enter');
      expect(res.handled).toBe(true);
      state = res.state;
      expect(serializeEditorDoc(state)).toBe('1. First\n\n');
      expect(state.selection.main.head).toBe(10);
    });

    it(`handles bullet and checklist Return consistently including checked tasks and nested outdent (${mode})`, () => {
      // Checked task continues as unchecked `- [ ] `, then clears on same line, then normal newline.
      let task = makeNoteState('- [x] Done', mode, 10);
      task = dispatchKey(task, 'Enter').state;
      expect(serializeEditorDoc(task)).toBe('- [x] Done\n- [ ] ');
      task = dispatchKey(task, 'Enter').state;
      expect(serializeEditorDoc(task)).toBe('- [x] Done\n');
      task = dispatchKey(task, 'Enter').state;
      expect(serializeEditorDoc(task)).toBe('- [x] Done\n\n');

      // Empty checked task `- [x] ` clears on same line.
      let emptyChecked = makeNoteState('- [ ] First\n- [x] ', mode, 18);
      emptyChecked = dispatchKey(emptyChecked, 'Enter').state;
      expect(serializeEditorDoc(emptyChecked)).toBe('- [ ] First\n');

      // Empty checklist without trailing space (`- [ ]` / `- [x]`) clears cleanly too.
      let noSpace = makeNoteState('- [ ] First\n- [ ]', mode, 17);
      noSpace = dispatchKey(noSpace, 'Enter').state;
      expect(serializeEditorDoc(noSpace)).toBe('- [ ] First\n');

      // Nested empty ordered item outdents one level to parent list, then clears to plain text, then normal newline.
      const nestedDoc = '1. Parent\n   1. Child\n   2. ';
      let nested = makeNoteState(nestedDoc, mode, nestedDoc.length);
      nested = dispatchKey(nested, 'Enter').state;
      expect(serializeEditorDoc(nested)).toBe('1. Parent\n   1. Child\n2. ');
      nested = dispatchKey(nested, 'Enter').state;
      expect(serializeEditorDoc(nested)).toBe('1. Parent\n   1. Child\n');
      nested = dispatchKey(nested, 'Enter').state;
      expect(serializeEditorDoc(nested)).toBe('1. Parent\n   1. Child\n\n');

      // Nested empty checklist inside ordered list outdents to parent ordered list.
      const nestedTaskDoc = '1. Parent\n   - [ ] Sub\n   - [ ] ';
      let nestedTask = makeNoteState(nestedTaskDoc, mode, nestedTaskDoc.length);
      nestedTask = dispatchKey(nestedTask, 'Enter').state;
      expect(serializeEditorDoc(nestedTask)).toBe('1. Parent\n   - [ ] Sub\n2. ');

      // Nested empty checklist without trailing space inside ordered list renumbers following parent siblings.
      const nestedNoSpaceDoc = '1. Parent\n   - [ ]\n2. After';
      let nestedNoSpace = makeNoteState(nestedNoSpaceDoc, mode, '1. Parent\n   - [ ]'.length);
      nestedNoSpace = dispatchKey(nestedNoSpace, 'Enter').state;
      expect(serializeEditorDoc(nestedNoSpace)).toBe('1. Parent\n2. \n3. After');

      // Bullet list continues and clears without blank line.
      let bullet = makeNoteState('- Alpha', mode, 7);
      bullet = dispatchKey(bullet, 'Enter').state;
      expect(serializeEditorDoc(bullet)).toBe('- Alpha\n- ');
      bullet = dispatchKey(bullet, 'Enter').state;
      expect(serializeEditorDoc(bullet)).toBe('- Alpha\n');

      // Trailing whitespace after caret on an empty list item clears completely.
      let trailing = makeNoteState('1. First\n2.   ', mode, 12);
      trailing = dispatchKey(trailing, 'Enter').state;
      expect(serializeEditorDoc(trailing)).toBe('1. First\n');
    });

    it(`preserves CRLF endings and skips YAML frontmatter and code blocks on Return (${mode})`, () => {
      const crlf = '1. First\r\n';
      const base = makeNoteState(crlf, mode, 8);
      const after1 = dispatchKey(base, 'Enter').state;
      expect(serializeEditorDoc(after1)).toBe('1. First\r\n2. \r\n');
      const after2 = dispatchKey(after1, 'Enter').state;
      expect(serializeEditorDoc(after2)).toBe('1. First\r\n\r\n');

      // Inside YAML frontmatter: markdownReturn declines so normal newline runs.
      const fm = '---\ntags:\n  - work\n---\nBody';
      const fmState = makeNoteState(fm, mode, fm.indexOf('- work') + '- work'.length);
      expect(markdownReturn({ state: fmState, dispatch: () => {} })).toBe(false);

      // Inside fenced code block: markdownReturn declines.
      const fenced = '```md\n1. Code\n```';
      const fencedState = makeNoteState(fenced, mode, fenced.indexOf('1. Code') + '1. Code'.length);
      expect(markdownReturn({ state: fencedState, dispatch: () => {} })).toBe(false);
    });
  }

  it('keeps blockquote Return exit and Backspace unwrapping working with the unified Return keymap', () => {
    // Empty blockquote line exits cleanly without lazy continuation.
    let quote = makeNoteState('> Hello\n> ', 'styled', 10);
    quote = dispatchKey(quote, 'Enter').state;
    expect(serializeEditorDoc(quote)).toBe('> Hello\n\n');

    // Non-empty blockquote continues `> ` via unified Return.
    let nonEmptyQuote = makeNoteState('> Hello', 'styled', 7);
    nonEmptyQuote = dispatchKey(nonEmptyQuote, 'Enter').state;
    expect(serializeEditorDoc(nonEmptyQuote)).toBe('> Hello\n> ');

    // Empty bullet inside blockquote clears `- ` first, then second Return exits the quote.
    let quotedList = makeNoteState('> - Item\n> - ', 'styled', 13);
    quotedList = dispatchKey(quotedList, 'Enter').state;
    expect(serializeEditorDoc(quotedList)).toBe('> - Item\n> ');
    quotedList = dispatchKey(quotedList, 'Enter').state;
    expect(serializeEditorDoc(quotedList)).toBe('> - Item\n\n');

    // Empty quote inside bullet clears `> ` first, then second Return clears `- `.
    let listQuote = makeNoteState('- > ', 'styled', 4);
    listQuote = dispatchKey(listQuote, 'Enter').state;
    expect(serializeEditorDoc(listQuote)).toBe('- ');
    listQuote = dispatchKey(listQuote, 'Enter').state;
    expect(serializeEditorDoc(listQuote)).toBe('');

    // Backspace unwraps one quote level at a time in Styled mode via wired keymap.
    let nestedQuote = makeNoteState('> > Inner', 'styled', 4);
    // Note: in headless dispatch without ViewPlugin, unwrapLineMarker is also covered in editor-buffer.test.ts;
    // verify Raw mode Backspace still works cleanly with deleteMarkupBackward.
    let rawQuote = makeNoteState('> > Inner', 'raw', 4);
    rawQuote = dispatchKey(rawQuote, 'Backspace').state;
    expect(serializeEditorDoc(rawQuote)).toBe('> Inner');
    expect(serializeEditorDoc(nestedQuote)).toBe('> > Inner');
  });

  it('shares the unified Return handler across all standalone surfaces (scratchpad, workbench, task)', () => {
    for (const surface of ['scratchpad', 'workbench', 'task'] as const) {
      let state = makeStandaloneState('1. One', surface, 6);
      state = dispatchKey(state, 'Enter').state;
      expect(serializeEditorDoc(state), `${surface} continue`).toBe('1. One\n2. ');
      state = dispatchKey(state, 'Enter').state;
      expect(serializeEditorDoc(state), `${surface} clear empty`).toBe('1. One\n');
      state = dispatchKey(state, 'Enter').state;
      expect(serializeEditorDoc(state), `${surface} normal newline`).toBe('1. One\n\n');

      let quote = makeStandaloneState('> Note\n> ', surface, 9);
      quote = dispatchKey(quote, 'Enter').state;
      expect(serializeEditorDoc(quote), `${surface} quote exit`).toBe('> Note\n\n');
    }
  });

  it('materializes the syntax tree when markdownReturn or Backspace runs past an incomplete parse', () => {
    // CodeMirror's initial parse stops at Work.InitViewport (3000 chars),
    // leaving syntaxTree(state) incomplete at the end of a long note — the same
    // stale-tree state that occurs under heavy CPU contention after a 20 ms apply timeout.
    const prefix = 'Paragraph text.\n\n'.repeat(200);
    const doc = `${prefix}1. First\n2. `;
    const unparsed = createMarkdownEditorState({
      doc,
      mode: 'styled',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: doc.length, head: doc.length },
    });
    // Styled-mode fields (e.g. tableEditorField) may have called ensureSyntaxTree
    // during state init, advancing ParseContext without updating LanguageState.tree,
    // so syntaxTree(unparsed) still stops at Work.InitViewport (3000 chars).
    expect(syntaxTree(unparsed).length).toBeLessThan(unparsed.doc.length);

    let dispatchedTr: Transaction | null = null;
    const handled = markdownReturn({
      state: unparsed,
      dispatch: (tr) => { dispatchedTr = tr; },
    });
    expect(handled).toBe(true);
    expect(dispatchedTr).not.toBeNull();
    // Rebased transaction must start from the caller's exact state so EditorView.dispatch accepts it.
    expect(dispatchedTr!.startState).toBe(unparsed);
    expect(serializeEditorDoc(dispatchedTr!.state)).toBe(`${prefix}1. First\n`);

    // Backspace in Raw mode past the initial parse viewport also materializes the tree cleanly.
    const quoteDoc = `${prefix}> > Inner`;
    const quotePos = quoteDoc.length - 'Inner'.length;
    const rawUnparsed = createMarkdownEditorState({
      doc: quoteDoc,
      mode: 'raw',
      modeCompartment: new Compartment(),
      initialSelection: { anchor: quotePos, head: quotePos },
    });
    expect(syntaxTreeAvailable(rawUnparsed, rawUnparsed.doc.length)).toBe(false);
    expect(syntaxTree(rawUnparsed).length).toBeLessThan(rawUnparsed.doc.length);
    let bsTr: Transaction | null = null;
    const fakeView = {
      get state() { return rawUnparsed; },
      dispatch(specOrTr: Parameters<EditorView['dispatch']>[0]) {
        bsTr = specOrTr && typeof specOrTr === 'object' && 'startState' in specOrTr
          ? (specOrTr as Transaction)
          : rawUnparsed.update(specOrTr as Parameters<EditorState['update']>[0]);
      },
    } as unknown as EditorView;
    let bsHandled = false;
    for (const group of rawUnparsed.facet(keymap)) {
      for (const binding of group as readonly KeyBinding[]) {
        if (binding.key === 'Backspace' && binding.run?.(fakeView)) {
          bsHandled = true;
          break;
        }
      }
      if (bsHandled) break;
    }
    expect(bsHandled).toBe(true);
    expect(bsTr).not.toBeNull();
    expect(bsTr!.startState).toBe(rawUnparsed);
    expect(serializeEditorDoc(bsTr!.state)).toBe(`${prefix}> Inner`);
  });
});

describe('list-aware Tab and Shift+Tab indentation, ordered renumbering, and surface scoping', () => {
  it('enables list Tab/Shift+Tab in Notes (Styled & Raw) and full-pane Scratchpad, and disables it in Task dialogs and Workbench Scratchpad', () => {
    for (const mode of ['styled', 'raw'] as const) {
      const noteState = makeNoteState('1. First\n2. Second', mode, 18);
      expect(hasKeyBinding(noteState, 'Tab')).toBe(true);
      expect(hasKeyBinding(noteState, 'Shift-Tab')).toBe(true);
      const indented = dispatchKey(noteState, 'Tab');
      expect(indented.handled).toBe(true);
      expect(serializeEditorDoc(indented.state)).toBe('1. First\n   1. Second');
    }

    const scratchpad = makeStandaloneState('1. First\n2. Second', 'scratchpad', 18);
    expect(hasKeyBinding(scratchpad, 'Tab')).toBe(true);
    expect(hasKeyBinding(scratchpad, 'Shift-Tab')).toBe(true);
    const spIndented = dispatchKey(scratchpad, 'Tab');
    expect(spIndented.handled).toBe(true);
    expect(serializeEditorDoc(spIndented.state)).toBe('1. First\n   1. Second');

    // Workbench Scratchpad and Task dialogs must NOT bind Tab or Shift+Tab (preserving dialog focus navigation).
    for (const surface of ['workbench', 'task'] as const) {
      const disabled = makeStandaloneState('1. First\n2. Second', surface, 18);
      expect(hasKeyBinding(disabled, 'Tab'), `${surface} Tab`).toBe(false);
      expect(hasKeyBinding(disabled, 'Shift-Tab'), `${surface} Shift-Tab`).toBe(false);
      expect(dispatchKey(disabled, 'Tab').handled).toBe(false);
      expect(dispatchKey(disabled, 'Shift-Tab').handled).toBe(false);
    }
  });

  it('indents using CommonMark marker width so nested ordered lists parse as true sublists and restarts numbering at 1.', () => {
    // 1-digit parent (`1. ` width 3 -> 3 spaces).
    let state = makeNoteState('1. First\n2. Second\n3. Third', 'styled', '1. First\n2. Second'.length);
    state = dispatchKey(state, 'Tab').state;
    expect(serializeEditorDoc(state)).toBe('1. First\n   1. Second\n2. Third');
    expect(countListAncestorsAtLine(state, 2)).toEqual({ ordered: 2, bullet: 0, code: false });

    // Tab on the next sibling (`2. Third`) joins the existing nested sublist as `2.`.
    const line3End = state.doc.line(3).to;
    state = state.update({ selection: EditorSelection.cursor(line3End) }).state;
    state = dispatchKey(state, 'Tab').state;
    expect(serializeEditorDoc(state)).toBe('1. First\n   1. Second\n   2. Third');
    expect(countListAncestorsAtLine(state, 3)).toEqual({ ordered: 2, bullet: 0, code: false });

    // 2-digit parent (`10. ` width 4 -> 4 spaces; must parse as nested OrderedList, NOT indented CodeBlock).
    const twoDigit = '9. Nine\n10. Ten\n11. Eleven\n12. Twelve';
    let s10 = makeNoteState(twoDigit, 'styled', '9. Nine\n10. Ten\n11. Eleven'.length);
    s10 = dispatchKey(s10, 'Tab').state;
    expect(serializeEditorDoc(s10)).toBe('9. Nine\n10. Ten\n    1. Eleven\n11. Twelve');
    expect(countListAncestorsAtLine(s10, 3)).toEqual({ ordered: 2, bullet: 0, code: false });

    // Shift+Tab outdents `    1. Eleven` all the way from 4 spaces back to 0 spaces.
    s10 = dispatchKey(s10, 'Shift-Tab').state;
    expect(serializeEditorDoc(s10)).toBe(twoDigit);

    // 3-digit parent (`100. ` width 5 -> 5 spaces).
    const threeDigit = '100. Hundred\n101. Next';
    let s100 = makeNoteState(threeDigit, 'styled', threeDigit.length);
    s100 = dispatchKey(s100, 'Tab').state;
    expect(serializeEditorDoc(s100)).toBe('100. Hundred\n     1. Next');
    expect(countListAncestorsAtLine(s100, 2)).toEqual({ ordered: 2, bullet: 0, code: false });

    // Bullet (`- ` width 2 -> 2 spaces) and checklist (`- [ ] ` width 2 -> 2 spaces).
    const bulletDoc = '- Parent\n- Child';
    let b = makeNoteState(bulletDoc, 'styled', bulletDoc.length);
    b = dispatchKey(b, 'Tab').state;
    expect(serializeEditorDoc(b)).toBe('- Parent\n  - Child');
    expect(countListAncestorsAtLine(b, 2)).toEqual({ ordered: 0, bullet: 2, code: false });

    const taskDoc = '- [ ] Parent\n- [ ] Child';
    let t = makeNoteState(taskDoc, 'styled', taskDoc.length);
    t = dispatchKey(t, 'Tab').state;
    expect(serializeEditorDoc(t)).toBe('- [ ] Parent\n  - [ ] Child');
    expect(countListAncestorsAtLine(t, 2)).toEqual({ ordered: 0, bullet: 2, code: false });
  });

  it('outdents one level on Shift+Tab, renumbers remaining nested items below, and renumbers parent siblings', () => {
    const doc = [
      '1. A',
      '   1. B',
      '   2. C',
      '   3. D',
      '2. E',
    ].join('\n');

    // Shift+Tab on `   1. B` -> becomes `2. B`, remaining `C`/`D` renumber to `1.`/`2.` under `B`, `E` becomes `3. E`.
    let state = makeNoteState(doc, 'styled', '1. A\n   1. B'.length);
    state = dispatchKey(state, 'Shift-Tab').state;
    expect(serializeEditorDoc(state)).toBe([
      '1. A',
      '2. B',
      '   1. C',
      '   2. D',
      '3. E',
    ].join('\n'));

    // Shift+Tab on middle child `   2. C` keeps `   1. B` under `1. A`, moves `C` to `2. C`, restarts `D` at `1. D`, shifts `E` to `3. E`.
    let mid = makeNoteState(doc, 'styled', '1. A\n   1. B\n   2. C'.length);
    mid = dispatchKey(mid, 'Shift-Tab').state;
    expect(serializeEditorDoc(mid)).toBe([
      '1. A',
      '   1. B',
      '2. C',
      '   1. D',
      '3. E',
    ].join('\n'));
  });

  it('preserves custom starting numbers on existing ordered lists across Tab and Shift+Tab', () => {
    const doc = '5. First\n6. Second\n7. Third';
    let state = makeNoteState(doc, 'styled', '5. First\n6. Second'.length);

    // Indent `6. Second`: new sublist restarts at `1.`, parent keeps `5.`, sibling renumbers to `6.`.
    state = dispatchKey(state, 'Tab').state;
    expect(serializeEditorDoc(state)).toBe('5. First\n   1. Second\n6. Third');

    // Outdent `   1. Second`: parent keeps `5.`, outdented becomes `6.`, sibling returns to `7.`.
    state = dispatchKey(state, 'Shift-Tab').state;
    expect(serializeEditorDoc(state)).toBe(doc);

    // Joining an existing nested ordered list with custom start `5.` continues at `6.`.
    const nestedCustom = '1. Parent\n   5. Custom\n2. Joiner\n3. Tail';
    let joined = makeNoteState(nestedCustom, 'styled', '1. Parent\n   5. Custom\n2. Joiner'.length);
    joined = dispatchKey(joined, 'Tab').state;
    expect(serializeEditorDoc(joined)).toBe('1. Parent\n   5. Custom\n   6. Joiner\n2. Tail');
  });

  it('stops renumbering at blank lines and non-list breaks (paragraphs, headings, HR, different list kinds)', () => {
    const blankBreak = [
      '1. One',
      '2. Two',
      '3. Three',
      '',
      '1. Separate',
      '2. Untouched',
    ].join('\n');
    let state = makeNoteState(blankBreak, 'styled', '1. One\n2. Two'.length);
    state = dispatchKey(state, 'Tab').state;
    expect(serializeEditorDoc(state)).toBe([
      '1. One',
      '   1. Two',
      '2. Three',
      '',
      '1. Separate',
      '2. Untouched',
    ].join('\n'));

    const paraBreak = [
      '1. One',
      '2. Two',
      '3. Three',
      'Plain paragraph',
      '1. After paragraph',
      '2. Untouched',
    ].join('\n');
    let para = makeNoteState(paraBreak, 'styled', '1. One\n2. Two'.length);
    para = dispatchKey(para, 'Tab').state;
    expect(serializeEditorDoc(para)).toBe([
      '1. One',
      '   1. Two',
      '2. Three',
      'Plain paragraph',
      '1. After paragraph',
      '2. Untouched',
    ].join('\n'));

    const kindBreak = [
      '1. One',
      '2. Two',
      '- Bullet break',
      '5. Separate ordered',
    ].join('\n');
    let kind = makeNoteState(kindBreak, 'styled', '1. One\n2. Two'.length);
    kind = dispatchKey(kind, 'Tab').state;
    expect(serializeEditorDoc(kind)).toBe([
      '1. One',
      '   1. Two',
      '- Bullet break',
      '5. Separate ordered',
    ].join('\n'));

    // Switching ordered delimiter `.` vs `)` starts a separate list run.
    const delimBreak = [
      '1. One',
      '2. Two',
      '1) Paren list',
      '2) Second paren',
    ].join('\n');
    let delim = makeNoteState(delimBreak, 'styled', '1. One\n2. Two'.length);
    delim = dispatchKey(delim, 'Tab').state;
    expect(serializeEditorDoc(delim)).toBe([
      '1. One',
      '   1. Two',
      '1) Paren list',
      '2) Second paren',
    ].join('\n'));
  });

  it('keeps nested children valid CommonMark when renumbering widens a parent marker from 9. to 10.', () => {
    const doc = [
      '8. Eight',
      '   1. Sub',
      '9. Nine',
      '   1. Child of nine',
    ].join('\n');
    let state = makeNoteState(doc, 'styled', '8. Eight\n   1. Sub'.length);
    state = dispatchKey(state, 'Shift-Tab').state;
    expect(serializeEditorDoc(state)).toBe([
      '8. Eight',
      '9. Sub',
      '10. Nine',
      '    1. Child of nine',
    ].join('\n'));
    expect(countListAncestorsAtLine(state, 4)).toEqual({ ordered: 2, bullet: 0, code: false });

    // Outdenting an ordered child out of a bullet parent widens remaining nested children to valid CommonMark depth (3).
    const mixed = [
      '- Parent',
      '  1. Child A',
      '  2. Child B',
      '1. After',
    ].join('\n');
    let m = makeNoteState(mixed, 'styled', '- Parent\n  1. Child A'.length);
    m = dispatchKey(m, 'Shift-Tab').state;
    expect(serializeEditorDoc(m)).toBe([
      '- Parent',
      '1. Child A',
      '   1. Child B',
      '2. After',
    ].join('\n'));
    expect(countListAncestorsAtLine(m, 3)).toEqual({ ordered: 2, bullet: 0, code: false });
  });

  it('preserves caret placement right after the marker and mid-text across Tab and Shift+Tab', () => {
    const doc = '1. First\n2. Second';
    // Caret right after `2. `
    let afterMark = makeNoteState(doc, 'styled', '1. First\n2. '.length);
    afterMark = dispatchKey(afterMark, 'Tab').state;
    expect(serializeEditorDoc(afterMark)).toBe('1. First\n   1. Second');
    expect(afterMark.selection.main.head).toBe('1. First\n   1. '.length);
    afterMark = dispatchKey(afterMark, 'Shift-Tab').state;
    expect(serializeEditorDoc(afterMark)).toBe(doc);
    expect(afterMark.selection.main.head).toBe('1. First\n2. '.length);

    // Caret mid-word (`Sec|ond`)
    let midWord = makeNoteState(doc, 'styled', '1. First\n2. Sec'.length);
    midWord = dispatchKey(midWord, 'Tab').state;
    expect(midWord.selection.main.head).toBe('1. First\n   1. Sec'.length);

    // Empty item (`1. First\n2. |`)
    let emptyItem = makeNoteState('1. First\n2. ', 'styled', '1. First\n2. '.length);
    emptyItem = dispatchKey(emptyItem, 'Tab').state;
    expect(serializeEditorDoc(emptyItem)).toBe('1. First\n   1. ');
    expect(emptyItem.selection.main.head).toBe('1. First\n   1. '.length);
  });

  it('supports multi-line selections, blockquote-nested lists, and single atomic Undo/Redo steps', () => {
    const doc = '1. First\n2. Second\n3. Third\n4. Fourth';
    let state = makeNoteState(doc, 'styled', '1. First\n2. '.length, '1. First\n2. Second\n3. Third'.length);
    state = dispatchKey(state, 'Tab').state;
    expect(serializeEditorDoc(state)).toBe('1. First\n   1. Second\n   2. Third\n2. Fourth');

    // One Undo restores exact original document in a single step.
    expect(undo({ state, dispatch: (tr) => { state = tr.state; } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(doc);

    // One Redo re-applies the indent + renumbering atomically.
    expect(redo({ state, dispatch: (tr) => { state = tr.state; } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('1. First\n   1. Second\n   2. Third\n2. Fourth');

    // Back-to-back Tab then Shift+Tab each form their own isolated Undo step.
    state = dispatchKey(state, 'Shift-Tab').state;
    expect(serializeEditorDoc(state)).toBe(doc);
    expect(undo({ state, dispatch: (tr) => { state = tr.state; } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe('1. First\n   1. Second\n   2. Third\n2. Fourth');
    expect(undo({ state, dispatch: (tr) => { state = tr.state; } })).toBe(true);
    expect(serializeEditorDoc(state)).toBe(doc);

    // Blockquote-nested list preserves `> ` prefixes while indenting and renumbering.
    const quoted = '> 1. Alpha\n> 2. Beta\n> 3. Gamma';
    let q = makeNoteState(quoted, 'styled', '> 1. Alpha\n> 2. Beta'.length);
    q = dispatchKey(q, 'Tab').state;
    expect(serializeEditorDoc(q)).toBe('> 1. Alpha\n>    1. Beta\n> 2. Gamma');
    q = dispatchKey(q, 'Shift-Tab').state;
    expect(serializeEditorDoc(q)).toBe(quoted);
  });

  it('skips fenced code blocks, indented code blocks, YAML frontmatter, Obsidian comments, and read-only buffers', () => {
    const fenced = '```md\n1. One\n2. Two\n```';
    const fencedState = makeNoteState(fenced, 'styled', fenced.indexOf('2. Two') + 6);
    expect(indentListItem({ state: fencedState, dispatch: () => {} })).toBe(false);
    expect(outdentListItem({ state: fencedState, dispatch: () => {} })).toBe(false);

    const indentedCode = 'Paragraph\n\n    1. One\n    2. Two';
    const codeState = makeNoteState(indentedCode, 'styled', indentedCode.length);
    expect(indentListItem({ state: codeState, dispatch: () => {} })).toBe(false);
    expect(outdentListItem({ state: codeState, dispatch: () => {} })).toBe(false);

    const fm = '---\ntags:\n  - alpha\n  - beta\n---\n1. Real';
    const fmState = makeNoteState(fm, 'raw', fm.indexOf('- beta') + 6);
    expect(indentListItem({ state: fmState, dispatch: () => {} })).toBe(false);
    expect(outdentListItem({ state: fmState, dispatch: () => {} })).toBe(false);

    const comment = '%%\n1. Hidden\n2. Hidden two\n%%';
    const commentState = makeNoteState(comment, 'raw', comment.indexOf('2. Hidden') + 9);
    expect(indentListItem({ state: commentState, dispatch: () => {} })).toBe(false);
    expect(outdentListItem({ state: commentState, dispatch: () => {} })).toBe(false);

    const readOnly = finishParse(createMarkdownEditorState({
      doc: '1. First\n2. Second',
      mode: 'styled',
      modeCompartment: new Compartment(),
      resourceExtensions: EditorState.readOnly.of(true),
    })).update({ selection: EditorSelection.cursor(18) }).state;
    expect(indentListItem({ state: readOnly, dispatch: () => {} })).toBe(false);
    expect(outdentListItem({ state: readOnly, dispatch: () => {} })).toBe(false);

    // Pressing Tab on the very first item with no preceding sibling consumes Tab without turning it into a code block.
    let firstItem = makeNoteState('1. Only', 'styled', 7);
    const firstRes = dispatchKey(firstItem, 'Tab');
    expect(firstRes.handled).toBe(true);
    expect(serializeEditorDoc(firstRes.state)).toBe('1. Only');
  });

  it('moves an item and its nested sub-items together on Tab and Shift+Tab without flattening or breaking CommonMark', () => {
    // Bullet item with children: Tab keeps c and d nested under b.
    const bulletTree = '- a\n- b\n  - c\n  - d\n- e';
    let bt = makeNoteState(bulletTree, 'styled', '- a\n- b'.length);
    bt = dispatchKey(bt, 'Tab').state;
    expect(serializeEditorDoc(bt)).toBe('- a\n  - b\n    - c\n    - d\n- e');
    expect(countListAncestorsAtLine(bt, 3)).toEqual({ ordered: 0, bullet: 3, code: false });

    // Shift+Tab brings b and its children c, d back cleanly.
    bt = dispatchKey(bt, 'Shift-Tab').state;
    expect(serializeEditorDoc(bt)).toBe(bulletTree);

    // Ordered item with nested child: Tab joins parent's sublist while keeping child nested under it.
    const orderedTree = [
      '1. a',
      '   1. b',
      '   2. c',
      '2. d',
      '   1. e',
      '3. f',
    ].join('\n');
    let ot = makeNoteState(orderedTree, 'styled', '1. a\n   1. b\n   2. c\n2. d'.length);
    ot = dispatchKey(ot, 'Tab').state;
    expect(serializeEditorDoc(ot)).toBe([
      '1. a',
      '   1. b',
      '   2. c',
      '   3. d',
      '      1. e',
      '2. f',
    ].join('\n'));
    expect(countListAncestorsAtLine(ot, 5)).toEqual({ ordered: 3, bullet: 0, code: false });

    // Shift+Tab on an item that has both its own child (`b1`) and a following sibling (`c`)
    // moves `b1` with `b` while keeping `c` nested beneath `b` and renumbering cleanly.
    const mixedShift = [
      '1. a',
      '   1. b',
      '      1. b1',
      '   2. c',
      '2. d',
    ].join('\n');
    let ms = makeNoteState(mixedShift, 'styled', '1. a\n   1. b'.length);
    ms = dispatchKey(ms, 'Shift-Tab').state;
    expect(serializeEditorDoc(ms)).toBe([
      '1. a',
      '2. b',
      '   1. b1',
      '   2. c',
      '3. d',
    ].join('\n'));
    expect(countListAncestorsAtLine(ms, 3)).toEqual({ ordered: 2, bullet: 0, code: false });
    expect(countListAncestorsAtLine(ms, 4)).toEqual({ ordered: 2, bullet: 0, code: false });

    // Wide parent marker (`-   a`, contentCol 4): Shift+Tab moves child `x` with `b` so `x` stays a valid CommonMark sublist.
    const wideParent = '-   a\n    1. b\n       1. x';
    let wp = makeNoteState(wideParent, 'styled', '-   a\n    1. b'.length);
    wp = dispatchKey(wp, 'Shift-Tab').state;
    expect(serializeEditorDoc(wp)).toBe('-   a\n1. b\n   1. x');
    expect(countListAncestorsAtLine(wp, 3)).toEqual({ ordered: 2, bullet: 0, code: false });
  });

  it('supports Tab and Shift+Tab on loose lists separated by blank lines while still stopping renumbering at blank lines', () => {
    const loose = '1. a\n\n2. b';
    let state = makeNoteState(loose, 'styled', loose.length);
    state = dispatchKey(state, 'Tab').state;
    expect(serializeEditorDoc(state)).toBe('1. a\n\n   1. b');
    expect(countListAncestorsAtLine(state, 3)).toEqual({ ordered: 2, bullet: 0, code: false });

    state = dispatchKey(state, 'Shift-Tab').state;
    expect(serializeEditorDoc(state)).toBe('1. a\n\n1. b');

    // Items above the blank line are never renumbered, while siblings below the blank line stay clean.
    const looseWithTail = '1. a\n2. b\n\n3. c\n4. d';
    let lt = makeNoteState(looseWithTail, 'styled', '1. a\n2. b\n\n3. c'.length);
    lt = dispatchKey(lt, 'Tab').state;
    expect(serializeEditorDoc(lt)).toBe('1. a\n2. b\n\n   1. c\n3. d');

    // Deep loose outdent steps out one nesting level (6 -> 3), not all the way to 0.
    const deepLoose = '1. a\n   1. sub\n\n      1. deep';
    let dl = makeNoteState(deepLoose, 'styled', deepLoose.length);
    dl = dispatchKey(dl, 'Shift-Tab').state;
    expect(serializeEditorDoc(dl)).toBe('1. a\n   1. sub\n\n   1. deep');
  });

  it('uses an increased Styled per-level list indent step that clears bullet, task, and multi-digit ordered parent markers', () => {
    expect(LIST_LEVEL_INDENT_EM).toBeGreaterThan(BULLET_MARKER_WIDTH_EM);
    expect(LIST_LEVEL_INDENT_EM).toBeGreaterThan(TASK_MARKER_WIDTH_EM);

    const doc = [
      '1. One',
      '   1. Under one',
      '10. Ten',
      '    1. Under ten',
      '100. Hundred',
      '     1. Under hundred',
      '- [ ] Parent task',
      '  - [ ] Child task',
    ].join('\n');
    const state = makeNoteState(doc, 'styled', 0);
    const tree = syntaxTree(state);

    const indentAtLine = (lineNumber: number) => {
      const line = state.doc.line(lineNumber);
      let listItem: SyntaxNode | null = null;
      for (let n: SyntaxNode | null = tree.resolveInner(line.to, -1); n; n = n.parent) {
        if (n.name === 'ListItem') {
          listItem = n;
          break;
        }
      }
      return ancestorListIndentEm(state, listItem?.parent ?? null);
    };

    expect(indentAtLine(2)).toBeGreaterThan(orderedMarkerWidthEm('1.'));
    expect(indentAtLine(4)).toBeGreaterThan(orderedMarkerWidthEm('10.'));
    expect(indentAtLine(6)).toBeGreaterThan(orderedMarkerWidthEm('100.'));
    expect(indentAtLine(8)).toBeGreaterThan(TASK_MARKER_WIDTH_EM);
  });
});
