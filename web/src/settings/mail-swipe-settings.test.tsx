import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { MailSwipeActionsSetting } from './mail';

type Preferences = components['schemas']['Preferences'];

function renderSwipeSetting(prefs?: Partial<Preferences>): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (prefs) {
    client.setQueryData(preferencesQuery('usr_1').queryKey, {
      theme: 'slate',
      mode: 'system',
      surface: 'inset',
      etag: '"pref:1"',
      ...prefs,
    } as Preferences);
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MailSwipeActionsSetting userID="usr_1" />
    </QueryClientProvider>,
  );
}

describe('MailSwipeActionsSetting', () => {
  it('renders Swipe actions pickers, all canonical options, defaults, and helper note', () => {
    const html = renderSwipeSetting({
      mail_swipe_left: 'archive',
      mail_swipe_right: 'toggle_read',
    });
    expect(html).toContain('Swipe actions');
    expect(html).toContain('Applies on touch devices and the Outpost mobile app.');
    expect(html).toContain('data-testid="mail-swipe-left-select"');
    expect(html).toContain('data-testid="mail-swipe-right-select"');
    for (const label of [
      'Archive',
      'Trash',
      'Mark read / unread',
      'Snooze',
      'Pin',
      'Star',
      'Move',
      'Off',
    ]) {
      expect(html).toContain(`>${label}</option>`);
    }
    expect(html).toContain('<option value="archive" selected="">Archive</option>');
    expect(html).toContain('<option value="toggle_read" selected="">Mark read / unread</option>');
  });

  it('reflects non-default synced swipe preferences', () => {
    const html = renderSwipeSetting({ mail_swipe_left: 'trash', mail_swipe_right: 'none' });
    expect(html).toContain('<option value="trash" selected="">Trash</option>');
    expect(html).toContain('<option value="none" selected="">Off</option>');
  });
});
