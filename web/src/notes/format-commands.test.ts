import { Compartment, EditorSelection, type EditorState, type StateCommand, type TransactionSpec } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { createMarkdownEditorState, serializeEditorDoc, type EditorMode } from './editor-buffer';
import { activeBlockStyle, formatSelection, inlineActive, insertLink, setBlockStyle } from './format-commands';

function editor(doc: string, anchor: number, head = anchor, mode: EditorMode = 'raw') {
  let state = createMarkdownEditorState({ doc, mode, modeCompartment: new Compartment() });
  state = state.update({ selection: EditorSelection.range(anchor, head) }).state;
  return {
    get state() { return state; },
    get text() { return serializeEditorDoc(state); },
    run(command: StateCommand) {
      expect(command({ state, dispatch: (transaction) => { state = transaction.state; } })).toBe(true);
    },
    type(text: string) {
      const { from, to } = state.selection.main;
      const spec: TransactionSpec = { changes: { from, to, insert: text }, selection: EditorSelection.cursor(from + text.length) };
      state = state.update(spec).state;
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
