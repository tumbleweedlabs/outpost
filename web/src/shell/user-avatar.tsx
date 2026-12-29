/*
 * The User's avatar: their profile photo in a circle, or their initials when
 * they have none. Every place that shows the avatar uses this.
 */
import { useState } from 'react';
import './user-menu.css';

/** One or two initials: the first letters of the first and last words of `name`. */
export function userInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  const letter = (word: string | undefined) => Array.from(word ?? '')[0] ?? '';
  const initials = letter(words[0]) + (words.length > 1 ? letter(words[words.length - 1]) : '');
  return initials.toUpperCase() || 'U';
}

/** Where the signed-in User's photo is read. Each photo has its own tag, so a new photo has a new URL. */
export function userPhotoURL(photoETag: string): string {
  return '/api/v1/me/photo?v=' + encodeURIComponent(photoETag);
}

/**
 * `photoETag` is the profile's `photo_etag`. Without it no photo is asked
 * for, so a User with no photo costs no failed request. `label` names the
 * photo for a screen reader; leave it out where the avatar is decoration.
 */
export function UserAvatar({
  name,
  photoETag,
  label,
}: {
  name: string;
  photoETag?: string;
  label?: string;
}) {
  const src = photoETag ? userPhotoURL(photoETag) : undefined;
  // A photo that will not load (removed in another tab, say) falls back to initials.
  const [failed, setFailed] = useState('');
  const photo = src && failed !== src;
  return (
    <span className="user-avatar" aria-hidden={label ? undefined : true}>
      {photo ? (
        <img
          key={src}
          src={src}
          alt={label ?? ''}
          draggable={false}
          onError={() => setFailed(src)}
        />
      ) : (
        <span aria-hidden="true">{userInitials(name)}</span>
      )}
    </span>
  );
}
