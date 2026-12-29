/*
 * The Navigation Rail: the six Pillars down the left edge, below the
 * Workspace Header. On tablet and desktop it is a fixed slim icons-only rail
 * (~56px), each item with a hover/focus tooltip naming the App and its
 * shortcut. On an upright phone the Pillars become the bottom app bar with
 * visible labels; on a sideways phone they become a slim icon-only left strip.
 */
import { Link } from '@tanstack/react-router';
import { Tip } from '../components/ui/icon-button';
import { useIsPhone } from '../lib/phone';
import { MailRailBadge, useMailRailAriaLabel } from '../mail/shell-slots';
import { shortcutBinding, type ShortcutDefinition } from '../shortcuts/registry';
import { TasksRailBadge, useTasksBadgeMode, useTasksRailAriaLabel } from '../tasks/rail-badge';
import type { FrozenAppRouteSnapshot } from './app-activity-context';
import { shellNavigationProps } from './chrome';
import { isDraftPillar, usePillarDraftFlags } from './drafts';
import {
  coreAppForPillarPath,
  isAtAppRoot,
  resolveAppNavigationTarget,
  scrollActiveAppToTop,
  type LastUrlByApp,
} from './last-app-url';
import { pillars } from './pillars';
import './rail.css';

export function Rail({
  userID,
  shortcuts,
  activeMatch = null,
  lastUrlByApp = {},
}: {
  userID: string;
  shortcuts: readonly ShortcutDefinition[];
  activeMatch?: FrozenAppRouteSnapshot | null;
  lastUrlByApp?: LastUrlByApp;
}) {
  const isPhone = useIsPhone();
  const mailAriaLabel = useMailRailAriaLabel('Mail');
  const tasksBadgeMode = useTasksBadgeMode(userID);
  const tasksAriaLabel = useTasksRailAriaLabel(userID, 'Tasks', tasksBadgeMode);
  const draftFlags = usePillarDraftFlags(userID);
  const activeApp = activeMatch?.app ?? null;

  return (
    <div className="rail" data-testid="navigation-rail" {...shellNavigationProps}>
      <nav className="rail-pillars" aria-label="Workspace navigation">
        {pillars.map(({ path: to, title, icon: Icon, action }) => {
          const slug = coreAppForPillarPath(to);
          const hasDraft = isDraftPillar(slug) && draftFlags[slug];
          const baseLabel =
            to === '/mail' ? mailAriaLabel : to === '/tasks' ? tasksAriaLabel : title;
          const entryLabel = hasDraft ? `${baseLabel}, unsaved draft` : baseLabel;
          const target = resolveAppNavigationTarget({
            targetApp: slug,
            activeApp,
            lastUrlByApp,
            allowActiveReset: true,
          })!;
          return (
            <Tip
              side="right"
              key={to}
              label={entryLabel}
              shortcut={shortcutBinding(action, shortcuts)}
              disabled={isPhone}
            >
              <Link
                to={target.to as never}
                search={target.search as never}
                resetScroll={target.resetScroll}
                className="rail-entry pillar-link"
                aria-label={entryLabel}
                activeProps={{ 'aria-current': 'page' }}
                data-testid={'nav-' + slug}
                data-has-draft={hasDraft ? 'true' : undefined}
                onClick={(event) => {
                  if (
                    target.isActiveReset &&
                    !event.defaultPrevented &&
                    event.button === 0 &&
                    !event.metaKey &&
                    !event.ctrlKey &&
                    !event.shiftKey &&
                    !event.altKey &&
                    isAtAppRoot(activeMatch, slug)
                  ) {
                    scrollActiveAppToTop();
                  }
                }}
              >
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
                {to === '/tasks' && <TasksRailBadge userID={userID} badgeMode={tasksBadgeMode} />}
              </Link>
            </Tip>
          );
        })}
      </nav>
    </div>
  );
}
