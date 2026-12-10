import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Compartment, EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView, showTooltip } from '@codemirror/view';
import { describe, expect, it } from 'vitest';
import { canCompleteInMarkdown } from '../../notes/attachment-actions';
import { createMarkdownEditorState } from '../../notes/editor-buffer';
import { createEmojiShortcodeExtension } from './codemirror-emoji';
import {
  applyShortcodeReplacement,
  applySkinTone,
  buildEmojiDataset,
  EMOJI_RECENTS_STORAGE_KEY,
  EMOJI_SKIN_TONE_STORAGE_KEY,
  emojiShortcodeOptionId,
  findShortcodeTrigger,
  getLoadedEmojiDataset,
  loadEmojiDataset,
  loadRecentEmojis,
  loadSkinTone,
  MAX_RECENT_EMOJIS,
  recordRecentEmoji,
  saveSkinTone,
  searchEmojis,
  searchEmojiShortcodes,
  type RawCompactEmoji,
  type RawShortcodesMap,
} from './index';

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function createThrowingStorage(): Storage {
  const fail = (): never => {
    throw new Error('storage blocked');
  };
  return {
    get length() {
      return 0;
    },
    clear: fail,
    getItem: fail,
    key: fail,
    removeItem: fail,
    setItem: fail,
  };
}

const sampleCompact: RawCompactEmoji[] = [
  {
    hexcode: '1F604',
    unicode: '😄',
    label: 'grinning face with smiling eyes',
    group: 0,
    order: 4,
    tags: ['happy', 'joy', 'smile'],
  },
  {
    hexcode: '1F642',
    unicode: '🙂',
    label: 'slightly smiling face',
    group: 0,
    order: 15,
    tags: ['smile', 'pleasant'],
  },
  {
    hexcode: '1F44D',
    unicode: '👍',
    label: 'thumbs up',
    group: 1,
    order: 354,
    tags: ['+1', 'good', 'like', 'yes'],
    skins: [
      { hexcode: '1F44D-1F3FB', unicode: '👍🏻', label: 'thumbs up: light skin tone' },
      { hexcode: '1F44D-1F3FC', unicode: '👍🏼', label: 'thumbs up: medium-light skin tone' },
      { hexcode: '1F44D-1F3FD', unicode: '👍🏽', label: 'thumbs up: medium skin tone' },
      { hexcode: '1F44D-1F3FE', unicode: '👍🏾', label: 'thumbs up: medium-dark skin tone' },
      { hexcode: '1F44D-1F3FF', unicode: '👍🏿', label: 'thumbs up: dark skin tone' },
    ],
  },
  {
    hexcode: '1F91D',
    unicode: '🤝',
    label: 'handshake',
    group: 1,
    order: 360,
    tags: ['agreement', 'deal'],
    // Place a mixed-tone entry ahead of uniform tones to verify uniform hex matching.
    skins: [
      { hexcode: '1FAF1-1F3FB-200D-1FAF2-1F3FF', unicode: '🫱🏻‍🫲🏿' },
      { hexcode: '1F91D-1F3FB', unicode: '🤝🏻' },
      { hexcode: '1F91D-1F3FC', unicode: '🤝🏼' },
      { hexcode: '1F91D-1F3FD', unicode: '🤝🏽' },
      { hexcode: '1F91D-1F3FE', unicode: '🤝🏾' },
      { hexcode: '1F91D-1F3FF', unicode: '🤝🏿' },
    ],
  },
  {
    hexcode: '1F680',
    unicode: '🚀',
    label: 'rocket',
    group: 5,
    order: 900,
    tags: ['launch', 'ship', 'space'],
  },
  {
    hexcode: '1F3FB',
    unicode: '🏻',
    label: 'light skin tone',
    group: 2,
    order: 999,
  },
  {
    hexcode: '1F1E6',
    unicode: '🇦',
    label: 'regional indicator A',
  },
];

const sampleShortcodes: RawShortcodesMap = {
  '1F604': 'smile',
  '1F642': 'slight_smile',
  '1F44D': ['+1', 'thumbsup', 'yes'],
  '1F91D': 'handshake',
  '1F680': 'rocket',
};

describe('findShortcodeTrigger', () => {
  it('triggers after start-of-line or whitespace with 2+ valid shortcode characters', () => {
    expect(findShortcodeTrigger(':ro', 3)).toEqual({
      from: 0,
      to: 3,
      query: 'ro',
      hasTrailingColon: false,
    });
    expect(findShortcodeTrigger('hello :thumbsup', 15)).toEqual({
      from: 6,
      to: 15,
      query: 'thumbsup',
      hasTrailingColon: false,
    });
    expect(findShortcodeTrigger('line 1\n:fire', 12)).toEqual({
      from: 7,
      to: 12,
      query: 'fire',
      hasTrailingColon: false,
    });
    expect(findShortcodeTrigger('line 1\r\n:wave', 13)).toEqual({
      from: 8,
      to: 13,
      query: 'wave',
      hasTrailingColon: false,
    });
    expect(findShortcodeTrigger('\t:+1', 4)).toEqual({
      from: 1,
      to: 4,
      query: '+1',
      hasTrailingColon: false,
    });
    expect(findShortcodeTrigger('vote :-1', 8)).toEqual({
      from: 5,
      to: 8,
      query: '-1',
      hasTrailingColon: false,
    });
    expect(findShortcodeTrigger('\u00A0:heart', 7)).toEqual({
      from: 1,
      to: 7,
      query: 'heart',
      hasTrailingColon: false,
    });
  });

  it('includes an optional trailing colon whether before or right after the caret', () => {
    expect(findShortcodeTrigger('go :rocket:', 11)).toEqual({
      from: 3,
      to: 11,
      query: 'rocket',
      hasTrailingColon: true,
    });
    expect(findShortcodeTrigger('go :rocket:', 10)).toEqual({
      from: 3,
      to: 11,
      query: 'rocket',
      hasTrailingColon: true,
    });
    expect(findShortcodeTrigger(':rocket: next', 8)).toEqual({
      from: 0,
      to: 8,
      query: 'rocket',
      hasTrailingColon: true,
    });
  });

  it('never triggers on times, URLs, mid-word colons, short queries, or invalid characters', () => {
    expect(findShortcodeTrigger('10:30', 5)).toBeNull();
    expect(findShortcodeTrigger('Meet at 10:30', 13)).toBeNull();
    expect(findShortcodeTrigger('https://example.com', 8)).toBeNull();
    expect(findShortcodeTrigger('https://example.com', 19)).toBeNull();
    expect(findShortcodeTrigger('mailto:hello', 12)).toBeNull();
    expect(findShortcodeTrigger('foo:bar', 7)).toBeNull();
    expect(findShortcodeTrigger('word:smile', 10)).toBeNull();
    expect(findShortcodeTrigger(':a', 2)).toBeNull();
    expect(findShortcodeTrigger(' :', 2)).toBeNull();
    expect(findShortcodeTrigger('::ab', 4)).toBeNull();
    expect(findShortcodeTrigger(' ::ab', 5)).toBeNull();
    expect(findShortcodeTrigger(':ab::', 5)).toBeNull();
    expect(findShortcodeTrigger(':ROCKET', 7)).toBeNull();
    expect(findShortcodeTrigger(':two words', 10)).toBeNull();
    expect(findShortcodeTrigger(':a/b', 4)).toBeNull();
    // Emoticons starting with `-` or `+` (other than explicit `+1`/`-1`) never trigger.
    expect(findShortcodeTrigger('a :-p', 5)).toBeNull();
    expect(findShortcodeTrigger(':-o', 3)).toBeNull();
    expect(findShortcodeTrigger(':-)', 3)).toBeNull();
    expect(findShortcodeTrigger(':+a', 3)).toBeNull();
    // Cursor in the middle of an existing shortcode word should not split it.
    expect(findShortcodeTrigger(':rocket', 4)).toBeNull();
    // Out of bounds cursor positions.
    expect(findShortcodeTrigger(':rocket', -1)).toBeNull();
    expect(findShortcodeTrigger(':rocket', 99)).toBeNull();
  });
});

describe('applyShortcodeReplacement', () => {
  it('replaces :query and optional trailing : cleanly while keeping surrounding text intact', () => {
    const plain = 'Launch :rocket now';
    const m1 = findShortcodeTrigger(plain, 14)!;
    expect(applyShortcodeReplacement(plain, m1, '🚀')).toEqual({
      text: 'Launch 🚀 now',
      cursorPos: 7 + '🚀'.length,
    });

    const withTrailing = 'Launch :rocket: now';
    const m2 = findShortcodeTrigger(withTrailing, 15)!;
    expect(applyShortcodeReplacement(withTrailing, m2, '🚀')).toEqual({
      text: 'Launch 🚀 now',
      cursorPos: 7 + '🚀'.length,
    });

    const beforeTrailing = findShortcodeTrigger(withTrailing, 14)!;
    expect(applyShortcodeReplacement(withTrailing, beforeTrailing, '🚀')).toEqual({
      text: 'Launch 🚀 now',
      cursorPos: 7 + '🚀'.length,
    });
  });
});

describe('searchEmojis and searchEmojiShortcodes', () => {
  const dataset = buildEmojiDataset(sampleCompact, sampleShortcodes);

  it('excludes component and regional-indicator entries from the built dataset', () => {
    expect(dataset.entries.map((entry) => entry.hexcode)).toEqual([
      '1F604',
      '1F642',
      '1F44D',
      '1F91D',
      '1F680',
    ]);
  });

  it('ranks exact shortcode matches ahead of prefix, word-boundary, label, and tag matches', () => {
    const smileMatches = searchEmojiShortcodes(dataset, 'smile');
    expect(smileMatches[0]?.entry.hexcode).toBe('1F604');
    expect(smileMatches[0]?.matchedShortcode).toBe('smile');
    expect(smileMatches[1]?.entry.hexcode).toBe('1F642');

    // Matches label with spaces or underscores and keyword tags.
    expect(searchEmojis(dataset, 'thumbs up')[0]?.hexcode).toBe('1F44D');
    expect(searchEmojis(dataset, 'thumbsup')[0]?.hexcode).toBe('1F44D');
    expect(searchEmojis(dataset, '+1')[0]?.hexcode).toBe('1F44D');
    expect(searchEmojis(dataset, 'launch')[0]?.hexcode).toBe('1F680');
  });

  it('boosts recent emojis within the same rank tier without displacing exact matches', () => {
    // Both 1F604 and 1F642 match tag/label for "smil" via prefix/word,
    // while exact "smile" still puts 1F604 first even if 1F642 is recent.
    const exact = searchEmojiShortcodes(dataset, 'smile', { recentHexcodes: ['1F642'] });
    expect(exact[0]?.entry.hexcode).toBe('1F604');

    // Within equal rank (both have tag/substring matches), recent ranks ahead.
    const equalRankDataset = buildEmojiDataset(
      [
        { hexcode: 'A', unicode: '🅰️', label: 'alpha star', group: 0, order: 1, tags: ['spark'] },
        { hexcode: 'B', unicode: '🅱️', label: 'beta star', group: 0, order: 2, tags: ['spark'] },
      ],
      { A: 'alpha_star', B: 'beta_star' },
    );
    expect(searchEmojis(equalRankDataset, 'spark').map((e) => e.hexcode)).toEqual(['A', 'B']);
    expect(searchEmojis(equalRankDataset, 'spark', { recentHexcodes: ['B'] }).map((e) => e.hexcode)).toEqual(['B', 'A']);
  });

  it('respects limit and returns empty results for empty or colon-only queries', () => {
    expect(searchEmojis(dataset, '')).toEqual([]);
    expect(searchEmojis(dataset, '::')).toEqual([]);
    expect(searchEmojiShortcodes(dataset, 's', { limit: 1 })).toHaveLength(1);
  });
});

describe('skin-tone application and persistence', () => {
  const dataset = buildEmojiDataset(sampleCompact, sampleShortcodes);

  it('applies uniform skin tones for single-person and multi-person emojis and falls back cleanly', () => {
    const thumbs = dataset.byHexcode.get('1F44D')!;
    expect(applySkinTone(thumbs, 0)).toBe('👍');
    expect(applySkinTone(thumbs, 1)).toBe('👍🏻');
    expect(applySkinTone(thumbs, 3)).toBe('👍🏽');
    expect(applySkinTone(thumbs, 5)).toBe('👍🏿');

    // Handshake fixture puts a mixed tone first; uniform matching must still pick the pure tone.
    const handshake = dataset.byHexcode.get('1F91D')!;
    expect(applySkinTone(handshake, 1)).toBe('🤝🏻');
    expect(applySkinTone(handshake, 5)).toBe('🤝🏿');

    // Non-tone-capable emoji returns its default unicode for every tone.
    const rocket = dataset.byHexcode.get('1F680')!;
    expect(applySkinTone(rocket, 4)).toBe('🚀');
  });

  it('persists skin tone in storage and falls back to 0 on invalid or blocked storage', () => {
    const storage = createMemoryStorage();
    expect(loadSkinTone(storage)).toBe(0);
    saveSkinTone(4, storage);
    expect(storage.getItem(EMOJI_SKIN_TONE_STORAGE_KEY)).toBe('4');
    expect(loadSkinTone(storage)).toBe(4);

    storage.setItem(EMOJI_SKIN_TONE_STORAGE_KEY, '99');
    expect(loadSkinTone(storage)).toBe(0);

    const broken = createThrowingStorage();
    expect(() => saveSkinTone(2, broken)).not.toThrow();
    expect(loadSkinTone(broken)).toBe(0);
  });
});

describe('recents persistence', () => {
  it('prepends, deduplicates, caps at MAX_RECENT_EMOJIS, and tolerates corrupt or blocked storage', () => {
    const storage = createMemoryStorage();
    expect(loadRecentEmojis(storage)).toEqual([]);

    recordRecentEmoji('1F680', storage);
    recordRecentEmoji('1F44D', storage);
    recordRecentEmoji('1F680', storage);
    expect(loadRecentEmojis(storage)).toEqual(['1F680', '1F44D']);

    for (let i = 0; i < MAX_RECENT_EMOJIS + 5; i++) {
      recordRecentEmoji(`HEX_${i}`, storage);
    }
    const stored = loadRecentEmojis(storage);
    expect(stored).toHaveLength(MAX_RECENT_EMOJIS);
    expect(stored[0]).toBe(`HEX_${MAX_RECENT_EMOJIS + 4}`);

    storage.setItem(EMOJI_RECENTS_STORAGE_KEY, '{not-json');
    expect(loadRecentEmojis(storage)).toEqual([]);

    const broken = createThrowingStorage();
    expect(recordRecentEmoji('1F680', broken)).toEqual(['1F680']);
    expect(loadRecentEmojis(broken)).toEqual([]);
  });
});

describe('lazy emojibase-data loading and module boundaries', () => {
  it('lazily loads emojibase-data compact + emojibase shortcodes and caches the result', async () => {
    expect(getLoadedEmojiDataset()).toBeNull();
    const dataset = await loadEmojiDataset();
    expect(getLoadedEmojiDataset()).toBe(dataset);
    expect(dataset.entries.length).toBeGreaterThan(1500);

    const rocket = searchEmojiShortcodes(dataset, 'rocket', { limit: 5 });
    expect(rocket[0]?.entry.unicode).toBe('🚀');
    expect(rocket[0]?.matchedShortcode).toBe('rocket');

    const thumbs = searchEmojiShortcodes(dataset, 'thumbsup', { limit: 5 });
    expect(thumbs[0]?.entry.unicode).toBe('👍');
    expect(applySkinTone(thumbs[0]!.entry, 3)).toBe('👍🏽');

    // Second call returns the exact cached dataset instance.
    expect(await loadEmojiDataset()).toBe(dataset);

    // Inline shortcode search avoids false substring hits on numeric times like `:30`
    // while still matching exact numeric shortcodes like `:100` and `:+1`.
    expect(searchEmojiShortcodes(dataset, '30')).toEqual([]);
    expect(searchEmojiShortcodes(dataset, '100')[0]?.entry.unicode).toBe('💯');
    expect(searchEmojiShortcodes(dataset, '+1')[0]?.entry.unicode).toBe('👍');
  });

  it('keeps emoji-data lazy (no static emojibase-data or CLDR imports), index.ts free of @codemirror/*, and CSS layered', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const dataSrc = readFileSync(resolve(dir, 'emoji-data.ts'), 'utf8');
    const indexSrc = readFileSync(resolve(dir, 'index.ts'), 'utf8');
    const pickerSrc = readFileSync(resolve(dir, 'emoji-picker.tsx'), 'utf8');
    const menuSrc = readFileSync(resolve(dir, 'emoji-shortcode-menu.tsx'), 'utf8');
    const cssSrc = readFileSync(resolve(dir, 'emoji.css'), 'utf8');

    // No static imports from emojibase-data and no CLDR dataset usage.
    expect(dataSrc).not.toMatch(/^\s*import\s+.*['"]emojibase-data/m);
    expect(dataSrc).not.toContain('cldr');
    expect(dataSrc).toContain("import('emojibase-data/en/compact.json')");
    expect(dataSrc).toContain("import('emojibase-data/en/shortcodes/emojibase.json')");

    // Editor-agnostic entrypoints never import or re-export @codemirror/*.
    for (const source of [dataSrc, indexSrc, pickerSrc, menuSrc]) {
      expect(source).not.toMatch(/from\s+['"]@codemirror\//);
      expect(source).not.toMatch(/import\s*\(\s*['"]@codemirror\//);
    }

    // Component styles live in @layer components.emoji.
    expect(cssSrc).toContain('@layer components.emoji');
  });

  it('disables CodeMirror shortcode completion inside YAML frontmatter, fenced code, indented code, and inline code', () => {
    const doc = [
      '---',
      'title: :rocket',
      '---',
      'Body :rocket',
      '```',
      ':rocket',
      '```',
      '    :rocket',
      'Inline `:rocket` end',
    ].join('\n');

    const state = createMarkdownEditorState({
      doc,
      mode: 'raw',
      modeCompartment: new Compartment(),
    });

    const linePos = (lineNumber: number, text: string) => {
      const line = state.doc.line(lineNumber);
      const offset = line.text.indexOf(text);
      expect(offset).toBeGreaterThanOrEqual(0);
      return line.from + offset + text.length;
    };

    // Inside YAML frontmatter: disabled.
    expect(canCompleteInMarkdown(state, linePos(2, ':rocket'))).toBe(false);
    // Normal body text: enabled.
    expect(canCompleteInMarkdown(state, linePos(4, ':rocket'))).toBe(true);
    // Inside FencedCode: disabled.
    expect(canCompleteInMarkdown(state, linePos(6, ':rocket'))).toBe(false);
    // Inside 4-space indented CodeBlock: disabled.
    expect(canCompleteInMarkdown(state, linePos(8, ':rocket'))).toBe(false);
    // Inside InlineCode: disabled.
    expect(canCompleteInMarkdown(state, linePos(9, ':rocket'))).toBe(false);
  });

  it('exercises CodeMirror emojiShortcodeExtension lifecycle: typing-only open, ARIA attributes, modifiers/IME, trailing colon replacement, Escape, and blur', async () => {
    await loadEmojiDataset();

    const bundle = createEmojiShortcodeExtension();
    let state = EditorState.create({
      doc: 'see :smile',
      selection: { anchor: 0 },
      extensions: [bundle.extension],
    });

    const activeTooltips = (s: EditorState) => s.facet(showTooltip).filter((t) => t !== null);
    const contentAria = (s: EditorState): Record<string, string> => {
      const merged: Record<string, string> = {};
      for (const spec of s.facet(EditorView.contentAttributes)) {
        if (typeof spec === 'object' && spec) {
          Object.assign(merged, spec);
        }
      }
      return merged;
    };

    const fakeView = {
      get state() {
        return state;
      },
      dispatch(spec: TransactionSpec) {
        state = state.update(spec).state;
      },
    } as unknown as EditorView;

    const fireKeydown = (init: {
      key: string;
      shiftKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      altKey?: boolean;
      isComposing?: boolean;
    }) => {
      let prevented = false;
      let stopped = false;
      const event = {
        key: init.key,
        shiftKey: Boolean(init.shiftKey),
        ctrlKey: Boolean(init.ctrlKey),
        metaKey: Boolean(init.metaKey),
        altKey: Boolean(init.altKey),
        isComposing: Boolean(init.isComposing),
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
      } as unknown as KeyboardEvent;
      const handled = bundle.handleKeydown(event, fakeView);
      return { handled, prevented, stopped };
    };

    const fireBlur = () => {
      bundle.handleBlur({} as FocusEvent, fakeView);
    };

    // 1. Moving caret onto existing `:smile` without typing MUST NOT open the menu.
    state = state.update({ selection: { anchor: state.doc.length }, userEvent: 'select' }).state;
    expect(activeTooltips(state)).toHaveLength(0);
    expect(contentAria(state)['aria-expanded']).toBeUndefined();

    // 2. Pasting `:rocket` MUST NOT open the menu either.
    state = state.update({
      changes: { from: state.doc.length, insert: ' :rocket' },
      selection: { anchor: state.doc.length + ' :rocket'.length },
      userEvent: 'input.paste',
    }).state;
    expect(activeTooltips(state)).toHaveLength(0);

    // 3. Typing `:rocket` with a trailing `:` right after the caret opens the menu and sets ARIA attributes.
    state = state.update({
      changes: { from: 0, to: state.doc.length, insert: 'go :rocke:' },
      selection: { anchor: 9 },
      userEvent: 'select',
    }).state;
    state = state.update({
      changes: { from: 9, insert: 't' },
      selection: { anchor: 10 },
      userEvent: 'input.type',
    }).state;
    expect(activeTooltips(state)).toHaveLength(1);
    const aria = contentAria(state);
    expect(aria['aria-expanded']).toBe('true');
    expect(aria['aria-controls']).toMatch(/^emoji-shortcode-menu-\d+$/);
    expect(aria['aria-activedescendant']).toBe(emojiShortcodeOptionId(aria['aria-controls']!, 0));

    // 4. Modified keys (Shift+Tab, Mod+Enter) and IME composition do NOT accept or hijack.
    expect(fireKeydown({ key: 'Tab', shiftKey: true })).toEqual({ handled: false, prevented: false, stopped: false });
    expect(fireKeydown({ key: 'Enter', metaKey: true })).toEqual({ handled: false, prevented: false, stopped: false });
    expect(fireKeydown({ key: 'Enter', isComposing: true })).toEqual({ handled: false, prevented: false, stopped: false });
    expect(state.doc.toString()).toBe('go :rocket:');

    // 5. Blur closes the menu WITHOUT permanently suppressing it when user continues typing.
    fireBlur();
    expect(activeTooltips(state)).toHaveLength(0);
    expect(contentAria(state)['aria-expanded']).toBeUndefined();
    state = state.update({
      changes: { from: 9, to: 10, insert: '' },
      selection: { anchor: 9 },
      userEvent: 'delete.backward',
    }).state;
    state = state.update({
      changes: { from: 9, insert: 't' },
      selection: { anchor: 10 },
      userEvent: 'input.type',
    }).state;
    expect(activeTooltips(state)).toHaveLength(1);

    // 6. Plain Enter replaces `:rocket:` (including the trailing `:` after caret) with 🚀.
    const accepted = fireKeydown({ key: 'Enter' });
    expect(accepted).toEqual({ handled: true, prevented: true, stopped: true });
    expect(state.doc.toString()).toBe('go 🚀');
    expect(activeTooltips(state)).toHaveLength(0);

    // 7. Escape dismisses the menu, prevents default & stops propagation, and stays dismissed on continued typing.
    state = state.update({
      changes: { from: state.doc.length, insert: ' :smi' },
      selection: { anchor: state.doc.length + ' :smi'.length },
      userEvent: 'input.type',
    }).state;
    expect(activeTooltips(state)).toHaveLength(1);
    expect(fireKeydown({ key: 'Escape' })).toEqual({ handled: true, prevented: true, stopped: true });
    expect(activeTooltips(state)).toHaveLength(0);
    // Continuing to type on the dismissed trigger keeps it dismissed.
    state = state.update({
      changes: { from: state.doc.length, insert: 'l' },
      selection: { anchor: state.doc.length + 1 },
      userEvent: 'input.type',
    }).state;
    expect(activeTooltips(state)).toHaveLength(0);
  });
});
