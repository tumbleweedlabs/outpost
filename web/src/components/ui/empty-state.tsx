/*
 * EmptyState: what a list or pane shows when it has nothing in it. An icon,
 * one line saying what is (not) here, and optionally the action that fills it.
 *
 *   <EmptyState icon={Inbox} message="No messages in this folder" />
 *   <EmptyState icon={NotebookPen} message="No notes yet"
 *     action={<button type="button" className="primary-button" onClick={create}>New note</button>} />
 *
 * `detail` adds a quieter second line when one line cannot say it. It uses
 * the shell's `.empty-state` look, so it matches the empty panes already in
 * Mail and Notes.
 */
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function EmptyState({
  icon: Icon,
  message,
  detail,
  action,
  testID,
}: {
  icon: LucideIcon;
  message: string;
  detail?: string;
  action?: ReactNode;
  testID?: string;
}) {
  return (
    <div className="empty-state" data-testid={testID}>
      <span className="empty-icon">
        <Icon size={22} aria-hidden="true" />
      </span>
      <h2>{message}</h2>
      {detail && <p>{detail}</p>}
      {action}
    </div>
  );
}
