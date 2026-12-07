import {
  ExternalLink,
  ListTodo,
  Maximize2,
  Minimize2,
  Minus,
  SquareKanban,
  X,
} from 'lucide-react';
import { Tip } from '../../components/ui/icon-button';
import type { TaskColumn } from '../api/types';
import { postFloatMessage, type TaskFloatView } from '../task-float-store';

export interface FloatHeaderProps {
  userID: string;
  mode: 'in-tab' | 'window';
  isCollapsed: boolean;
  autoFolded: boolean;
  effectiveView: TaskFloatView | 'window';
  todayCount: number;
  resolvedSourceValue: string;
  columns: readonly TaskColumn[];
  hasInboxColumn: boolean;
  onRestoreFromBar: () => void;
  onSelectSource: (nextSource: string) => void;
  onMinimize: () => void;
  onShrink: () => void;
  onExpand: () => void;
  onPopOut: () => void;
  onOpenBoard: () => void;
  onHide: () => void;
}

export function FloatHeader({
  userID,
  mode,
  isCollapsed,
  autoFolded,
  effectiveView,
  todayCount,
  resolvedSourceValue,
  columns,
  hasInboxColumn,
  onRestoreFromBar,
  onSelectSource,
  onMinimize,
  onShrink,
  onExpand,
  onPopOut,
  onOpenBoard,
  onHide,
}: FloatHeaderProps) {
  return (
    <header className="task-float-header">
      {isCollapsed ? (
        <button
          type="button"
          className="task-float-bar"
          data-testid="task-float-bar"
          onClick={onRestoreFromBar}
        >
          <ListTodo size={14} className="task-float-header-icon" aria-hidden="true" />
          <span className="task-float-bar-label">
            Tasks · {todayCount} today
          </span>
        </button>
      ) : (
        <>
          <ListTodo size={14} className="task-float-header-icon" aria-hidden="true" />
          <select
            className="task-float-source"
            data-testid="task-float-source"
            aria-label="What the Task List shows"
            value={resolvedSourceValue}
            onChange={(event) => onSelectSource(event.currentTarget.value)}
          >
            <option value="today">Today · {todayCount}</option>
            <option value="upcoming">Upcoming</option>
            <optgroup label="Columns">
              {columns.length === 0 ? (
                <option value="inbox">Inbox</option>
              ) : (
                <>
                  {!hasInboxColumn && <option value="inbox">Inbox</option>}
                  {columns.map((column) => (
                    <option
                      key={column.id}
                      value={column.role === 'inbox' ? 'inbox' : column.id}
                    >
                      {column.name}
                    </option>
                  ))}
                </>
              )}
            </optgroup>
          </select>
        </>
      )}

      <div className="task-float-actions">
        {mode === 'in-tab' && !autoFolded && (
          <>
            {!isCollapsed && (
              <Tip side="top" label="Minimize">
                <button
                  type="button"
                  className="icon-button"
                  data-testid="task-float-minimize"
                  aria-label="Minimize"
                  onClick={onMinimize}
                >
                  <Minus size={14} aria-hidden="true" />
                </button>
              </Tip>
            )}
            {effectiveView === 'expanded' ? (
              <Tip side="top" label="Shrink">
                <button
                  type="button"
                  className="icon-button"
                  data-testid="task-float-shrink"
                  aria-label="Shrink"
                  onClick={onShrink}
                >
                  <Minimize2 size={14} aria-hidden="true" />
                </button>
              </Tip>
            ) : (
              <Tip side="top" label="Expand">
                <button
                  type="button"
                  className="icon-button"
                  data-testid="task-float-expand"
                  aria-label="Expand"
                  onClick={onExpand}
                >
                  <Maximize2 size={14} aria-hidden="true" />
                </button>
              </Tip>
            )}
            <Tip side="top" label="Pop out">
              <button
                type="button"
                className="icon-button"
                data-testid="task-float-popout"
                aria-label="Pop out"
                onClick={onPopOut}
              >
                <ExternalLink size={14} aria-hidden="true" />
              </button>
            </Tip>
          </>
        )}

        {!autoFolded && (
          <Tip side={mode === 'window' ? 'bottom' : 'top'} label="Open Board">
            <button
              type="button"
              className="icon-button"
              data-testid="task-float-open-board"
              aria-label="Open Board"
              onClick={onOpenBoard}
            >
              <SquareKanban size={14} aria-hidden="true" />
            </button>
          </Tip>
        )}

        {mode === 'in-tab' ? (
          <Tip side="top" label="Hide Task List">
            <button
              type="button"
              className="icon-button"
              data-testid="task-float-hide"
              aria-label="Hide Task List"
              onClick={onHide}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </Tip>
        ) : (
          <Tip side="bottom" label="Close window">
            <button
              type="button"
              className="icon-button"
              data-testid="task-float-close-window"
              aria-label="Close window"
              onClick={() => {
                postFloatMessage({ type: 'popout-closed', userID });
                window.close();
              }}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </Tip>
        )}
      </div>
    </header>
  );
}
