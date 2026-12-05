import { useContext, type ReactNode } from 'react';
import { PanelLeft } from 'lucide-react';
import { Tip } from '../components/ui/icon-button';
import { shortcutBinding } from '../shortcuts/registry';
import type { Pillar } from './pillars';
import { ShellShortcuts } from './shortcut-actions';
import { useShellState } from './state';

/** `sidebar` may be left out (`undefined`) when a page shows no sidebar at its current size; the toggle then hides too. */
export function PillarLayout({ pillar, sidebar, children }: { pillar: Pillar; sidebar: ReactNode; children: ReactNode }) {
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  const shortcuts = useContext(ShellShortcuts);
  const toggleLabel = sidebarOpen ? 'Hide sidebar' : 'Show sidebar';
  return (
    <div className="pillar-frame" data-testid="pillar-frame" data-pillar={pillar.path.slice(1)}>
      <header className="workspace-heading">
        {sidebar !== undefined && <><Tip side="bottom" label={toggleLabel} shortcut={shortcutBinding('shell.toggleSidebar', shortcuts)}>
          <button type="button" className="icon-button" onClick={() => setSidebarOpen(!sidebarOpen)}
            aria-label={toggleLabel} aria-expanded={sidebarOpen}
            aria-controls="pillar-sidebar" data-testid="sidebar-toggle">
            <PanelLeft aria-hidden="true" size={18} />
          </button>
        </Tip>
        <span className="heading-divider" aria-hidden="true" /></>}
        <h1>{pillar.title}</h1>
      </header>
      <div className="pillar-panes" data-sidebar={sidebarOpen && sidebar !== undefined ? 'open' : 'closed'}>
        {sidebar !== undefined && <aside id="pillar-sidebar" className="pillar-sidebar" data-testid="pillar-sidebar" hidden={!sidebarOpen} aria-label={pillar.title + ' sidebar'}>
          {sidebar}
        </aside>}
        {children}
      </div>
    </div>
  );
}
