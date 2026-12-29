/*
 * A feature that is set up and running: a short summary in plain words and
 * the actions that change it (Edit, Test, Turn off).
 */
import { CheckCircle2, Lock } from 'lucide-react';
import type { ReactNode } from 'react';

export function StatusCard({
  title,
  lines,
  actions,
  managed = false,
  tone = 'ok',
  testID,
  children,
}: {
  title: string;
  lines: ReactNode[];
  actions?: ReactNode;
  /** Set in the server's config file or environment, so read-only here. */
  managed?: boolean;
  tone?: 'ok' | 'neutral';
  testID?: string;
  children?: ReactNode;
}) {
  return (
    <div className="admin-status-card" data-tone={tone} data-testid={testID}>
      <div className="admin-status-card-summary">
        <CheckCircle2 size={18} aria-hidden="true" />
        <div>
          <p className="admin-status-card-title">{title}</p>
          {lines.map((line, index) => (
            <p key={index} className="muted">
              {line}
            </p>
          ))}
          {managed && (
            <span className="admin-setting-badge">
              <Lock size={12} aria-hidden="true" />
              Managed by config
            </span>
          )}
        </div>
      </div>
      {actions && <div className="admin-status-card-actions">{actions}</div>}
      {children}
    </div>
  );
}
