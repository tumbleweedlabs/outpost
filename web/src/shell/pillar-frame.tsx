import { useState, type ReactNode } from 'react';
import { PanelLeft, Search } from 'lucide-react';
import type { Pillar } from './pillars';
import { useShellState } from './state';

export function PillarLayout({ pillar, sidebar, children }: { pillar: Pillar; sidebar: ReactNode; children: ReactNode }) {
  const sidebarOpen = useShellState((s) => s.sidebarOpen);
  const setSidebarOpen = useShellState((s) => s.setSidebarOpen);
  return (
    <div className="pillar-frame" data-testid="pillar-frame" data-pillar={pillar.path.slice(1)}>
      <header className="workspace-heading">
        <button type="button" className="icon-button" onClick={() => setSidebarOpen(!sidebarOpen)}
          aria-label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'} aria-expanded={sidebarOpen}
          aria-controls="pillar-sidebar" data-testid="sidebar-toggle">
          <PanelLeft aria-hidden="true" size={18} />
        </button>
        <span className="heading-divider" aria-hidden="true" />
        <h1>{pillar.title}</h1>
      </header>
      <div className="pillar-panes" data-sidebar={sidebarOpen ? 'open' : 'closed'}>
        <aside id="pillar-sidebar" className="pillar-sidebar" data-testid="pillar-sidebar" hidden={!sidebarOpen} aria-label={pillar.title + ' sidebar'}>
          {sidebar}
        </aside>
        {children}
      </div>
    </div>
  );
}

export function PillarFrame({ pillar }: { pillar: Pillar }) {
  const [filter, setFilter] = useState('');
  const { icon: Icon } = pillar;
  const hasMatch = pillar.section.toLowerCase().includes(filter.trim().toLowerCase());
  return (
    <PillarLayout pillar={pillar} sidebar={
      <>
        <label className="filter-field">
          <Search aria-hidden="true" size={16} />
          <input id="pillar-filter" data-testid="pillar-filter" type="search" placeholder="Filter sections"
            aria-label={'Filter ' + pillar.title + ' sections'} value={filter}
            onChange={(event) => setFilter(event.currentTarget.value)} />
        </label>
        <nav aria-label={pillar.title + ' sections'}>
          {hasMatch ? (
            <a className="section-link" href="#workspace-main" aria-current="page">
              <Icon aria-hidden="true" size={16} />{pillar.section}
            </a>
          ) : <p className="filter-empty" role="status">No matching sections</p>}
        </nav>
      </>
    }>
      <section className="work-surface pillar-surface" aria-label={pillar.section}>
        <div className="empty-state">
          <span className="empty-icon"><Icon aria-hidden="true" size={26} strokeWidth={1.5} /></span>
          <h2>{pillar.empty}</h2>
          <p>{pillar.description}</p>
        </div>
      </section>
    </PillarLayout>
  );
}
