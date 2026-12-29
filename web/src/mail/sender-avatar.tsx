import { useQueries } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import type { MailAddress } from './api';

export type MailDensity = components['schemas']['Preferences']['mail_density'];
export type SenderPhoto = components['schemas']['SenderPhoto'];

export const MAX_SENDER_PHOTO_BATCH = 100;

export const mailSenderPhotosPrefix = (userID: string) =>
  ['mail', userID, 'sender-photos'] as const;

const mailSenderPhotosPath = '/api/v1/mail/sender-photos' as const;

export interface SenderPhotoTarget {
  email?: string | null;
  messageID?: string | null;
}

export interface SenderPhotoBatch {
  addresses: string[];
  messageIDs: string[];
}

export function normalizeSenderEmail(raw?: string | null): string {
  return (raw ?? '').trim().toLowerCase();
}

/** Up to two initials from a sender's display name, falling back to their email local part. */
export function senderInitials(addr?: MailAddress | null): string {
  const name = addr?.name?.trim();
  if (name) {
    const cleaned = name.replace(/^[\s"'([{<]+|[\s"')\]}>]+$/g, '');
    const words = cleaned
      .split(/\s+/)
      .map((w) => w.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, ''))
      .filter((w) => /^[\p{L}\p{N}]/u.test(w));
    if (words.length >= 2) {
      return (Array.from(words[0]!)[0]! + Array.from(words[words.length - 1]!)[0]!).toUpperCase();
    }
    if (words.length === 1) {
      return Array.from(words[0]!)[0]!.toUpperCase();
    }
  }
  const email = addr?.address?.trim();
  if (email) {
    const local = email.split('@')[0] ?? email;
    const parts = local.split(/[._+-]+/).filter((w) => /^[\p{L}\p{N}]/u.test(w));
    if (parts.length >= 2) {
      return (Array.from(parts[0]!)[0]! + Array.from(parts[1]!)[0]!).toUpperCase();
    }
    const ch = Array.from(local).find((c) => /[\p{L}\p{N}]/u.test(c));
    if (ch) return ch.toUpperCase();
  }
  return '?';
}

/** Deterministic hue (0..330 in 30-degree steps) for a sender's initials badge. */
export function senderAvatarHue(seed: string): number {
  const key = seed.trim().toLowerCase();
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return (Math.abs(hash) % 12) * 30;
}

/** Deduplicates, normalizes, sorts and splits sender addresses into server-sized batches. */
export function chunkSenderAddresses(
  addresses: readonly (string | null | undefined)[],
): string[][] {
  const unique = new Set<string>();
  for (const raw of addresses) {
    const norm = normalizeSenderEmail(raw);
    if (norm) unique.add(norm);
  }
  const sorted = [...unique].sort();
  const chunks: string[][] = [];
  for (let i = 0; i < sorted.length; i += MAX_SENDER_PHOTO_BATCH) {
    chunks.push(sorted.slice(i, i + MAX_SENDER_PHOTO_BATCH));
  }
  return chunks;
}

/**
 * Deduplicates, normalizes, sorts and splits sender addresses and message IDs
 * (filtering out non-message IDs such as Outpost drafts) into server-sized batches.
 */
export function chunkSenderPhotoRequests(
  targets: readonly SenderPhotoTarget[],
): SenderPhotoBatch[] {
  const uniqueEmails = new Set<string>();
  const uniqueMessages = new Set<string>();
  for (const target of targets) {
    const norm = normalizeSenderEmail(target.email);
    if (norm) uniqueEmails.add(norm);
    const mid = (target.messageID ?? '').trim();
    if (mid.startsWith('msg_')) uniqueMessages.add(mid);
  }
  const emails = [...uniqueEmails].sort();
  const messageIDs = [...uniqueMessages].sort();
  const count = Math.max(
    Math.ceil(emails.length / MAX_SENDER_PHOTO_BATCH),
    Math.ceil(messageIDs.length / MAX_SENDER_PHOTO_BATCH),
  );
  const batches: SenderPhotoBatch[] = [];
  for (let i = 0; i < count; i++) {
    batches.push({
      addresses: emails.slice(i * MAX_SENDER_PHOTO_BATCH, (i + 1) * MAX_SENDER_PHOTO_BATCH),
      messageIDs: messageIDs.slice(i * MAX_SENDER_PHOTO_BATCH, (i + 1) * MAX_SENDER_PHOTO_BATCH),
    });
  }
  return batches;
}

export function senderPhotoEmailKey(email: string): string {
  return `email:${normalizeSenderEmail(email)}`;
}

export function senderPhotoMessageKey(messageID: string): string {
  return `msg:${messageID}`;
}

export function indexSenderPhotos(items: readonly SenderPhoto[]): Map<string, SenderPhoto> {
  const map = new Map<string, SenderPhoto>();
  for (const item of items) {
    if (item.message_id) {
      map.set(senderPhotoMessageKey(item.message_id), item);
    } else if (item.email) {
      map.set(senderPhotoEmailKey(item.email), item);
    }
  }
  return map;
}

/**
 * Resolves the avatar image for one row: an Outpost Contact photo matched by
 * sender email always wins; otherwise a per-message fallback (such as BIMI)
 * matched by messageID is used.
 */
export function resolveSenderPhoto(
  photos: ReadonlyMap<string, SenderPhoto> | undefined,
  email?: string | null,
  messageID?: string,
): SenderPhoto | undefined {
  if (!photos || photos.size === 0) return undefined;
  const norm = normalizeSenderEmail(email);
  if (norm) {
    const byEmail = photos.get(senderPhotoEmailKey(norm));
    if (byEmail) return byEmail;
  }
  if (messageID) {
    return photos.get(senderPhotoMessageKey(messageID));
  }
  return undefined;
}

const EMPTY_PHOTO_MAP: ReadonlyMap<string, SenderPhoto> = new Map();

/**
 * Keeps previously resolved sender photos visible while a refreshed batch
 * (for example after new mail arrives or another page loads) is still in
 * flight, then swaps cleanly to the fresh map once all chunks settle.
 */
export function mergePendingSenderPhotos(
  previous: ReadonlyMap<string, SenderPhoto>,
  fresh: ReadonlyMap<string, SenderPhoto>,
  allSettled: boolean,
): ReadonlyMap<string, SenderPhoto> {
  if (allSettled) return fresh;
  if (previous.size === 0) return fresh;
  if (fresh.size === 0) return previous;
  const merged = new Map(previous);
  for (const [key, photo] of fresh) {
    merged.set(key, photo);
  }
  return merged;
}

/**
 * Batched lookup of sender photos (Outpost Contacts and verified BIMI logos)
 * for the currently rendered rows. Only queries the server when `enabled` is
 * true (Comfortable density).
 */
export function useMailSenderPhotos(
  userID: string,
  targets: readonly SenderPhotoTarget[],
  enabled: boolean,
): ReadonlyMap<string, SenderPhoto> {
  const batches = useMemo(
    () => (enabled ? chunkSenderPhotoRequests(targets) : []),
    [enabled, targets],
  );
  const combined = useQueries({
    queries: batches.map((batch) => ({
      queryKey: [
        ...mailSenderPhotosPrefix(userID),
        batch.addresses.join(','),
        batch.messageIDs.join(','),
      ] as const,
      enabled,
      staleTime: 30_000,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const res = requireData(
          await apiClient.POST(mailSenderPhotosPath, {
            signal,
            body: {
              addresses: batch.addresses.length > 0 ? batch.addresses : undefined,
              message_ids: batch.messageIDs.length > 0 ? batch.messageIDs : undefined,
            },
          }),
        );
        return res.items ?? [];
      },
    })),
    combine: (results) => {
      const items: SenderPhoto[] = [];
      let allSettled = true;
      for (const result of results) {
        if (result.isPending || result.isError) allSettled = false;
        if (result.data) items.push(...result.data);
      }
      return { items, allSettled };
    },
  });

  const freshMap = useMemo(() => indexSenderPhotos(combined.items), [combined.items]);
  const [lastSettled, setLastSettled] = useState<{
    userID: string;
    map: ReadonlyMap<string, SenderPhoto>;
  }>({
    userID,
    map: EMPTY_PHOTO_MAP,
  });

  useEffect(() => {
    if (!enabled) return;
    if (combined.allSettled) {
      setLastSettled({ userID, map: freshMap });
    }
  }, [enabled, userID, combined.allSettled, freshMap]);

  const previousMap = lastSettled.userID === userID ? lastSettled.map : EMPTY_PHOTO_MAP;
  return useMemo(
    () =>
      enabled
        ? mergePendingSenderPhotos(previousMap, freshMap, combined.allSettled)
        : EMPTY_PHOTO_MAP,
    [enabled, previousMap, freshMap, combined.allSettled],
  );
}

export function MailSenderAvatar({
  sender,
  photo,
}: {
  sender?: MailAddress | null;
  photo?: SenderPhoto | null;
}) {
  const [failedURL, setFailedURL] = useState('');
  const showImage = Boolean(photo?.photo_url && failedURL !== photo.photo_url);
  const seed = sender?.address?.trim() || sender?.name?.trim() || 'mail';
  const hue = senderAvatarHue(seed);
  const initials = senderInitials(sender);

  if (showImage && photo) {
    return (
      <span
        className="mail-row-avatar"
        data-testid="mail-sender-avatar"
        data-avatar-source={photo.source}
        aria-hidden="true"
      >
        <img
          key={photo.photo_url}
          src={photo.photo_url}
          alt=""
          width={36}
          height={36}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onError={() => setFailedURL(photo.photo_url)}
        />
      </span>
    );
  }

  return (
    <span
      className="mail-row-avatar"
      data-testid="mail-sender-avatar"
      data-avatar-source="initials"
      data-initials=""
      style={{ '--avatar-hue': hue } as CSSProperties}
      aria-hidden="true"
    >
      {initials}
    </span>
  );
}
