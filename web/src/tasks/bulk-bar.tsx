import { Archive, ArrowRightLeft, Calendar, Flag, Tag, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { Popover } from '../components/ui/popover';
import { PillarSelectionBar } from '../shell/pillar-frame';
import type { Task, TaskActionExtensions, TaskColumn } from './api/types';
import { TASK_PRIORITY_OPTIONS } from './context-menu';
import './tasks.css';

function addDaysISO(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function nextMondayISO(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  const dayOfWeek = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const daysUntilMonday = dayOfWeek === 0 ? 1 : 8 - dayOfWeek;
  return addDaysISO(isoDate, daysUntilMonday);
}

export function TasksBulkBar({
  columns,
  today,
  selectedTasks,
  busy,
  onMove,
  onSetPriority,
  onSetDueDate,
  onClear,
  actionExtensions,
}: {
  columns: readonly TaskColumn[];
  today: string;
  selectedTasks: readonly Task[];
  busy: boolean;
  onMove: (column: TaskColumn) => void;
  onSetPriority: (priority: Task['priority']) => void;
  onSetDueDate: (dueDate: string) => void;
  onClear: () => void;
  actionExtensions?: TaskActionExtensions;
}) {
  const [dueInput, setDueInput] = useState(today);
  const count = selectedTasks.length;
  const overLimit = count > 100;
  const disabled = busy || overLimit || count === 0;
  const canMove = !disabled && selectedTasks.every((t) => !t.parent_id) && columns.length > 0;

  return (
    <PillarSelectionBar count={count} onClear={onClear} testID="tasks-bulk-bar">
      <div className="tasks-bulk-actions" role="toolbar" aria-label="Bulk task actions">
        <Menu
          side="bottom"
          align="start"
          sideOffset={4}
          label="Move selected tasks to column"
          trigger={
            <MenuTrigger
              className="secondary-button tasks-bulk-btn"
              disabled={!canMove}
              data-testid="tasks-bulk-move"
            >
              <ArrowRightLeft size={14} aria-hidden="true" />
              <span>Move</span>
            </MenuTrigger>
          }
        >
          {columns.map((col) => (
            <MenuItem
              key={col.id}
              className="menu-item"
              onClick={() => onMove(col)}
            >
              {col.name}
            </MenuItem>
          ))}
        </Menu>

        {actionExtensions?.onAddTag && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            disabled={disabled}
            data-testid="tasks-bulk-tag"
            onClick={() => actionExtensions.onAddTag?.(selectedTasks)}
          >
            <Tag size={14} aria-hidden="true" />
            <span>Tag</span>
          </button>
        )}

        <Menu
          side="bottom"
          align="start"
          sideOffset={4}
          label="Set priority for selected tasks"
          trigger={
            <MenuTrigger
              className="secondary-button tasks-bulk-btn"
              disabled={disabled}
              data-testid="tasks-bulk-priority"
            >
              <Flag size={14} aria-hidden="true" />
              <span>Priority</span>
            </MenuTrigger>
          }
        >
          {TASK_PRIORITY_OPTIONS.map((opt) => (
            <MenuItem
              key={opt.value}
              className="menu-item"
              onClick={() => onSetPriority(opt.value)}
            >
              {opt.label}
            </MenuItem>
          ))}
        </Menu>

        <Popover
          label="Set due date for selected tasks"
          testID="tasks-bulk-due-popover"
          className="tasks-due-popover"
          trigger={
            <button
              type="button"
              className="secondary-button tasks-bulk-btn"
              disabled={disabled}
              data-testid="tasks-bulk-due"
            >
              <Calendar size={14} aria-hidden="true" />
              <span>Due date</span>
            </button>
          }
        >
          {(close) => (
            <div className="tasks-due-popover-body">
              <div className="tasks-due-presets">
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onSetDueDate(today);
                    close();
                  }}
                >
                  Today
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onSetDueDate(addDaysISO(today, 1));
                    close();
                  }}
                >
                  Tomorrow
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    onSetDueDate(nextMondayISO(today));
                    close();
                  }}
                >
                  Next week
                </button>
              </div>
              <form
                className="tasks-due-custom"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!dueInput) return;
                  onSetDueDate(dueInput);
                  close();
                }}
              >
                <input
                  type="date"
                  aria-label="Choose due date"
                  data-testid="tasks-bulk-due-input"
                  value={dueInput}
                  onChange={(event) => setDueInput(event.target.value)}
                />
                <button
                  type="submit"
                  className="primary-button"
                  data-testid="tasks-bulk-due-apply"
                  disabled={!dueInput}
                >
                  Apply
                </button>
              </form>
              <button
                type="button"
                className="menu-item tasks-due-clear"
                data-testid="tasks-bulk-due-clear"
                onClick={() => {
                  onSetDueDate('');
                  close();
                }}
              >
                Clear due date
              </button>
            </div>
          )}
        </Popover>

        {actionExtensions?.renderBulkBarExtra?.({
          selectedTasks,
          busy,
          clearSelection: onClear,
        })}

        {actionExtensions?.onArchive && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            disabled={disabled}
            data-testid="tasks-bulk-archive"
            onClick={() => void actionExtensions.onArchive?.(selectedTasks)}
          >
            <Archive size={14} aria-hidden="true" />
            <span>Archive</span>
          </button>
        )}

        {actionExtensions?.onDelete && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            data-tone="danger"
            disabled={disabled}
            data-testid="tasks-bulk-delete"
            onClick={() => void actionExtensions.onDelete?.(selectedTasks)}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Delete</span>
          </button>
        )}

        {overLimit && (
          <span className="tasks-bulk-limit" role="status">
            Select up to 100 tasks
          </span>
        )}
      </div>
    </PillarSelectionBar>
  );
}
