import { describe, expect, it } from 'vitest';
import {
  alignmentToCssTextAlign,
  appendTableRow,
  deleteTableColumn,
  deleteTableRow,
  escapeTableCellText,
  getCellMarkdownOffset,
  getTableCellText,
  getTableColumnAlignment,
  insertTableColumnLeft,
  insertTableColumnRight,
  insertTableRowAbove,
  insertTableRowBelow,
  parseGfmTable,
  sanitizeTableCellText,
  serializeGfmTable,
  setTableColumnAlignment,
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
    const source =
      '| Key   | Value |\r\n| :---- | ----: |\r\n| eol   | crlf  |\r\n| keep  | same  |';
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
    expect(sanitizeTableCellText('line 1\nline 2\r\nline 3\rline 4')).toBe(
      'line 1 line 2 line 3 line 4',
    );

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

describe('table-model: structural row, column, and alignment mutations', () => {
  it('inserts rows above and below body rows (and below header) while preserving untouched rows and CRLF byte-for-byte', () => {
    const source = [
      '| Key   | Value |',
      '| :---- | ----: |',
      '| one   | 1     |',
      '| two   | 2     |',
    ].join('\r\n');
    const model = parseGfmTable(source)!;

    // Cannot insert above the header row (row 0).
    expect(insertTableRowAbove(model, 0)).toBe(model);
    expect(insertTableRowAbove(model, 3)).toBe(model);

    // Insert above body row 2 ("two").
    const aboveTwo = insertTableRowAbove(model, 2);
    expect(serializeGfmTable(aboveTwo)).toBe(
      [
        '| Key   | Value |',
        '| :---- | ----: |',
        '| one   | 1     |',
        '|  |  |',
        '| two   | 2     |',
      ].join('\r\n'),
    );

    // Insert below header row (row 0 -> new first body row).
    const belowHeader = insertTableRowBelow(model, 0);
    expect(serializeGfmTable(belowHeader)).toBe(
      [
        '| Key   | Value |',
        '| :---- | ----: |',
        '|  |  |',
        '| one   | 1     |',
        '| two   | 2     |',
      ].join('\r\n'),
    );

    // Insert below body row 1 ("one").
    const belowOne = insertTableRowBelow(model, 1);
    expect(serializeGfmTable(belowOne)).toBe(
      [
        '| Key   | Value |',
        '| :---- | ----: |',
        '| one   | 1     |',
        '|  |  |',
        '| two   | 2     |',
      ].join('\r\n'),
    );
  });

  it('deletes body rows without touching remaining rows and blocks deleting the header row', () => {
    const source = '| Key   | Value |\n| :---- | ----: |\n| one   | 1     |\n| two   | 2     |';
    const model = parseGfmTable(source)!;

    expect(deleteTableRow(model, 0)).toBe(model);
    expect(deleteTableRow(model, 3)).toBe(model);

    const afterFirst = deleteTableRow(model, 1);
    expect(serializeGfmTable(afterFirst)).toBe(
      '| Key   | Value |\n| :---- | ----: |\n| two   | 2     |',
    );

    const headerOnly = deleteTableRow(afterFirst, 1);
    expect(tableRowCount(headerOnly)).toBe(1);
    expect(serializeGfmTable(headerOnly)).toBe('| Key   | Value |\n| :---- | ----: |');
  });

  it('inserts columns left and right preserving untouched cells and delimiter markers byte-for-byte', () => {
    const source = '| Key   | Value |\r\n| :---- | ----: |\r\n| one   | 1     |';
    const model = parseGfmTable(source)!;

    const leftOfZero = insertTableColumnLeft(model, 0);
    expect(tableColumnCount(leftOfZero)).toBe(3);
    expect(serializeGfmTable(leftOfZero)).toBe(
      '|  | Key   | Value |\r\n| --- | :---- | ----: |\r\n|  | one   | 1     |',
    );
    expect(parseGfmTable(serializeGfmTable(leftOfZero))).not.toBeNull();

    const rightOfZero = insertTableColumnRight(model, 0);
    expect(serializeGfmTable(rightOfZero)).toBe(
      '| Key   |  | Value |\r\n| :---- | --- | ----: |\r\n| one   |  | 1     |',
    );

    const rightOfLast = insertTableColumnRight(model, 1);
    expect(serializeGfmTable(rightOfLast)).toBe(
      '| Key   | Value |  |\r\n| :---- | ----: | --- |\r\n| one   | 1     |  |',
    );
  });

  it('keeps borderless pipe tables valid GFM when inserting edge columns or deleting down to 1 column', () => {
    const borderless = 'Col A | Col B\n:--- | ---:\none | two';
    const model = parseGfmTable(borderless)!;

    const insertedLeft = insertTableColumnLeft(model, 0);
    const leftMd = serializeGfmTable(insertedLeft);
    const reparsedLeft = parseGfmTable(leftMd)!;
    expect(reparsedLeft).not.toBeNull();
    expect(tableColumnCount(reparsedLeft)).toBe(3);
    expect(getTableCellText(reparsedLeft, 0, 0)).toBe('');
    expect(getTableCellText(reparsedLeft, 0, 1)).toBe('Col A');
    expect(getTableCellText(reparsedLeft, 0, 2)).toBe('Col B');

    const insertedRight = insertTableColumnRight(model, 1);
    const rightMd = serializeGfmTable(insertedRight);
    const reparsedRight = parseGfmTable(rightMd)!;
    expect(reparsedRight).not.toBeNull();
    expect(tableColumnCount(reparsedRight)).toBe(3);
    expect(getTableCellText(reparsedRight, 0, 0)).toBe('Col A');
    expect(getTableCellText(reparsedRight, 0, 1)).toBe('Col B');
    expect(getTableCellText(reparsedRight, 0, 2)).toBe('');

    const deletedToOne = deleteTableColumn(model, 1);
    const oneColMd = serializeGfmTable(deletedToOne);
    const reparsedOne = parseGfmTable(oneColMd)!;
    expect(reparsedOne).not.toBeNull();
    expect(tableColumnCount(reparsedOne)).toBe(1);
    expect(getTableCellText(reparsedOne, 0, 0)).toBe('Col A');
    expect(getTableCellText(reparsedOne, 1, 0)).toBe('one');

    // Deleting an outer column next to an empty cell on a borderless 3-column table
    // must add outer pipes so data never shifts columns or breaks the table.
    const emptyBodyEdge = parseGfmTable('A | B | C\n--- | --- | ---\n1 |  | 3')!;
    const afterDelCol0 = parseGfmTable(serializeGfmTable(deleteTableColumn(emptyBodyEdge, 0)))!;
    expect(afterDelCol0).not.toBeNull();
    expect(tableColumnCount(afterDelCol0)).toBe(2);
    expect(getTableCellText(afterDelCol0, 1, 0)).toBe('');
    expect(getTableCellText(afterDelCol0, 1, 1)).toBe('3');

    const emptyHeaderEdge = parseGfmTable('A |  | C\n--- | --- | ---\n1 | 2 | 3')!;
    const afterDelEmptyHeaderCol0 = parseGfmTable(
      serializeGfmTable(deleteTableColumn(emptyHeaderEdge, 0)),
    )!;
    expect(afterDelEmptyHeaderCol0).not.toBeNull();
    expect(tableColumnCount(afterDelEmptyHeaderCol0)).toBe(2);
    expect(getTableCellText(afterDelEmptyHeaderCol0, 0, 0)).toBe('');
    expect(getTableCellText(afterDelEmptyHeaderCol0, 0, 1)).toBe('C');

    const afterDelRightEdge = parseGfmTable(
      serializeGfmTable(deleteTableColumn(emptyBodyEdge, 2)),
    )!;
    expect(afterDelRightEdge).not.toBeNull();
    expect(tableColumnCount(afterDelRightEdge)).toBe(2);
    expect(getTableCellText(afterDelRightEdge, 1, 0)).toBe('1');
    expect(getTableCellText(afterDelRightEdge, 1, 1)).toBe('');

    // Appending or inserting rows in a 2-column borderless table produces clean
    // empty cells with no stray literal "|" character.
    const borderless2 = parseGfmTable('A | B\n--- | ---\n1 | 2')!;
    for (const mutated of [
      appendTableRow(borderless2),
      insertTableRowBelow(borderless2, 1),
      insertTableRowAbove(borderless2, 1),
    ]) {
      const reparsed = parseGfmTable(serializeGfmTable(mutated))!;
      expect(reparsed).not.toBeNull();
      expect(tableRowCount(reparsed)).toBe(3);
      const emptyRowIdx = mutated === insertTableRowAbove(borderless2, 1) ? 1 : 2;
      // Check whichever row is the newly inserted empty row has strictly empty cells.
      const rowTexts = [1, 2].map((r) => [
        getTableCellText(reparsed, r, 0),
        getTableCellText(reparsed, r, 1),
      ]);
      expect(rowTexts).toContainEqual(['', '']);
      expect(rowTexts).toContainEqual(['1', '2']);
      expect(emptyRowIdx).toBeGreaterThan(0);
    }
  });

  it('deletes columns when columnCount > 1, preserves untouched cells, and blocks deleting the last column', () => {
    const source = '| A   | B     | C   |\n| :--- | :---: | ---: |\n| 1   | 2     | 3   |';
    const model = parseGfmTable(source)!;

    const withoutMiddle = deleteTableColumn(model, 1);
    expect(serializeGfmTable(withoutMiddle)).toBe('| A   | C   |\n| :--- | ---: |\n| 1   | 3   |');

    const oneCol = deleteTableColumn(withoutMiddle, 0);
    expect(serializeGfmTable(oneCol)).toBe('| C   |\n| ---: |\n| 3   |');

    // Deleting the sole remaining column is a no-op.
    expect(deleteTableColumn(oneCol, 0)).toBe(oneCol);
  });

  it('updates only the target column delimiter cell for left/center/right alignment and leaves rows byte-for-byte intact', () => {
    const source = [
      '| Key   | Value | Notes     |',
      '| ----- | ----- | --------: |',
      '| eol   | crlf  | untouched |',
    ].join('\r\n');
    const model = parseGfmTable(source)!;

    const centered = setTableColumnAlignment(model, 1, 'center');
    expect(serializeGfmTable(centered)).toBe(
      [
        '| Key   | Value | Notes     |',
        '| ----- | :---: | --------: |',
        '| eol   | crlf  | untouched |',
      ].join('\r\n'),
    );

    const leftAligned = setTableColumnAlignment(centered, 0, 'left');
    expect(serializeGfmTable(leftAligned)).toBe(
      [
        '| Key   | Value | Notes     |',
        '| :--- | :---: | --------: |',
        '| eol   | crlf  | untouched |',
      ].join('\r\n'),
    );

    const rightAligned = setTableColumnAlignment(leftAligned, 1, 'right');
    expect(serializeGfmTable(rightAligned)).toBe(
      [
        '| Key   | Value | Notes     |',
        '| :--- | ---: | --------: |',
        '| eol   | crlf  | untouched |',
      ].join('\r\n'),
    );

    // Setting the same alignment again is a reference-preserving no-op.
    expect(setTableColumnAlignment(rightAligned, 1, 'right')).toBe(rightAligned);
  });
});
