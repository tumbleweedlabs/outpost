/*
 * The User's avatar: their initials in a circle. The profile photo ticket
 * adds the picture here, so every place that shows the avatar gets it.
 */
import './user-menu.css';

/** One or two initials: the first letters of the first and last words of `name`. */
export function userInitials(name: string): string {
  const words = name.trim().split(/\s+/u).filter(Boolean);
  const letter = (word: string | undefined) => Array.from(word ?? '')[0] ?? '';
  const initials = letter(words[0]) + (words.length > 1 ? letter(words[words.length - 1]) : '');
  return initials.toUpperCase() || 'U';
}

export function UserAvatar({ name }: { name: string }) {
  return <span className="user-avatar" aria-hidden="true">{userInitials(name)}</span>;
}
