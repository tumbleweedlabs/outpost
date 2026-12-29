import { undo } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import {
  Compartment,
  EditorSelection,
  EditorState,
  type StateCommand,
  type TransactionSpec,
} from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { createMarkdownEditorState, serializeEditorDoc, type EditorMode } from './editor-buffer';
import {
  activeBlockStyle,
  formatSelection,
  inlineActive,
  insertHorizontalRule,
  insertLink,
  insertTable,
  setBlockStyle,
} from './format-commands';
import { selectionTouches } from './idle-source';
import { focusTableCellEffect, tableEditorField } from './table-editor';
import { finishParse } from './test-parse';

function editor(doc: string, anchor: number, head = anchor, mode: EditorMode = 'raw') {
  let state = finishParse(
    createMarkdownEditorState({ doc, mode, modeCompartment: new Compartment() }),
  );
  state = state.update({ selection: EditorSelection.range(anchor, head) }).state;
  return {
    get state() {
      return state;
    },
    get text() {
      return serializeEditorDoc(state);
    },
    run(command: StateCommand) {
      expect(
        command({
          state,
          dispatch: (transaction) => {
            state = finishParse(transaction.state);
          },
        }),
      ).toBe(true);
    },
    type(text: string) {
      const { from, to } = state.selection.main;
      const spec: TransactionSpec = {
        changes: { from, to, insert: text },
        selection: EditorSelection.cursor(from + text.length),
      };
      state = finishParse(state.update(spec).state);
    },
  };
}

const caret = (state: EditorState) => state.selection.main.head;

describe('inline formats', () => {
  for (const mode of ['raw', 'styled'] as const) {
    it(`Ctrl+B, type, Ctrl+B leaves **text** and nothing else (${mode})`, () => {
      const e = editor('Say \nNext line\n', 4, 4, mode);
      e.run(formatSelection('bold'));
      e.type('hello');
      e.run(formatSelection('bold'));
      e.type(' world');
      expect(e.text).toBe('Say **hello** world\nNext line\n');
    });
  }

  it('Ctrl+I, type, Ctrl+I leaves *text*', () => {
    const e = editor('A ', 2);
    e.run(formatSelection('italic'));
    e.type('word');
    expect(inlineActive(e.state, 'italic')).toBe(true);
    e.run(formatSelection('italic'));
    expect(inlineActive(e.state, 'italic')).toBe(false);
    e.type('.');
    expect(e.text).toBe('A *word*.');
  });

  it('turning bold on and straight off leaves nothing', () => {
    const e = editor('Plain', 5);
    e.run(formatSelection('bold'));
    expect(e.text).toBe('Plain****');
    e.run(formatSelection('bold'));
    expect(e.text).toBe('Plain');
    expect(caret(e.state)).toBe(5);
  });

  it('wraps a selection and unwraps it again', () => {
    const e = editor('Alpha beta', 0, 5);
    e.run(formatSelection('bold'));
    expect(e.text).toBe('**Alpha** beta');
    expect(inlineActive(e.state, 'bold')).toBe(true);
    e.run(formatSelection('bold'));
    expect(e.text).toBe('Alpha beta');
    expect(e.state.sliceDoc(e.state.selection.main.from, e.state.selection.main.to)).toBe('Alpha');
  });

  it('removes bold when the caret is inside a bold word', () => {
    const e = editor('A **bold** word', 6);
    e.run(formatSelection('bold'));
    expect(e.text).toBe('A bold word');
    expect(caret(e.state)).toBe(4);
  });

  it('italic inside bold adds italic, and Ctrl+I there takes it off again', () => {
    const e = editor('**strong**', 2, 8);
    e.run(formatSelection('italic'));
    expect(e.text).toBe('***strong***');
    e.run(formatSelection('italic'));
    expect(e.text).toBe('**strong**');
  });
});

describe('links', () => {
  it('wraps the selection and selects the address', () => {
    const e = editor('See docs', 4, 8);
    e.run(insertLink);
    expect(e.text).toBe('See [docs](https://)');
    const { from, to } = e.state.selection.main;
    expect(e.state.sliceDoc(from, to)).toBe('https://');
  });

  it('keeps leading and trailing whitespace (including trailing line breaks) outside the link brackets when wrapping a selection', () => {
    const e = editor('reviews the work in a running app', 0, 20);
    e.run(insertLink);
    expect(e.text).toBe('[reviews the work in](https://) a running app');
    const { from, to } = e.state.selection.main;
    expect(e.state.sliceDoc(from, to)).toBe('https://');

    const line = editor('Triple clicked line\nNext', 0, 20);
    line.run(insertLink);
    expect(line.text).toBe('[Triple clicked line](https://)\nNext');
    const sel = line.state.selection.main;
    expect(line.state.sliceDoc(sel.from, sel.to)).toBe('https://');
  });
});

describe('block styles', () => {
  it('turns a line into a heading, a different heading, and back to body', () => {
    const e = editor('Plan\n', 2);
    e.run(setBlockStyle('heading'));
    expect(e.text).toBe('## Plan\n');
    expect(activeBlockStyle(e.state)).toBe('heading');
    e.run(setBlockStyle('title'));
    expect(e.text).toBe('# Plan\n');
    e.run(setBlockStyle('body'));
    expect(e.text).toBe('Plan\n');
  });

  it('Checklist toggles every selected line', () => {
    const e = editor('Milk\nEggs\n', 0, 9);
    e.run(setBlockStyle('checklist'));
    expect(e.text).toBe('- [ ] Milk\n- [ ] Eggs\n');
    expect(activeBlockStyle(e.state)).toBe('checklist');
    e.run(setBlockStyle('checklist'));
    expect(e.text).toBe('Milk\nEggs\n');
  });

  it('a checklist item becomes a bullet without leaving its checkbox behind', () => {
    const e = editor('- [x] Done', 8);
    e.run(setBlockStyle('bullets'));
    expect(e.text).toBe('- Done');
  });

  it('numbers lines in order and keeps indentation', () => {
    const e = editor('  one\n  two', 0, 11);
    e.run(setBlockStyle('numbers'));
    expect(e.text).toBe('  1. one\n  2. two');
  });

  it('a caret on an empty line moves past the new marker', () => {
    const e = editor('', 0);
    e.run(setBlockStyle('checklist'));
    e.type('Call Sam');
    expect(e.text).toBe('- [ ] Call Sam');
  });

  it('wraps lines in a code block and unwraps them again', () => {
    const e = editor('a\r\nb\r\n', 0, 4);
    e.run(setBlockStyle('code'));
    expect(e.text).toBe('```\r\na\r\nb\r\n```\r\n');
    e.state.update({ selection: EditorSelection.cursor(5) });
    const inside = editor(e.text, 5);
    expect(activeBlockStyle(inside.state)).toBe('code');
    inside.run(setBlockStyle('code'));
    expect(inside.text).toBe('a\r\nb\r\n');
  });

  it('quotes a line', () => {
    const e = editor('Wise words', 3);
    e.run(setBlockStyle('quote'));
    expect(e.text).toBe('> Wise words');
    expect(activeBlockStyle(e.state)).toBe('quote');
  });
});

describe('after the closing marks', () => {
  it('Ctrl+B right after a bold word starts a new bold run instead of removing it', () => {
    const e = editor('**one**', 7);
    expect(inlineActive(e.state, 'bold')).toBe(false);
    e.run(formatSelection('bold'));
    expect(e.text).toBe('**one******');
  });
});

describe('review fixes', () => {
  it('Ctrl+B on an empty line shows bold, and a trailing space ends up outside the marks', () => {
    const e = editor('', 0);
    e.run(formatSelection('bold'));
    expect(inlineActive(e.state, 'bold')).toBe(true);
    e.type('word ');
    e.run(formatSelection('bold'));
    expect(inlineActive(e.state, 'bold')).toBe(false);
    e.type('next');
    expect(e.text).toBe('**word** next');
  });

  it('italic is not shown on inside empty bold marks', () => {
    const e = editor('**', 0);
    e.run(formatSelection('bold'));
    expect(inlineActive(e.state, 'italic')).toBe(false);
  });

  it('leaving an unclosed code block keeps a literal ``` line', () => {
    const e = editor('````\n```\n', 6);
    expect(activeBlockStyle(e.state)).toBe('code');
    e.run(setBlockStyle('code'));
    expect(e.text).toBe('```\n');
  });

  it('with CRLF line breaks the caret stays before the closing fence', () => {
    const e = editor('a\r\nb', 0, 3);
    e.run(setBlockStyle('code'));
    e.type('c');
    expect(e.text).toBe('```\r\na\r\nbc\r\n```');
  });

  it('with CRLF line breaks a link selects exactly the address', () => {
    const e = editor('one\r\ntwo', 0, 7);
    e.run(insertLink);
    e.type('https://x.example');
    expect(e.text).toBe('[one\r\ntwo](https://x.example)');
  });

  it('Checklist on a mixed selection keeps ticked items ticked', () => {
    const e = editor('- [x] Done\nTodo', 0, 15);
    e.run(setBlockStyle('checklist'));
    expect(e.text).toBe('- [x] Done\n- [ ] Todo');
  });

  it('Body leaves a # line inside a code block alone', () => {
    const e = editor('```\n# data\n```\n', 6);
    e.run(setBlockStyle('body'));
    expect(e.text).toBe('```\n# data\n```\n');
  });
});

describe('insertHorizontalRule', () => {
  for (const mode of ['raw', 'styled'] as const) {
    it(`inserts a divider at document start on an empty document without triggering YAML frontmatter and undoes in one step (${mode})`, () => {
      const e = editor('', 0, 0, mode);
      e.run(insertHorizontalRule);
      expect(e.text).toBe('\n---\n\n');
      expect(caret(e.state)).toBe(6);

      if (mode === 'styled') {
        const tree = syntaxTree(finishParse(e.state));
        let hrNode: { from: number; to: number } | null = null;
        tree.iterate({
          enter({ name, from, to }) {
            if (name === 'HorizontalRule') hrNode = { from, to };
          },
        });
        expect(hrNode).toEqual({ from: 1, to: 4 });
        expect(selectionTouches(e.state, 1, 4)).toBe(false);
      }

      e.type('Below');
      expect(e.text).toBe('\n---\n\nBelow');

      // Undo typing, then undo the horizontal rule in one atomic step.
      e.run(undo);
      expect(e.text).toBe('\n---\n\n');
      e.run(undo);
      expect(e.text).toBe('');
    });
  }

  it('adds blank-line separation after prose at document end so --- never becomes a Setext heading', () => {
    const e = editor('Section one', 11, 11, 'styled');
    e.run(insertHorizontalRule);
    expect(e.text).toBe('Section one\n\n---\n\n');
    expect(caret(e.state)).toBe(18);
    e.type('Section two');
    expect(e.text).toBe('Section one\n\n---\n\nSection two');
  });

  it('handles trailing newline and empty lines after prose cleanly without duplicate blank lines', () => {
    const atEndBeforeNL = editor('Alpha\n', 5);
    atEndBeforeNL.run(insertHorizontalRule);
    expect(atEndBeforeNL.text).toBe('Alpha\n\n---\n\n');
    expect(caret(atEndBeforeNL.state)).toBe(12);

    const onEmptyAfterProse = editor('Alpha\n', 6);
    onEmptyAfterProse.run(insertHorizontalRule);
    expect(onEmptyAfterProse.text).toBe('Alpha\n\n---\n\n');
    expect(caret(onEmptyAfterProse.state)).toBe(12);

    const afterExistingBlank = editor('Alpha\n\n', 7);
    afterExistingBlank.run(insertHorizontalRule);
    expect(afterExistingBlank.text).toBe('Alpha\n\n---\n\n');
    expect(caret(afterExistingBlank.state)).toBe(12);
  });

  it('separates adjacent prose above and below and lands the caret on a fresh line below', () => {
    const adjacent = editor('Alpha\nBeta', 5);
    adjacent.run(insertHorizontalRule);
    expect(adjacent.text).toBe('Alpha\n\n---\n\nBeta');
    expect(caret(adjacent.state)).toBe(11);

    const emptyBetween = editor('Alpha\n\nBeta', 6);
    emptyBetween.run(insertHorizontalRule);
    expect(emptyBetween.text).toBe('Alpha\n\n---\n\nBeta');
    expect(caret(emptyBetween.state)).toBe(11);

    const beforeExistingBlank = editor('Alpha\n\nBeta', 5);
    beforeExistingBlank.run(insertHorizontalRule);
    expect(beforeExistingBlank.text).toBe('Alpha\n\n---\n\nBeta');
    expect(caret(beforeExistingBlank.state)).toBe(11);
  });

  it('handles document start before content, mid-line splits, selections, and whitespace-only lines', () => {
    const docStart = editor('Beta', 0);
    docStart.run(insertHorizontalRule);
    expect(docStart.text).toBe('\n---\n\nBeta');
    expect(caret(docStart.state)).toBe(5);

    const midLine = editor('Hello world', 6);
    midLine.run(insertHorizontalRule);
    expect(midLine.text).toBe('Hello\n\n---\n\nworld');
    expect(caret(midLine.state)).toBe(11);

    const paddedMidLine = editor('Hello   \t    world', 9);
    paddedMidLine.run(insertHorizontalRule);
    expect(paddedMidLine.text).toBe('Hello\n\n---\n\nworld');
    expect(caret(paddedMidLine.state)).toBe(11);

    const selection = editor('Alpha cut Beta', 6, 9);
    selection.run(insertHorizontalRule);
    expect(selection.text).toBe('Alpha\n\n---\n\nBeta');
    expect(caret(selection.state)).toBe(11);

    const spaces = editor('    ', 4);
    spaces.run(insertHorizontalRule);
    expect(spaces.text).toBe('\n---\n\n');
    expect(caret(spaces.state)).toBe(6);
  });

  it('preserves CRLF line endings and reverts in a single Undo step', () => {
    const between = editor('Alpha\r\nBeta', 5, 5, 'styled');
    between.run(insertHorizontalRule);
    expect(between.text).toBe('Alpha\r\n\r\n---\r\n\r\nBeta');
    expect(caret(between.state)).toBe(11);
    between.run(undo);
    expect(between.text).toBe('Alpha\r\nBeta');

    const endCrlf = editor('Alpha\r\n', 6, 6, 'raw');
    endCrlf.run(insertHorizontalRule);
    expect(endCrlf.text).toBe('Alpha\r\n\r\n---\r\n\r\n');
    expect(caret(endCrlf.state)).toBe(12);
    endCrlf.type('Next');
    expect(endCrlf.text).toBe('Alpha\r\n\r\n---\r\n\r\nNext');
  });

  it('inserts cleanly below an existing table instead of splitting a row in both Styled and Raw modes (with single Undo and CRLF preservation)', () => {
    const table = '| A | B |\n| --- | --- |\n| 1 | 2 |';
    for (const mode of ['styled', 'raw'] as const) {
      // Table at EOF.
      const atEnd = editor(table, 4, 4, mode);
      atEnd.run(insertHorizontalRule);
      expect(atEnd.text).toBe(`${table}\n\n---\n\n`);
      atEnd.type('After');
      expect(atEnd.text).toBe(`${table}\n\n---\n\nAfter`);
      atEnd.run(undo);
      atEnd.run(undo);
      expect(atEnd.text).toBe(table);

      // Table followed immediately by a block (e.g. heading) with no blank line.
      const beforeBlock = editor(`${table}\n# Next`, 4, 4, mode);
      beforeBlock.run(insertHorizontalRule);
      expect(beforeBlock.text).toBe(`${table}\n\n---\n\n# Next`);

      // Table followed by blank line + prose.
      const beforeBlankProse = editor(`${table}\n\nNext`, 4, 4, mode);
      beforeBlankProse.run(insertHorizontalRule);
      expect(beforeBlankProse.text).toBe(`${table}\n\n---\n\nNext`);
    }

    // Preserves CRLF line endings.
    const crlfTable = '| A | B |\r\n| --- | --- |\r\n| 1 | 2 |';
    const crlf = editor(crlfTable, 4, 4, 'styled');
    crlf.run(insertHorizontalRule);
    crlf.type('Below');
    expect(crlf.text).toBe(`${crlfTable}\r\n\r\n---\r\n\r\nBelow`);

    // Quoted table: inserts divider below the enclosing blockquote.
    const quoted = '> | A | B |\n> | --- | --- |\n> | 1 | 2 |';
    const q = editor(quoted, 6, 6, 'styled');
    q.run(insertHorizontalRule);
    expect(q.text).toBe(`${quoted}\n\n---\n\n`);
  });

  it('does nothing when the editor is read-only', () => {
    const base = createMarkdownEditorState({
      doc: 'Locked',
      mode: 'styled',
      modeCompartment: new Compartment(),
      resourceExtensions: [EditorState.readOnly.of(true)],
    });
    let dispatched = false;
    expect(
      insertHorizontalRule({
        state: base,
        dispatch: () => {
          dispatched = true;
        },
      }),
    ).toBe(false);
    expect(dispatched).toBe(false);
  });
});

describe('insertTable', () => {
  it('inserts a clean 2x2 GFM table on an empty doc, selects the first header cell, emits focusTableCellEffect in Styled mode, and undoes in one step', () => {
    for (const mode of ['raw', 'styled'] as const) {
      let state = finishParse(
        createMarkdownEditorState({ doc: '', mode, modeCompartment: new Compartment() }),
      );
      let focusEffect: { tablePos?: number; row: number; col: number; caret?: string } | null =
        null;
      expect(
        insertTable({
          state,
          dispatch(tr) {
            for (const effect of tr.effects) {
              if (effect.is(focusTableCellEffect)) focusEffect = effect.value;
            }
            state = finishParse(tr.state);
          },
        }),
      ).toBe(true);

      expect(serializeEditorDoc(state)).toBe('| Column A | Column B |\n| --- | --- |\n|  |  |');
      const { from, to } = state.selection.main;
      expect(state.sliceDoc(from, to)).toBe('Column A');
      if (mode === 'styled') {
        expect(focusEffect).toEqual({ tablePos: 0, row: 0, col: 0, caret: 'all' });
        expect(state.field(tableEditorField).tables).toHaveLength(1);
      } else {
        expect(focusEffect).toBeNull();
      }

      // Single Undo step restores the empty doc.
      let undone = state;
      undo({
        state,
        dispatch: (tr) => {
          undone = tr.state;
        },
      });
      expect(serializeEditorDoc(undone)).toBe('');
    }
  });

  it('adds clean blank-line separation around adjacent prose and preserves CRLF line endings', () => {
    const e = editor('Alpha\r\nBeta', 5, 5, 'styled');
    e.run(insertTable);
    expect(e.text).toBe(
      'Alpha\r\n\r\n| Column A | Column B |\r\n| --- | --- |\r\n|  |  |\r\n\r\nBeta',
    );
    const { from, to } = e.state.selection.main;
    expect(e.state.sliceDoc(from, to)).toBe('Column A');
    expect(e.state.field(tableEditorField).tables).toHaveLength(1);

    e.run(undo);
    expect(e.text).toBe('Alpha\r\nBeta');
  });

  it('inserts cleanly after an existing table instead of corrupting it in both Styled and Raw modes (and inside quoted tables)', () => {
    const initial = '| A | B |\n| --- | --- |\n| 1 | 2 |';
    for (const mode of ['styled', 'raw'] as const) {
      const e = editor(initial, 4, 4, mode);
      e.run(insertTable);
      expect(e.text).toBe(`${initial}\n\n| Column A | Column B |\n| --- | --- |\n|  |  |`);
      const { from, to } = e.state.selection.main;
      expect(e.state.sliceDoc(from, to)).toBe('Column A');
      if (mode === 'styled') {
        expect(e.state.field(tableEditorField).tables).toHaveLength(2);
      }
    }

    // Quoted table: inserts cleanly after the enclosing blockquote without splitting it.
    const quoted = '> | A | B |\n> | --- | --- |\n> | 1 | 2 |';
    const q = editor(quoted, 6, 6, 'styled');
    q.run(insertTable);
    expect(q.text).toBe(`${quoted}\n\n| Column A | Column B |\n| --- | --- |\n|  |  |`);
  });

  it('does nothing when the editor is read-only', () => {
    const base = createMarkdownEditorState({
      doc: 'Locked',
      mode: 'styled',
      modeCompartment: new Compartment(),
      resourceExtensions: [EditorState.readOnly.of(true)],
    });
    let dispatched = false;
    expect(
      insertTable({
        state: base,
        dispatch: () => {
          dispatched = true;
        },
      }),
    ).toBe(false);
    expect(dispatched).toBe(false);
  });
});
