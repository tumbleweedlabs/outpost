import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RecipientSuggestions, type RecipientSuggestion } from './recipient-suggestions';

const sampleItems: RecipientSuggestion[] = [
  { source: 'contact', name: 'Ada Lovelace', address: 'ada@example.com', address_book: 'Work' },
  { source: 'recent', name: 'Grace Hopper', address: 'grace@example.com' },
];

describe('RecipientSuggestions accessibility', () => {
  it('renders listbox and focusable option elements with Enter/Space keyboard activation', () => {
    const onPick = vi.fn();
    const element = RecipientSuggestions({
      listID: 'to-list',
      label: 'To',
      items: sampleItems,
      active: 0,
      onHover: vi.fn(),
      onPick,
    });

    const html = renderToStaticMarkup(element);
    expect(html).toContain('<div id="to-list" role="listbox" aria-label="To suggestions"');
    expect(html).toContain(
      '<div id="to-list-option-0" role="option" tabindex="-1" aria-selected="true"',
    );
    expect(html).toContain(
      '<div id="to-list-option-1" role="option" tabindex="-1" aria-selected="false"',
    );

    const optionElements = (element.props as { children: ReactElement[] }).children;
    const firstOptionProps = optionElements[0]!.props as {
      onKeyDown: (event: { key: string; preventDefault: () => void }) => void;
    };
    const preventEnter = vi.fn();
    firstOptionProps.onKeyDown({ key: 'Enter', preventDefault: preventEnter });
    expect(preventEnter).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(sampleItems[0]);

    const secondOptionProps = optionElements[1]!.props as {
      onKeyDown: (event: { key: string; preventDefault: () => void }) => void;
    };
    const preventSpace = vi.fn();
    secondOptionProps.onKeyDown({ key: ' ', preventDefault: preventSpace });
    expect(preventSpace).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(sampleItems[1]);
  });
});
