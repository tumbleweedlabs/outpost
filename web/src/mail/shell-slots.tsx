import type { ReactNode } from 'react';
import { create } from 'zustand';
import './mail.css';

export type MailBadgeMode = 'count' | 'dot' | 'off';

export interface MailRailBadgeState {
  unreadCount: number;
  badgeMode: MailBadgeMode;
  hasAuthWarning: boolean;
  warningLabel: string;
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

export function MailRailBadge({ userID: _userID }: { userID: string }) {
  const unreadCount = useMailShellSlots((s) => s.unreadCount);
  const badgeMode = useMailShellSlots((s) => s.badgeMode);
  const hasAuthWarning = useMailShellSlots((s) => s.hasAuthWarning);
  const warningLabel = useMailShellSlots((s) => s.warningLabel);

  const showCount = badgeMode === 'count' && unreadCount > 0;
  const showDot = badgeMode === 'dot' && unreadCount > 0;
  const countLabel = unreadCount > 99 ? '99+' : String(unreadCount);

  return (
    <span className="mail-rail-slot" data-testid="mail-rail-badge-slot" aria-hidden={!showCount && !showDot && !hasAuthWarning ? 'true' : undefined}>
      {hasAuthWarning && (
        <span
          className="mail-rail-warning-dot"
          data-testid="mail-rail-warning-dot"
          role="img"
          aria-label={warningLabel}
          title={warningLabel}
        />
      )}
      {showCount && (
        <span
          className="mail-rail-count"
          data-testid="mail-rail-count"
          aria-label={`${unreadCount} unread`}
        >
          {countLabel}
        </span>
      )}
      {showDot && (
        <span
          className="mail-rail-dot"
          data-testid="mail-rail-dot"
          aria-label="Unread mail"
        />
      )}
    </span>
  );
}

export function MailDockedComposerMount({ userID: _userID }: { userID: string }) {
  const composerContent = useMailShellSlots((s) => s.composerContent);

  return (
    <div
      id="mail-docked-composer-slot"
      className="mail-composer-mount"
      data-testid="mail-docked-composer-slot"
      data-open={composerContent ? 'true' : 'false'}
    >
      {composerContent}
    </div>
  );
}
