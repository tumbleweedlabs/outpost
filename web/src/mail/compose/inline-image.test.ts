import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { describe, expect, it } from 'vitest';
import { messageFormatting } from './editor';
import { InlineImage, pinPosition } from './inline-image';

const schema = getSchema([messageFormatting(), InlineImage]);

function docOf(...lines: string[]) {
  return schema.node('doc', null, lines.map((line) => schema.node('paragraph', null, line ? [schema.text(line)] : [])));
}

// typeOn presses Enter at the end of the first line and types a second one,
// and returns where a place pinned at `pinned` ends up.
function typeOn(pinned: number) {
  const doc = docOf('Before');
  let at = pinPosition(doc, pinned);
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, 7) });
  for (const tr of [state.tr.split(7), null]) {
    const next = tr ?? state.tr.insertText('After', state.selection.from);
    at = next.mapping.map(at, -1);
    state = state.apply(next);
  }
  return { at, doc: state.doc };
}

describe('pinPosition', () => {
  it('keeps a cursor that is in the text where it is', () => {
    expect(pinPosition(docOf('Before'), 7)).toBe(7);
    expect(pinPosition(docOf('Before'), 3)).toBe(3);
  });

  it('moves a cursor left between blocks to the end of the block before it', () => {
    expect(pinPosition(docOf('Before'), 8)).toBe(7);
    expect(pinPosition(docOf('Before', 'Next'), 8)).toBe(7);
  });

  it('stays at the end of the first line while a second line is typed', () => {
    for (const pinned of [7, 8]) {
      const { at, doc } = typeOn(pinned);
      expect(doc.textBetween(0, at, '\n')).toBe('Before');
      expect(doc.textBetween(at, doc.content.size, '\n').trim()).toBe('After');
    }
  });
});
