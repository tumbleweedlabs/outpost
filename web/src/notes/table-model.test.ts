import { describe, expect, it } from 'vitest';
import {
  alignmentToCssTextAlign,
  appendTableRow,
  escapeTableCellText,
  getCellMarkdownOffset,
  getTableCellText,
  getTableColumnAlignment,
  parseGfmTable,
  sanitizeTableCellText,
  serializeGfmTable,
  tableColumnCount,
  tableRowCount,
  unescapeTableCellText,
  updateTableCell,
} from './table-model';

describe('table-model: parsing and lossless serialization', () => {
  it('round-trips a standard padded pipe table byte-for-byte when untouched', () => {
    const source = [
      '| Key   | Value | Notes     |',
      '| ----- | :---: | --------: |',
      '| eol   | crlf  | windows   |',
      '| mode  | raw   | untouched |',
    ].join('\n');

    const model = parseGfmTable(source);
    expect(model).not.toBeNull();
    expect(tableRowCount(model!)).toBe(3);
    expect(tableColumnCount(model!)).toBe(3);
    expect(getTableColumnAlignment(model!, 0)).toBe('none');
    expect(getTableColumnAlignment(model!, 1)).toBe('center');
    expect(getTableColumnAlignment(model!, 2)).toBe('right');
    expect(alignmentToCssTextAlign(getTableColumnAlignment(model!, 0))).toBe('start');
    expect(alignmentToCssTextAlign(getTableColumnAlignment(model!, 1))).toBe('center');
    expect(alignmentToCssTextAlign(getTableColumnAlignment(model!, 2))).toBe('end');
    expect(serializeGfmTable(model!)).toBe(source);
  });

  it('preserves CRLF line endings, untouched cells in the edited row, and alignment markers byte-for-byte', () => {
    const source = '| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | crlf  |\r\n| keep  | same  |';
    const model = parseGfmTable(source)!;
    expect(model.lineEnding).toBe('\r\n');
    expect(getTableColumnAlignment(model, 0)).toBe('left');
    expect(getTableColumnAlignment(model, 1)).toBe('right');

    const edited = updateTableCell(model, 1, 1, 'lf');
    expect(serializeGfmTable(edited)).toBe(
      '| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | lf |\r\n| keep  | same  |',
    );
  });

  it('returns the exact same model reference when an edit does not change cell text', () => {
    const source = '| Key   | Value |\n| ----- | ----- |\n| eol   | crlf  |';
    const model = parseGfmTable(source)!;
    const same = updateTableCell(model, 1, 1, '  crlf  ');
    expect(same).toBe(model);
    expect(serializeGfmTable(same)).toBe(source);
  });

  it('supports borderless pipe tables and preserves indentation and trailing spaces', () => {
    const source = '  Col A | Col B  \n  :--- | ---:  \n  one | two  ';
    const model = parseGfmTable(source)!;
    expect(model).not.toBeNull();
    expect(serializeGfmTable(model)).toBe(source);
    expect(getTableCellText(model, 0, 0)).toBe('Col A');
    expect(getTableCellText(model, 1, 1)).toBe('two');

    const edited = updateTableCell(model, 1, 0, 'updated');
    expect(serializeGfmTable(edited)).toBe('  Col A | Col B  \n  :--- | ---:  \n  updated | two  ');
  });

  it('handles header-only tables with zero body rows', () => {
    const source = '| A | B |\n| --- | --- |';
    const model = parseGfmTable(source)!;
    expect(tableRowCount(model)).toBe(1);
    expect(tableColumnCount(model)).toBe(2);
    expect(serializeGfmTable(model)).toBe(source);

    const withRow = appendTableRow(model);
    expect(tableRowCount(withRow)).toBe(2);
    expect(serializeGfmTable(withRow)).toBe('| A | B |\n| --- | --- |\n|  |  |');
  });

  it('rejects non-tables and mismatched delimiter counts', () => {
    expect(parseGfmTable('just a paragraph')).toBeNull();
    expect(parseGfmTable('| A | B |')).toBeNull();
    expect(parseGfmTable('| A | B |\n| --- |')).toBeNull();
    expect(parseGfmTable('| A | B |\n| not-a-delim | --- |')).toBeNull();
    expect(parseGfmTable('|\n|')).toBeNull();
  });
});

describe('table-model: pipe escaping and newline sanitization', () => {
  it('escapes literal | as \\| only in edited cells while preserving untouched escaped cells byte-for-byte', () => {
    const source = '| Left   | Right       |\n| ------ | ----------- |\n| a\\|b   | keep\\|this  |';
    const model = parseGfmTable(source)!;
    expect(getTableCellText(model, 1, 0)).toBe('a|b');
    expect(getTableCellText(model, 1, 1)).toBe('keep|this');

    const edited = updateTableCell(model, 1, 0, 'x|y|z');
    expect(serializeGfmTable(edited)).toBe(
      '| Left   | Right       |\n| ------ | ----------- |\n| x\\|y\\|z | keep\\|this  |',
    );

    const reparsed = parseGfmTable(serializeGfmTable(edited))!;
    expect(getTableCellText(reparsed, 1, 0)).toBe('x|y|z');
    expect(getTableCellText(reparsed, 1, 1)).toBe('keep|this');
  });

  it('round-trips literal pipes and backslash-pipe runs bijectively without splitting cells', () => {
    expect(escapeTableCellText('a|b')).toBe('a\\|b');
    expect(escapeTableCellText('[[Note|Alias]]')).toBe('[[Note\\|Alias]]');
    expect(escapeTableCellText('`a|b`')).toBe('`a\\|b`');
    expect(escapeTableCellText('a\\|b')).toBe('a\\\\\\|b');
    expect(escapeTableCellText('a\\\\|b')).toBe('a\\\\\\\\\\|b');

    expect(unescapeTableCellText(' a\\|b ')).toBe('a|b');
    expect(unescapeTableCellText(' a\\\\\\|b ')).toBe('a\\|b');
    expect(unescapeTableCellText(' a\\\\\\\\\\|b ')).toBe('a\\\\|b');
  });

  it('replaces raw LF, CRLF, and CR newlines with spaces inside edited cells', () => {
    expect(sanitizeTableCellText('line 1\nline 2\r\nline 3\rline 4')).toBe('line 1 line 2 line 3 line 4');

    const source = '| A | B |\n| --- | --- |\n| one | two |';
    const model = parseGfmTable(source)!;
    const edited = updateTableCell(model, 1, 0, 'first line\nsecond line\r\nthird');
    const serialized = serializeGfmTable(edited);
    expect(serialized).toBe('| A | B |\n| --- | --- |\n| first line second line third | two |');
    expect(serialized.split('\n')).toHaveLength(3);
  });

  it('appends rows matching the table indentation and pipe style without touching prior rows', () => {
    const source = '  | Key   | Value |\r\n  | ----- | ----- |\r\n  | eol   | crlf  |';
    const model = parseGfmTable(source)!;
    const appended = appendTableRow(model);
    expect(serializeGfmTable(appended)).toBe(
      '  | Key   | Value |\r\n  | ----- | ----- |\r\n  | eol   | crlf  |\r\n  |  |  |',
    );
  });

  it('computes accurate relative Markdown offsets for cells', () => {
    const source = '| Key   | Value |\n| ----- | ----- |\n| eol   | crlf  |';
    const model = parseGfmTable(source)!;
    const header0 = getCellMarkdownOffset(model, 0, 0, 1);
    const header1 = getCellMarkdownOffset(model, 0, 1, 1);
    const body0 = getCellMarkdownOffset(model, 1, 0, 1);
    const body1 = getCellMarkdownOffset(model, 1, 1, 1);

    expect(source.slice(header0, header0 + 3)).toBe('Key');
    expect(source.slice(header1, header1 + 5)).toBe('Value');
    expect(source.slice(body0, body0 + 3)).toBe('eol');
    expect(source.slice(body1, body1 + 4)).toBe('crlf');
  });
});
