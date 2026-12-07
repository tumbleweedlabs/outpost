import { type ReactNode } from 'react';
import { create } from 'zustand';
import { LazyBoundary, lazyComponent } from '../components/ui/lazy-boundary';
import { useCompose } from './compose/store';
import './shell-slots.css';

const LazyComposeHost = lazyComponent(() =>
  import('./compose/compose-sheet').then((m) => ({ default: m.ComposeHost })),
);

export type MailBadgeMode = 'count' | 'dot' | 'off';

export interface MailRailBadgeState {
  unreadCount: number;
  badgeMode: MailBadgeMode;
  hasAuthWarning: boolean;
  warningLabel: string;
  /** The count shown in the tab title, or 0 when the User turned it off. */
  titleUnreadCount: number;
}

interface MailShellSlotState extends MailRailBadgeState {
  composerContent: ReactNode | null;
  setRailBadge: (patch: Partial<MailRailBadgeState>) => void;
  setComposerContent: (content: ReactNode | null) => void;
  resetMailShellSlots: () => void;
}

const initialBadgeState: MailRailBadgeState = {
  unreadCount: 0,
  badgeMode: 'count',
  hasAuthWarning: false,
  warningLabel: 'Mail account needs reconnection',
  titleUnreadCount: 0,
};

// Shared shell slot state filled by later Mail tickets (live unread counts,
// reconnect warning indicator, and the cross-pillar docked composer) without
// needing further edits to the workspace shell.
export const useMailShellSlots = create<MailShellSlotState>((set) => ({
  ...initialBadgeState,
  composerContent: null,
  setRailBadge: (patch) => set((state) => ({ ...state, ...patch })),
  setComposerContent: (composerContent) => set({ composerContent }),
  resetMailShellSlots: () => set({ ...initialBadgeState, composerContent: null }),
}));

export function useMailRailAriaLabel(baseTitle: string): string {
  const unreadCount = useMailShellSlots((s) => s.unreadCount);
  const badgeMode = useMailShellSlots((s) => s.badgeMode);
  const hasAuthWarning = useMailShellSlots((s) => s.hasAuthWarning);
  const warningLabel = useMailShellSlots((s) => s.warningLabel);

  const parts = [baseTitle];
  if (badgeMode === 'count' && unreadCount > 0) {
    parts.push(`${unreadCount} unread`);
  } else if (badgeMode === 'dot' && unreadCount > 0) {
    parts.push('unread mail');
  }
  if (hasAuthWarning) {
    parts.push(warningLabel);
  }
  return parts.join(', ');
}

export function MailRailBadge() {
  const unreadCount = useMailShellSlots((s) => s.unreadCount);
  const badgeMode = useMailShellSlots((s) => s.badgeMode);
  const hasAuthWarning = useMailShellSlots((s) => s.hasAuthWarning);
  const warningLabel = useMailShellSlots((s) => s.warningLabel);

  const showCount = badgeMode === 'count' && unreadCount > 0;
  const showDot = badgeMode === 'dot' && unreadCount > 0;
  const countLabel = unreadCount > 99 ? '99+' : String(unreadCount);

  return (
    <span className="mail-rail-slot" data-testid="mail-rail-badge-slot" aria-hidden="true">
      {hasAuthWarning && (
        <span
          className="mail-rail-warning-dot"
          data-testid="mail-rail-warning-dot"
          title={warningLabel}
        />
      )}
      {showCount && (
        <span
          className="mail-rail-count"
          data-testid="mail-rail-count"
        >
          {countLabel}
        </span>
      )}
      {showDot && (
        <span
          className="mail-rail-dot"
          data-testid="mail-rail-dot"
        />
      )}
    </span>
  );
}

export function MailDockedComposerMount({ userID }: { userID: string }) {
  const composerContent = useMailShellSlots((s) => s.composerContent);
  const sessionKey = useCompose((s) => s.session?.key ?? null);
  const needsComposeHost = useCompose((s) => s.session?.placement === 'docked' || s.sending !== null);

  return (
    <div
      id="mail-docked-composer-slot"
      className="mail-composer-mount"
      data-testid="mail-docked-composer-slot"
      data-open={composerContent ? 'true' : 'false'}
    >
      {composerContent}
      {needsComposeHost && (
        <LazyBoundary
          label="Email composer"
          resetKey={sessionKey}
          onError={() => {
            const current = useCompose.getState().session;
            if (current?.placement === 'docked') {
              useCompose.getState().close(current.key);
            }
          }}
        >
          <LazyComposeHost userID={userID} />
        </LazyBoundary>
      )}
    </div>
  );
}
