import { Compass } from 'lucide-react';
import { useEffect } from 'react';
import type { ReactNode } from 'react';

export function Standalone({ title, children }: { title: string; children?: ReactNode }) {
  useEffect(() => { document.title = title + ' | Outpost'; }, [title]);
  return (
    <main className="standalone" data-testid="standalone-shell">
      <section className="standalone-panel" aria-labelledby="standalone-title">
        <span className="brand-mark"><Compass size={22} aria-hidden="true" /></span>
        <h1 id="standalone-title">{title}</h1>
        {children}
      </section>
    </main>
  );
}
