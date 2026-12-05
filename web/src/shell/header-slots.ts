/*
 * What the Workspace Header hands each of its slots. A slot is one component
 * in its own file (header-search.tsx, header-new.tsx,
 * header-notifications.tsx), so the ticket that fills a slot edits that file
 * and no other.
 */
import type { components } from '../api/schema';
import type { ShortcutDefinition } from '../shortcuts/registry';
import type { Pillar } from './pillars';

export interface HeaderSlotProps {
  user: components['schemas']['UserProfileResponse'];
  /** The current pathname, such as `/drive/folders/42`. */
  path: string;
  /** The Pillar on screen; `undefined` in User Settings and Admin. */
  pillar: Pillar | undefined;
  /** Every shortcut with this User's own bindings (look one up with `shortcutBinding`). */
  shortcuts: readonly ShortcutDefinition[];
}
