/*
 * The Navigation Rail: the five Pillars down the left edge, below the
 * Workspace Header. It shows icons only, each with a tooltip naming it and
 * its shortcut, until the User pins it open with the button at its foot;
 * then every Pillar shows its name. The choice holds on every page (see
 * state.ts). Below 768px the Pillars become the bottom tab bar and the pin
 * goes away.
 */
import { Link } from '@tanstack/react-router';
import { CircleHelp, Pin, PinOff } from 'lucide-react';
import { Tip } from '../components/ui/icon-button';
import { MailRailBadge, useMailRailAriaLabel } from '../mail/shell-slots';
import { shortcutBinding, type ShortcutDefinition } from '../shortcuts/registry';
import { shellNavigationProps } from './chrome';
import { usePillarDraftFlags, type DraftPillar } from './drafts';
import { pillars } from './pillars';
import { useShellState } from './state';
import './rail.css';

export function Rail({ userID, shortcuts }: { userID: string; shortcuts: readonly ShortcutDefinition[] }) {
  const pinned = useShellState((s) => s.railPinned);
  const toggleRail = useShellState((s) => s.toggleRail);
  const shortcutCardOpen = useShellState((s) => s.shortcutCardOpen);
  const toggleShortcutCard = useShellState((s) => s.toggleShortcutCard);
  const PinIcon = pinned ? PinOff : Pin;
  const pinLabel = pinned ? 'Unpin navigation rail (icons only)' : 'Pin navigation rail open (show labels)';
  const mailAriaLabel = useMailRailAriaLabel('Mail');
  const draftFlags = usePillarDraftFlags(userID);

  return (
    <div className="rail" data-expanded={pinned} data-testid="navigation-rail" {...shellNavigationProps}>
      <nav className="rail-pillars" aria-label="Workspace navigation">
        {pillars.map(({ path: to, title, icon: Icon, action }) => {
          const slug = to.slice(1);
          const hasDraft = slug !== 'drive' && draftFlags[slug as DraftPillar];
          const baseLabel = to === '/mail' ? mailAriaLabel : title;
          const entryLabel = hasDraft ? `${baseLabel}, unsaved draft` : baseLabel;
          return (
            <Tip side="right" key={to} label={entryLabel} shortcut={shortcutBinding(action, shortcuts)} disabled={pinned}>
              <Link to={to} search={to === '/drive' ? {} : undefined} className="rail-entry pillar-link" aria-label={entryLabel}
                activeProps={{ 'aria-current': 'page' }} data-testid={'nav-' + slug}
                data-has-draft={hasDraft ? 'true' : undefined}>
                <span className="rail-icon-wrap">
                  <Icon size={18} aria-hidden="true" />
                  {hasDraft && (
                    <span
                      className="rail-draft-dot"
                      data-testid={`nav-${slug}-draft-dot`}
                      aria-hidden="true"
                    />
                  )}
                </span>
                <span className="rail-label">{title}</span>
                {to === '/mail' && <MailRailBadge />}
              </Link>
            </Tip>
          );
        })}
      </nav>
      {/* The rail's foot: quiet controls that belong to the rail itself. */}
      <div className="rail-foot">
        <Tip side="right" label="Keyboard shortcuts" shortcut={shortcutBinding('shell.cheatSheet', shortcuts)} disabled={shortcutCardOpen}>
          <button type="button" className="rail-entry rail-toggle rail-shortcuts"
            aria-label="Keyboard shortcuts" aria-expanded={shortcutCardOpen}
            aria-controls={shortcutCardOpen ? 'shortcut-guide' : undefined}
            data-testid="rail-shortcuts" onClick={toggleShortcutCard}>
            <CircleHelp size={18} aria-hidden="true" /><span className="rail-label">Shortcuts</span>
          </button>
        </Tip>
        <Tip side="right" label={pinLabel} shortcut={shortcutBinding('shell.toggleRail', shortcuts)}>
          <button type="button" className="rail-entry rail-toggle"
            aria-label={pinLabel} aria-expanded={pinned} data-testid="rail-toggle" onClick={toggleRail}>
            <PinIcon size={18} aria-hidden="true" /><span className="rail-label">{pinned ? 'Unpin' : 'Pin open'}</span>
          </button>
        </Tip>
      </div>
    </div>
  );
}
