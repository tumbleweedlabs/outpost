import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { OutpostMark } from '../shell/outpost-mark';

export function Standalone({ title, children, wide = false }: { title: string; children?: ReactNode; wide?: boolean }) {
  useEffect(() => { document.title = title + ' | Outpost'; }, [title]);
  return (
    <main className="standalone" data-testid="standalone-shell">
      <section className="standalone-panel" data-wide={wide || undefined} aria-labelledby="standalone-title">
        <span className="brand-mark"><OutpostMark size={38} /></span>
        <h1 id="standalone-title">{title}</h1>
        {children}
      </section>
    </main>
  );
}
