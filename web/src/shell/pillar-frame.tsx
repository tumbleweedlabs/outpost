import type { ReactNode } from 'react';
import { PanelLeft } from 'lucide-react';
import type { Pillar } from './pillars';
import { useShellState } from './state';

/** `sidebar` may be left out (`undefined`) when a page shows no sidebar at its current size; the toggle then hides too. */
export function PillarLayout({ pillar, sidebar, children }: { pillar: Pillar; sidebar: ReactNode; children: ReactNode }) {
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  return (
    <div className="pillar-frame" data-testid="pillar-frame" data-pillar={pillar.path.slice(1)}>
      <header className="workspace-heading">
        {sidebar !== undefined && <><button type="button" className="icon-button" onClick={() => setSidebarOpen(!sidebarOpen)}
          aria-label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'} aria-expanded={sidebarOpen}
          aria-controls="pillar-sidebar" data-testid="sidebar-toggle">
          <PanelLeft aria-hidden="true" size={18} />
        </button>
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
