import { describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import {
  isOpenNotificationTarget,
  registerOpenNotificationTarget,
} from '../notifications/web-push';
import { fetchNewestAllInboxes, NEWEST_MAIL_WINDOW } from './live-mail';

describe('fetchNewestAllInboxes', () => {
  it('requests All Inboxes sorted by newest so pinned mail cannot mask new arrivals', async () => {
    const getSpy = vi.spyOn(apiClient, 'GET').mockResolvedValue({
      data: {
        items: [
          {
            id: 'msg_fresh',
            account_id: 'mac_1',
            folder_id: 'mfl_1',
            thread_id: 'thr_1',
            uid: 42,
            subject: 'Just arrived',
            to: [],
            snippet: 'Fresh mail',
            received_at: '2026-12-05T12:00:00.000000Z',
            sort_at: '2026-12-05T12:00:00.000000Z',
            is_read: false,
            is_flagged: false,
            is_pinned: false,
            is_answered: false,
            is_draft: false,
            has_attachments: false,
            has_html: false,
            size_bytes: 128,
            etag: '"msg_fresh-1"',
          },
        ],
        has_more: true,
        next_cursor: null,
      },
      error: undefined,
      response: new Response(null, { status: 200 }),
    } as never);

    try {
      const items = await fetchNewestAllInboxes();
      expect(getSpy).toHaveBeenCalledWith('/api/v1/mail/messages', {
        params: { query: { view: 'all_inboxes', limit: NEWEST_MAIL_WINDOW, sort: 'newest' } },
      });
      expect(items.map((m) => m.id)).toEqual(['msg_fresh']);
    } finally {
      getSpy.mockRestore();
    }
  });
});

describe('open notification target tracking', () => {
  it('ref-counts open mail targets and releases cleanly on unmount', () => {
    expect(isOpenNotificationTarget('msg_1', 'thr_1')).toBe(false);

    const releaseThread = registerOpenNotificationTarget('thr_1');
    const releaseDup = registerOpenNotificationTarget('thr_1');
    const releaseMsg = registerOpenNotificationTarget('msg_1');

    expect(isOpenNotificationTarget('msg_other', 'thr_1')).toBe(true);
    expect(isOpenNotificationTarget('msg_1', 'thr_other')).toBe(true);
    expect(isOpenNotificationTarget('msg_other', 'thr_other')).toBe(false);

    releaseThread();
    // Second registration of thr_1 keeps it open until released too.
    expect(isOpenNotificationTarget('msg_other', 'thr_1')).toBe(true);

    // Calling release twice is idempotent and does not underflow.
    releaseThread();
    expect(isOpenNotificationTarget('msg_other', 'thr_1')).toBe(true);

    releaseDup();
    releaseMsg();
    expect(isOpenNotificationTarget('msg_1', 'thr_1')).toBe(false);
  });
});
