import { autocompletion, pickedCompletion, type Completion, type CompletionSource } from '@codemirror/autocomplete';
import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, StateEffect, StateField, Text, type EditorState, type StateCommand } from '@codemirror/state';
import { EditorView, getTooltip, keymap, showTooltip, type Tooltip } from '@codemirror/view';
import { frontmatterEnd } from './obsidian-syntax';

const formats = {
  bold: { label: 'Bold', glyph: 'B', open: '**', close: '**' },
  italic: { label: 'Italic', glyph: 'I', open: '*', close: '*' },
  strike: { label: 'Strikethrough', glyph: 'S', open: '~~', close: '~~' },
  highlight: { label: 'Highlight', glyph: 'H', open: '==', close: '==' },
  code: { label: 'Inline code', glyph: '</>', open: '`', close: '`' },
  wikilink: { label: 'Link to note', glyph: '[[ ]]', open: '[[', close: ']]' },
};

type Format = keyof typeof formats;

export function formatSelection(format: Format): StateCommand {
  return ({ state, dispatch }) => {
    if (state.readOnly) return false;
    const changes = state.changeByRange((range) => {
      let { open, close } = formats[format];
      const text = state.sliceDoc(range.from, range.to);
      if (format === 'code' && text) {
        let longest = 0;
        for (const [run] of text.matchAll(/`+/g)) longest = Math.max(run.length, longest);
        const delimiter = '`'.repeat(longest + 1);
        const needsPadding = text.startsWith('`') || text.endsWith('`')
          || (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text));
        const padding = needsPadding ? ' ' : '';
        open = delimiter + padding;
        close = padding + delimiter;
      }
      if (range.empty) {
        const placeholder = format === 'wikilink' ? 'Note' : 'text';
        const start = range.from + open.length;
        return {
          changes: { from: range.from, insert: open + placeholder + close },
          range: EditorSelection.range(start, start + placeholder.length),
        };
      }
      return {
        changes: [{ from: range.from, insert: open }, { from: range.to, insert: close }],
        range: EditorSelection.range(range.anchor + open.length, range.head + open.length),
      };
    });
    dispatch(state.update({ ...changes, userEvent: 'input', annotations: isolateHistory.of('full') }));
    return true;
  };
}

export const formattingKeys = keymap.of([
  { key: 'Mod-b', run: formatSelection('bold') },
]);

const dismissFormatting = StateEffect.define<null>();

function createToolbar(view: EditorView) {
  const doc = view.dom.ownerDocument;
  const dom = doc.createElement('div');
  dom.className = 'cm-styled-toolbar';
  dom.setAttribute('role', 'toolbar');
  dom.setAttribute('aria-label', 'Text formatting');
  dom.setAttribute('focusgroup', 'toolbar wrap');
  for (const format of Object.keys(formats) as Format[]) {
    const { label, glyph } = formats[format];
    const button = doc.createElement('button');
    button.type = 'button';
    button.dataset.format = format;
    button.textContent = glyph;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.addEventListener('mousedown', (event) => {
      if (event.button === 0) event.preventDefault();
    });
    button.addEventListener('click', () => {
      formatSelection(format)(view);
      view.focus();
    });
    dom.append(button);
  }

  if (!('focusGroup' in dom)) installToolbarNavigation(dom);
  dom.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    view.focus();
    view.dispatch({ effects: dismissFormatting.of(null) });
  });
  return { dom, offset: { x: 0, y: 4 } };
}

function installToolbarNavigation(toolbar: HTMLElement) {
  const buttons = Array.from(toolbar.querySelectorAll('button'));
  buttons.forEach((button, index) => { button.tabIndex = index === 0 ? 0 : -1; });
  toolbar.addEventListener('focusin', (event) => {
    buttons.forEach((button) => { button.tabIndex = event.target === button ? 0 : -1; });
  });
  toolbar.addEventListener('keydown', (event) => {
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    const rtl = getComputedStyle(toolbar).direction === 'rtl';
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      case 'ArrowRight': next = current + (rtl ? -1 : 1); break;
      case 'ArrowLeft': next = current + (rtl ? 1 : -1); break;
      default: return;
    }
    event.preventDefault();
    buttons[(next + buttons.length) % buttons.length]?.focus();
  });
}

function formattingTooltip(state: EditorState): Tooltip | null {
  const { empty, from, to } = state.selection.main;
  return empty || state.readOnly ? null : { pos: from, end: to, above: true, create: createToolbar };
}

const formatting = StateField.define<Tooltip | null>({
  create: formattingTooltip,
  update(tooltip, transaction) {
    if (transaction.effects.some((effect) => effect.is(dismissFormatting))) return null;
    if (transaction.docChanged || !transaction.startState.selection.eq(transaction.state.selection)) {
      return formattingTooltip(transaction.state);
    }
    return tooltip;
  },
  provide: (field) => showTooltip.from(field),
});

function slashCommand(label: string, template: string, selection?: { from: number; to?: number }): Completion {
  return {
    label,
    apply(view, completion, from, to) {
      const { doc } = view.state;
      const line = doc.lineAt(from);
      const indent = from - line.from;
      const padding = ' '.repeat(indent);
      // Keep the inserted block separate from adjoining prose, quotes, and tables.
      const blankBefore = line.number > 1 && doc.line(line.number - 1).text.trim() !== '';
      const blankAfter = line.number < doc.lines && doc.line(line.number + 1).text.trim() !== '';
      const lines = template.split('\n').map((text, index) => index || blankBefore ? padding + text : text);
      if (blankBefore) lines.unshift('');
      if (blankAfter) lines.push('');
      const insert = Text.of(lines);
      const start = from + (blankBefore ? 1 + indent : 0);
      const position = (offset: number) => start + offset + (template.slice(0, offset).match(/\n/g)?.length ?? 0) * indent;
      const anchor = position(selection?.from ?? template.length);
      const head = selection?.to === undefined ? anchor : position(selection.to);
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor, head },
        annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
        userEvent: 'input.complete',
        scrollIntoView: true,
      });
    },
  };
}

const slashCommands = [
  slashCommand('Heading 1', '# '),
  slashCommand('Heading 2', '## '),
  slashCommand('Heading 3', '### '),
  slashCommand('Checklist', '- [ ] '),
  slashCommand('Tip callout', '> [!tip] Tip\n> '),
  slashCommand('Warning callout', '> [!warning] Warning\n> '),
  slashCommand('Info callout', '> [!info] Info\n> '),
  slashCommand('Note callout', '> [!note] Note\n> '),
  slashCommand('Danger callout', '> [!danger] Danger\n> '),
  slashCommand('Code block', '```\n\n```', { from: 4 }),
  slashCommand('Image embed', '![[image.png]]', { from: 3, to: 12 }),
  slashCommand('Table', '| Column A | Column B |\n| --- | --- |\n|  |  |', { from: 40 }),
  slashCommand('Divider', '---'),
];

export type OpenTemplatePicker = (insert: (source: string) => void) => void;

function templateCommand(open: OpenTemplatePicker): Completion {
  return {
    label: 'Template',
    apply(view, completion, from, to) {
      const { doc } = view.state;
      open((source) => {
        if (!view.dom.isConnected || view.state.doc !== doc || view.state.readOnly) {
          throw new Error('The note changed. Close the picker and type /template again.');
        }
        const insert = Text.of(source.split(/\r?\n/));
        view.dispatch({
          changes: { from, to, insert },
          selection: { anchor: from + insert.length },
          annotations: [pickedCompletion.of(completion), isolateHistory.of('full')],
          userEvent: 'input.complete',
          scrollIntoView: true,
        });
      });
    },
  };
}

const completeSlash = (openTemplate?: OpenTemplatePicker): CompletionSource => ({ state, pos }) => {
  if (state.readOnly || !state.selection.main.empty) return null;
  const line = state.doc.lineAt(pos);
  const text = line.text.replace(/\r$/, '');
  const match = /^( {0,3})\/[a-z0-9 -]*$/i.exec(text);
  if (!match || pos !== line.from + text.length || line.from < frontmatterEnd(state)) return null;
  const node = syntaxTree(state).resolveInner(pos, -1).cursor();
  do {
    if (['FencedCode', 'CodeBlock', 'InlineCode', 'ObsidianComment'].includes(node.name)) return null;
  } while (node.parent());
  const indent = match[1]!.length;
  const query = text.slice(indent + 1).toLowerCase();
  const commands = openTemplate ? [...slashCommands, templateCommand(openTemplate)] : slashCommands;
  const options = commands.filter(({ label }) => label.toLowerCase().includes(query));
  if (!options.length) return null;
  return {
    from: line.from + indent,
    options,
    filter: false,
    getMatch(completion) {
      const start = completion.label.toLowerCase().indexOf(query);
      return query ? [start, start + query.length] : [];
    },
  };
};

export const styledActions = (openTemplate?: OpenTemplatePicker) => [
  formatting,
  autocompletion({ override: [completeSlash(openTemplate)], interactionDelay: 0 }),
  EditorView.contentAttributes.of({ 'aria-keyshortcuts': 'Alt+F10' }),
  keymap.of([
    {
      key: 'Alt-F10',
      run(view) {
        const tooltip = view.state.field(formatting);
        const toolbar = tooltip && getTooltip(view, tooltip)?.dom;
        const button = toolbar?.querySelector<HTMLButtonElement>('button:not([tabindex="-1"])');
        if (!button) return false;
        button.focus({ preventScroll: true });
        return true;
      },
    },
  ]),
];
