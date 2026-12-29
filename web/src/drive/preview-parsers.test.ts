import { describe, expect, it } from 'vitest';
import {
  decodeBoundedText,
  parseContentRangeTotal,
  parseDelimitedTable,
  tokenizeSource,
} from './preview-parsers';

describe('parseContentRangeTotal', () => {
  it('extracts total size from valid Content-Range headers', () => {
    expect(parseContentRangeTotal('bytes 0-2097151/5242880')).toBe(5242880);
    expect(parseContentRangeTotal('bytes */0')).toBe(0);
    expect(parseContentRangeTotal('bytes 0-10/*')).toBeNull();
    expect(parseContentRangeTotal(null)).toBeNull();
  });
});

describe('decodeBoundedText', () => {
  it('trims an incomplete trailing UTF-8 sequence when truncated', () => {
    const full = new TextEncoder().encode('hello 🌍');
    // Slice right in the middle of the 4-byte emoji.
    const cut = full.subarray(0, full.length - 2);
    expect(decodeBoundedText(cut, true)).toBe('hello ');
    expect(decodeBoundedText(full, true)).toBe('hello 🌍');
    expect(decodeBoundedText(full, false)).toBe('hello 🌍');
  });
});

describe('parseDelimitedTable', () => {
  it('parses RFC 4180 CSV with quotes, escaped quotes, and multiline cells', () => {
    const csv =
      '\uFEFFName,Notes,Amount\r\n"Alice, A.","Line 1\n""quoted""",10\r\nBob,Plain,20\r\n';
    const table = parseDelimitedTable(csv, ',', 1000, false);
    expect(table.headers).toEqual(['Name', 'Notes', 'Amount']);
    expect(table.rows).toEqual([
      ['Alice, A.', 'Line 1\n"quoted"', '10'],
      ['Bob', 'Plain', '20'],
    ]);
    expect(table.rowTruncated).toBe(false);
    expect(table.byteTruncated).toBe(false);
  });

  it('parses TSV and caps rows while reporting truncation', () => {
    const lines = ['Key\tValue'];
    for (let i = 1; i <= 1005; i += 1) {
      lines.push(`row-${i}\tval-${i}`);
    }
    const table = parseDelimitedTable(lines.join('\n'), '\t', 1000, false);
    expect(table.headers).toEqual(['Key', 'Value']);
    expect(table.rows).toHaveLength(1000);
    expect(table.rows[0]).toEqual(['row-1', 'val-1']);
    expect(table.rows[999]).toEqual(['row-1000', 'val-1000']);
    expect(table.rowTruncated).toBe(true);
  });

  it('drops an incomplete trailing fragment when byte-truncated', () => {
    const csv = 'Col1,Col2\na,1\nb,2\nc,incomp';
    const table = parseDelimitedTable(csv, ',', 1000, true);
    expect(table.rows).toEqual([
      ['a', '1'],
      ['b', '2'],
    ]);
    expect(table.byteTruncated).toBe(true);
  });
});

describe('tokenizeSource', () => {
  it('tokenizes HTML tags and attributes safely without executing markup', () => {
    const lines = tokenizeSource('<script type="text/javascript">alert(1)</script>', 'html');
    expect(lines).toHaveLength(1);
    expect(lines![0]).toEqual(
      expect.arrayContaining([
        { kind: 'tag', text: '<script' },
        { kind: 'attr', text: 'type' },
        { kind: 'string', text: '"text/javascript"' },
        { kind: 'tag', text: '</script' },
      ]),
    );
  });

  it('tokenizes JSON keys, strings, booleans, and numbers', () => {
    const lines = tokenizeSource('{"ok": true, "count": 42}', 'json');
    expect(lines![0]).toEqual(
      expect.arrayContaining([
        { kind: 'key', text: '"ok"' },
        { kind: 'keyword', text: 'true' },
        { kind: 'key', text: '"count"' },
        { kind: 'number', text: '42' },
      ]),
    );
  });

  it('skips per-line tokenization above the highlight byte cap', () => {
    expect(tokenizeSource('a'.repeat(250 * 1024), 'javascript')).toBeNull();
  });
});
