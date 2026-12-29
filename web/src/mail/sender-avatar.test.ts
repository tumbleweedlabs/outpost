import { describe, expect, it } from 'vitest';
import {
  chunkSenderAddresses,
  chunkSenderPhotoRequests,
  indexSenderPhotos,
  MAX_SENDER_PHOTO_BATCH,
  mergePendingSenderPhotos,
  normalizeSenderEmail,
  resolveSenderPhoto,
  senderAvatarHue,
  senderInitials,
  type SenderPhoto,
} from './sender-avatar';

describe('sender-avatar helpers', () => {
  it('normalizes sender emails by trimming and lowercasing', () => {
    expect(normalizeSenderEmail('  Alice@Example.COM ')).toBe('alice@example.com');
    expect(normalizeSenderEmail('')).toBe('');
    expect(normalizeSenderEmail(null)).toBe('');
  });

  it('derives initials from multi-word names, quoted names, single names, and email local parts', () => {
    expect(senderInitials({ name: 'Quinn Harper', address: 'quinn@harper.example' })).toBe('QH');
    expect(senderInitials({ name: '  "Ada Augusta Lovelace" ', address: 'ada@example.test' })).toBe(
      'AL',
    );
    expect(senderInitials({ name: 'Prince', address: 'prince@example.test' })).toBe('P');
    expect(senderInitials({ name: '', address: 'dana.reed@corp.example' })).toBe('DR');
    expect(senderInitials({ name: '', address: 'billing@vendor.example' })).toBe('B');
    expect(senderInitials({ name: 'Åsa Öberg', address: 'asa@example.test' })).toBe('ÅÖ');
    expect(senderInitials(null)).toBe('?');
  });

  it('produces deterministic hues independent of casing', () => {
    const a = senderAvatarHue('Quinn@Harper.Example');
    const b = senderAvatarHue('  quinn@harper.example ');
    expect(a).toBe(b);
    expect(a % 30).toBe(0);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(360);
  });

  it('deduplicates, normalizes, sorts, and chunks sender addresses', () => {
    expect(chunkSenderAddresses([' B@x.test ', 'a@x.test', 'b@x.test', '', null])).toEqual([
      ['a@x.test', 'b@x.test'],
    ]);

    const many = Array.from(
      { length: MAX_SENDER_PHOTO_BATCH + 5 },
      (_, i) => `user${String(i).padStart(3, '0')}@x.test`,
    );
    const chunks = chunkSenderAddresses(many);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(MAX_SENDER_PHOTO_BATCH);
    expect(chunks[1]).toHaveLength(5);
  });

  it('prefers Contact photos over message-scoped fallbacks like BIMI', () => {
    const items: SenderPhoto[] = [
      {
        email: 'alice@brand.example',
        source: 'contact',
        photo_url: '/api/v1/contacts/con_1/photo?v=2',
        contact_id: 'con_1',
      },
      {
        email: 'alice@brand.example',
        source: 'bimi',
        photo_url: '/api/v1/mail/bimi/brand.example',
        message_id: 'msg_1',
      },
      {
        email: 'billing@brand.example',
        source: 'bimi',
        photo_url: '/api/v1/mail/bimi/brand.example',
        message_id: 'msg_2',
      },
    ];
    const index = indexSenderPhotos(items);

    expect(resolveSenderPhoto(index, 'ALICE@brand.example', 'msg_1')?.source).toBe('contact');
    expect(resolveSenderPhoto(index, 'billing@brand.example', 'msg_2')?.source).toBe('bimi');
    // Unqualified message from same address does not get msg_2's BIMI logo.
    expect(resolveSenderPhoto(index, 'billing@brand.example', 'msg_3')).toBeUndefined();
  });

  it('retains previous photos while a refreshed batch is pending and replaces them once settled', () => {
    const quinn: SenderPhoto = {
      email: 'quinn@harper.example',
      source: 'contact',
      photo_url: '/api/v1/contacts/cnt_1/photo?v=1',
      contact_id: 'cnt_1',
    };
    const dana: SenderPhoto = {
      email: 'dana@corp.example',
      source: 'contact',
      photo_url: '/api/v1/contacts/cnt_2/photo?v=1',
      contact_id: 'cnt_2',
    };
    const previous = indexSenderPhotos([quinn]);
    const emptyFresh = indexSenderPhotos([]);
    const partialFresh = indexSenderPhotos([dana]);

    // While pending with no new data yet, previous photos stay intact (no flicker).
    const pendingEmpty = mergePendingSenderPhotos(previous, emptyFresh, false);
    expect(resolveSenderPhoto(pendingEmpty, 'quinn@harper.example')).toEqual(quinn);

    // While pending with partial chunk data, both previous and fresh entries are available.
    const pendingPartial = mergePendingSenderPhotos(previous, partialFresh, false);
    expect(resolveSenderPhoto(pendingPartial, 'quinn@harper.example')).toEqual(quinn);
    expect(resolveSenderPhoto(pendingPartial, 'dana@corp.example')).toEqual(dana);

    // Once settled, the fresh map replaces previous entries cleanly.
    const settled = mergePendingSenderPhotos(previous, partialFresh, true);
    expect(resolveSenderPhoto(settled, 'quinn@harper.example')).toBeUndefined();
    expect(resolveSenderPhoto(settled, 'dana@corp.example')).toEqual(dana);
  });

  it('chunks sender addresses and message IDs while filtering out drafts', () => {
    const batches = chunkSenderPhotoRequests([
      { email: ' B@brand.example ', messageID: 'msg_2' },
      { email: 'a@brand.example', messageID: 'msg_1' },
      { email: 'b@brand.example', messageID: 'msg_2' },
      { email: 'draft@brand.example', messageID: 'drf_1' },
      { email: null, messageID: '' },
    ]);
    expect(batches).toEqual([
      {
        addresses: ['a@brand.example', 'b@brand.example', 'draft@brand.example'],
        messageIDs: ['msg_1', 'msg_2'],
      },
    ]);

    const many = Array.from({ length: MAX_SENDER_PHOTO_BATCH + 3 }, (_, i) => ({
      email: `user${String(i).padStart(3, '0')}@brand.example`,
      messageID: `msg_${String(i).padStart(3, '0')}`,
    }));
    const split = chunkSenderPhotoRequests(many);
    expect(split).toHaveLength(2);
    expect(split[0]?.addresses).toHaveLength(MAX_SENDER_PHOTO_BATCH);
    expect(split[0]?.messageIDs).toHaveLength(MAX_SENDER_PHOTO_BATCH);
    expect(split[1]?.addresses).toHaveLength(3);
    expect(split[1]?.messageIDs).toHaveLength(3);
  });
});
