import type { EditorView } from '@codemirror/view';
import { AtSign, Table2 } from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '../components/ui/icon-button';
import {
  computeExpandedFormatBarWidth,
  emptyFormatState,
  FormatBar,
  formatBarCapabilities,
  shouldCollapseFormatBarInsert,
  type FormatBarInsertAction,
  type FormatBarSurface,
} from './format-bar';

const nullViewRef: { current: EditorView | null } = { current: null };

function renderBar(surface: FormatBarSurface, extraInsertActions?: readonly FormatBarInsertAction[]) {
  return renderToStaticMarkup(
    <TooltipProvider>
      <FormatBar
        viewRef={nullViewRef}
        active={emptyFormatState}
        surface={surface}
        extraInsertActions={extraInsertActions}
      />
    </TooltipProvider>,
  );
}

describe('formatBarCapabilities', () => {
  it('enables horizontal rule on Notes, Drive, Scratchpad, and Workbench while excluding Task descriptions', () => {
    expect(formatBarCapabilities('notes')).toEqual({ insertHorizontalRule: true, compactInsert: false });
    expect(formatBarCapabilities('drive')).toEqual({ insertHorizontalRule: true, compactInsert: false });
    expect(formatBarCapabilities('scratchpad')).toEqual({ insertHorizontalRule: true, compactInsert: false });
    expect(formatBarCapabilities('workbench')).toEqual({ insertHorizontalRule: true, compactInsert: true });
    expect(formatBarCapabilities('task')).toEqual({ insertHorizontalRule: false, compactInsert: false });
  });
});

describe('shouldCollapseFormatBarInsert', () => {
  it('never collapses when there are no insert actions', () => {
    expect(shouldCollapseFormatBarInsert({
      insertCount: 0,
      compactInsert: true,
      isPhone: true,
      containerWidth: 120,
      requiredWidth: 250,
      currentlyCollapsed: false,
    })).toBe(false);
  });

  it('always collapses on phone viewports and compact surfaces like Workbench', () => {
    expect(shouldCollapseFormatBarInsert({
      insertCount: 1,
      compactInsert: true,
      isPhone: false,
      containerWidth: 400,
      requiredWidth: 236,
      currentlyCollapsed: false,
    })).toBe(true);

    expect(shouldCollapseFormatBarInsert({
      insertCount: 1,
      compactInsert: false,
      isPhone: true,
      containerWidth: 366,
      requiredWidth: 236,
      currentlyCollapsed: false,
    })).toBe(true);
  });

  it('collapses desktop bars when container width is below required width and applies hysteresis before expanding', () => {
    const required = computeExpandedFormatBarWidth(5, 3, 32); // 5 primary + HR/@/Table = 300px
    expect(required).toBe(300);

    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 340,
      requiredWidth: required,
      currentlyCollapsed: false,
    })).toBe(false);

    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 290,
      requiredWidth: required,
      currentlyCollapsed: false,
    })).toBe(true);

    // Inside hysteresis band [300, 312): stays collapsed instead of oscillating.
    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 306,
      requiredWidth: required,
      currentlyCollapsed: true,
    })).toBe(true);

    // Past hysteresis band (>= 312): expands back cleanly.
    expect(shouldCollapseFormatBarInsert({
      insertCount: 3,
      compactInsert: false,
      isPhone: false,
      containerWidth: 312,
      requiredWidth: required,
      currentlyCollapsed: true,
    })).toBe(false);
  });
});

describe('FormatBar rendering by surface', () => {
  for (const surface of ['notes', 'drive', 'scratchpad'] as const) {
    it(`renders Horizontal rule inline on desktop ${surface} without aria-pressed`, () => {
      const html = renderBar(surface);
      expect(html).toContain(`data-format-surface="${surface}"`);
      expect(html).toContain('data-overflow="expanded"');
      expect(html).toContain('aria-label="Horizontal rule"');
      expect(html).toContain('data-insert-action="horizontal-rule"');
      expect(html).not.toContain('data-testid="notes-format-insert-trigger"');
      // Action button must not carry aria-pressed.
      const hrButton = /<button[^>]*data-insert-action="horizontal-rule"[^>]*>/.exec(html)?.[0] ?? '';
      expect(hrButton).not.toContain('aria-pressed');
    });
  }

  it('collapses secondary insert controls into the Insert menu on Workbench', () => {
    const html = renderBar('workbench');
    expect(html).toContain('data-format-surface="workbench"');
    expect(html).toContain('data-overflow="compact"');
    expect(html).toContain('data-testid="notes-format-insert-trigger"');
    expect(html).toContain('aria-label="Insert"');
    expect(html).not.toContain('data-insert-action="horizontal-rule"');
  });

  it('keeps Task descriptions free of Horizontal rule and Insert menu controls', () => {
    const html = renderBar('task');
    expect(html).toContain('data-format-surface="task"');
    expect(html).toContain('data-overflow="expanded"');
    expect(html).not.toContain('Horizontal rule');
    expect(html).not.toContain('notes-format-insert-trigger');
  });

  it('integrates extraInsertActions (upcoming @ and Table buttons) into the same inline/compact Insert group', () => {
    const futureActions: FormatBarInsertAction[] = [
      { id: 'item-link', label: 'Link Outpost item', icon: AtSign, run: () => {} },
      { id: 'table', label: 'Insert table', icon: Table2, run: () => {} },
    ];

    const notesHtml = renderBar('notes', futureActions);
    expect(notesHtml).toContain('data-insert-action="horizontal-rule"');
    expect(notesHtml).toContain('data-insert-action="item-link"');
    expect(notesHtml).toContain('data-insert-action="table"');

    const workbenchHtml = renderBar('workbench', futureActions);
    expect(workbenchHtml).toContain('data-overflow="compact"');
    expect(workbenchHtml).toContain('data-testid="notes-format-insert-trigger"');
    expect(workbenchHtml).not.toContain('data-insert-action="item-link"');
    expect(workbenchHtml).not.toContain('data-insert-action="table"');
  });
});
