import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SharedMarkdown } from './markdown';

function renderShared(source: string, folder?: { token: string; relative: string }): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <SharedMarkdown source={source} folder={folder} />
    </QueryClientProvider>,
  );
}

describe('SharedMarkdown public Share Link safety', () => {
  const sample = [
    'Review with [Dana Vance](outpost-item://contact/cnt_123),',
    'check [Q4 Roadmap](outpost-item://email/msg_456?mid=q4%40example.test),',
    'finish [Budget Task](outpost-item://task/T-12),',
    'join [Weekly Sync](outpost-item://event/evt_789?uid=sync%40example.test&occ=2026-12-14T09%3A00%3A00Z&date=2026-12-14),',
    'open [Deck.pdf](outpost-item://file/itm_111),',
    'and read [Launch Plan](outpost-item://note/itm_222).',
  ].join(' ');

  it('renders outpost-item:// links as inert plain text with no clickable href on single-file Share Links', () => {
    const html = renderShared(sample);
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
    expect(html).not.toContain('outpost-item://');
    for (const label of [
      'Dana Vance',
      'Q4 Roadmap',
      'Budget Task',
      'Weekly Sync',
      'Deck.pdf',
      'Launch Plan',
    ]) {
      expect(html).toContain(`<span class="share-note-reference">${label}</span>`);
    }
  });

  it('renders outpost-item:// links as inert plain text with no clickable href on folder-scoped Share Links', () => {
    const html = renderShared(sample, { token: 'share-tok-1', relative: 'Notes/Shared.md' });
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=');
    expect(html).not.toContain('outpost-item://');
    for (const label of [
      'Dana Vance',
      'Q4 Roadmap',
      'Budget Task',
      'Weekly Sync',
      'Deck.pdf',
      'Launch Plan',
    ]) {
      expect(html).toContain(`<span class="share-note-reference">${label}</span>`);
    }
  });
});
