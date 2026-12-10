/*
 * The formatting bar above the note: an `Aa` menu of block styles, then Bold,
 * Italic, Checklist and Link. Every control writes plain Markdown through the
 * same commands as the keyboard, so it works in Styled and Raw mode alike.
 */
import type { EditorState, StateCommand } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { Bold, CaseSensitive, Check, Italic, Link2, ListChecks, Smile } from 'lucide-react';
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { insertEmojiInCodeMirror } from '../components/emoji/codemirror-emoji';
import { EmojiPickerPopover } from '../components/emoji/emoji-picker';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuCheckboxIndicator, MenuCheckboxItem, MenuRadioGroup, MenuRadioIndicator, MenuRadioItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { activeBlockStyle, blockStyles, formatSelection, inlineActive, insertLink, setBlockStyle, type BlockStyle } from './format-commands';
import { installToolbarNavigation } from './styled-actions';

export interface FormatState {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  block: BlockStyle;
}

export const emptyFormatState: FormatState = { bold: false, italic: false, strike: false, block: 'body' };

export function readFormatState(state: EditorState): FormatState {
  return { bold: inlineActive(state, 'bold'), italic: inlineActive(state, 'italic'), strike: inlineActive(state, 'strike'), block: activeBlockStyle(state) };
}

export function sameFormatState(a: FormatState, b: FormatState) {
  return a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.block === b.block;
}

const menuStyles: BlockStyle[] = ['title', 'heading', 'subheading', 'body', 'bullets', 'numbers', 'quote', 'code'];

export function FormatBar({ viewRef, active, disabled }: {
  viewRef: RefObject<EditorView | null>;
  active: FormatState;
  disabled?: boolean;
}) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const editorFocus = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (bar && !('focusGroup' in bar)) installToolbarNavigation(bar);
  }, []);

  function run(command: StateCommand) {
    const view = viewRef.current;
    if (!view || disabled) return;
    command(view);
    view.focus();
  }

  // Keep the caret in the note: a click on a button must not take focus from the editor.
  const keepFocus = (event: React.MouseEvent) => { if (event.button === 0) event.preventDefault(); };
  editorFocus.current = viewRef.current?.contentDOM ?? null;

  return (
    <div ref={barRef} role="toolbar" aria-label="Formatting" className="notes-format-bar"
      {...{ focusgroup: 'toolbar wrap' }} data-testid="notes-format-bar">
      <Menu side="bottom" align="start" label="Text style" finalFocus={editorFocus}
        trigger={<MenuTrigger render={<IconButton icon={CaseSensitive} label="Text style"
          disabled={disabled} onMouseDown={keepFocus} />} />}>
        <MenuRadioGroup value={menuStyles.includes(active.block) ? active.block : 'body'}>
          {menuStyles.map((style) => (
            <MenuRadioItem key={style} value={style} className="menu-item notes-style-item" data-style={style}
              closeOnClick onClick={() => run(setBlockStyle(style))}>
              <span className="menu-check"><MenuRadioIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuRadioIndicator></span>
              {blockStyles[style].label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
        <MenuSeparator className="menu-separator" />
        <MenuCheckboxItem checked={active.strike} className="menu-item notes-style-item" data-style="strike"
          closeOnClick onClick={() => run(formatSelection('strike'))}>
          <span className="menu-check"><MenuCheckboxIndicator><Check size={14} strokeWidth={1.75} aria-hidden="true" /></MenuCheckboxIndicator></span>
          <s>Strikethrough</s>
        </MenuCheckboxItem>
      </Menu>
      <span role="separator" aria-orientation="vertical" className="notes-format-separator" />
      <IconButton icon={Bold} label="Bold" shortcut="mod+b" aria-pressed={active.bold} disabled={disabled}
        onMouseDown={keepFocus} onClick={() => run(formatSelection('bold'))} />
      <IconButton icon={Italic} label="Italic" shortcut="mod+i" aria-pressed={active.italic} disabled={disabled}
        onMouseDown={keepFocus} onClick={() => run(formatSelection('italic'))} />
      <IconButton icon={ListChecks} label="Checklist" shortcut="mod+shift+l" aria-pressed={active.block === 'checklist'}
        disabled={disabled} onMouseDown={keepFocus} onClick={() => run(setBlockStyle('checklist'))} />
      <IconButton icon={Link2} label="Link" disabled={disabled}
        onMouseDown={keepFocus} onClick={() => run(insertLink)} />
      <EmojiPickerPopover
        label="Insert emoji"
        side="bottom"
        align="start"
        finalFocus={() => viewRef.current?.contentDOM ?? true}
        onSelect={(emoji) => {
          const view = viewRef.current;
          if (!view || disabled) return;
          insertEmojiInCodeMirror(view, emoji);
        }}
        trigger={
          <IconButton
            icon={Smile}
            label="Insert emoji"
            disabled={disabled}
            onMouseDown={keepFocus}
          />
        }
      />
    </div>
  );
}
