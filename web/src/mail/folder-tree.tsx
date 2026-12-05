import { useMemo, useRef, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Clock,
  Ellipsis,
  FileText,
  Folder,
  FolderPlus,
  Inbox,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { Tip } from '../components/ui/icon-button';
import type { MailFolder } from './api';
import { MAIL_ROWS_DRAG_TYPE, folderIsProtected } from './folder-manage';

const ROLE_ORDER = ['inbox', 'snoozed', 'drafts', 'sent', 'archive', 'spam', 'trash'] as const;

const ROLE_LABELS: Record<string, string> = {
  inbox: 'Inbox',
  snoozed: 'Snoozed',
  drafts: 'Drafts',
  sent: 'Sent',
  archive: 'Archive',
  spam: 'Spam',
  trash: 'Trash',
};

export function folderIcon(role?: string) {
  switch (role) {
    case 'inbox': return Inbox;
    case 'snoozed': return Clock;
    case 'drafts': return FileText;
    case 'sent': return Send;
    case 'archive': return Archive;
    case 'trash': return Trash2;
    case 'spam': return ShieldAlert;
    default: return Folder;
  }
}

export function folderLabel(folder: MailFolder): string {
  return (folder.role && ROLE_LABELS[folder.role]) || folder.display_name;
}

type FolderNode = { folder: MailFolder; children: FolderNode[] };

function roleRank(role?: string): number {
  const i = ROLE_ORDER.indexOf((role ?? '') as (typeof ROLE_ORDER)[number]);
  return i < 0 ? ROLE_ORDER.length : i;
}

const byName = (a: FolderNode, b: FolderNode) =>
  a.folder.display_name.localeCompare(b.folder.display_name, undefined, { sensitivity: 'base', numeric: true });

/**
 * Builds the account's folder tree. Folders with a role are lifted to the
 * top in role order, wherever they sit on the server (Gmail keeps them under
 * "[Gmail]"). A container folder that cannot be opened and has nothing left
 * under it is dropped.
 */
export function buildFolderTree(folders: MailFolder[]): FolderNode[] {
  const nodes = new Map<string, FolderNode>();
  for (const f of folders) nodes.set(f.id, { folder: f, children: [] });
  const roots: FolderNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.folder.parent_id ? nodes.get(node.folder.parent_id) : undefined;
    if (node.folder.role || !parent) roots.push(node);
    else parent.children.push(node);
  }
  const prune = (list: FolderNode[]): FolderNode[] =>
    list
      .map((n) => ({ ...n, children: prune(n.children).sort(byName) }))
      .filter((n) => n.folder.selectable || n.children.length > 0);
  return prune(roots).sort((a, b) => roleRank(a.folder.role) - roleRank(b.folder.role) || byName(a, b));
}

function ancestorIDs(folders: MailFolder[], id: string | undefined): Set<string> {
  const byID = new Map(folders.map((f) => [f.id, f]));
  const out = new Set<string>();
  let cur = id ? byID.get(id) : undefined;
  while (cur?.parent_id && !out.has(cur.parent_id)) {
    out.add(cur.parent_id);
    cur = byID.get(cur.parent_id);
  }
  return out;
}

/** New folder, Rename, Delete and dropping messages, for one account's tree. */
export interface FolderTreeManage {
  onNewFolder: (parent?: MailFolder) => void;
  onRename: (folder: MailFolder) => void;
  onDelete: (folder: MailFolder) => void;
  /** The account of the messages being dragged, or null when nothing is. */
  dragAccountID: string | null;
  /** The folder the listed messages are in, which does not take them back. */
  dragFromFolderID?: string;
  onDropRows: (folder: MailFolder) => void;
  /** How many rows are checked, when they all belong to checkedAccountID. */
  checkedCount: number;
  checkedAccountID: string | null;
  /** Moves the checked rows into the folder: the keyboard way to drop them. */
  onMoveChecked: (folder: MailFolder) => void;
}

export function MailFolderTree({
  folders,
  selectedID,
  onSelect,
  manage,
}: {
  folders: MailFolder[];
  selectedID?: string;
  onSelect: (id: string) => void;
  manage?: FolderTreeManage;
}) {
  const tree = useMemo(() => buildFolderTree(folders), [folders]);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [dropID, setDropID] = useState<string | null>(null);
  // Drag events cross the folder button's own children, and Chromium gives
  // them no relatedTarget, so a count of enters minus leaves says when the
  // pointer has really left the folder.
  const dropDepth = useRef({ id: '', depth: 0 });
  const openForSelection = useMemo(() => ancestorIDs(folders, selectedID), [folders, selectedID]);

  const isExpanded = (id: string) => toggled[id] ?? openForSelection.has(id);

  function renderNodes(nodes: FolderNode[]) {
    return nodes.map(({ folder, children }) => {
      const Icon = folderIcon(folder.role);
      const label = folderLabel(folder);
      const branchID = `mail-folder-branch-${folder.id}`;
      const expanded = isExpanded(folder.id);
      const count = folder.unread_count > 0 ? <span className="mail-nav-count">{folder.unread_count}</span> : null;
      // Only a folder of the dragged messages' own account takes them, and
      // Snoozed takes mail only through Snooze.
      const takesDrop =
        !!manage &&
        manage.dragAccountID === folder.account_id &&
        folder.selectable &&
        folder.role !== 'snoozed' &&
        folder.id !== manage.dragFromFolderID;
      const takesChecked =
        !!manage &&
        manage.checkedCount > 0 &&
        manage.checkedAccountID === folder.account_id &&
        folder.selectable &&
        folder.id !== manage.dragFromFolderID;
      const menuID = `mail-folder-menu-${folder.id}`;
      const isProtected = folderIsProtected(folder, folders);
      const runMenu = (fn: () => void) => () => {
        document.getElementById(menuID)?.hidePopover();
        fn();
      };
      return (
        <li key={folder.id} className="mail-folder-node">
          <div className="mail-folder-row" data-drop={takesDrop && dropID === folder.id ? 'true' : undefined}>
            {folder.selectable ? (
              <button
                type="button"
                className="mail-nav-item"
                aria-current={selectedID === folder.id ? 'page' : undefined}
                title={folder.role ? folder.imap_name : undefined}
                data-folder-id={folder.id}
                onClick={() => onSelect(folder.id)}
                onDragEnter={(e) => {
                  if (!takesDrop || !e.dataTransfer.types.includes(MAIL_ROWS_DRAG_TYPE)) return;
                  e.preventDefault();
                  const d = dropDepth.current;
                  dropDepth.current = { id: folder.id, depth: d.id === folder.id ? d.depth + 1 : 1 };
                  setDropID(folder.id);
                }}
                onDragOver={(e) => {
                  if (!takesDrop || !e.dataTransfer.types.includes(MAIL_ROWS_DRAG_TYPE)) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dropID !== folder.id) setDropID(folder.id);
                }}
                onDragLeave={() => {
                  const d = dropDepth.current;
                  if (d.id !== folder.id) return;
                  d.depth -= 1;
                  if (d.depth <= 0) setDropID((cur) => (cur === folder.id ? null : cur));
                }}
                onDrop={(e) => {
                  dropDepth.current = { id: '', depth: 0 };
                  setDropID(null);
                  if (!takesDrop || !e.dataTransfer.types.includes(MAIL_ROWS_DRAG_TYPE)) return;
                  e.preventDefault();
                  manage?.onDropRows(folder);
                }}
              >
                <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
                {count}
              </button>
            ) : (
              <span className="mail-nav-item mail-nav-item-static">
                <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
              </span>
            )}
            {children.length > 0 && (
              <Tip label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}>
                <button
                  type="button"
                  className="mail-folder-disclosure"
                  aria-expanded={expanded}
                  aria-controls={branchID}
                  aria-label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
                  onClick={() => setToggled((prev) => ({ ...prev, [folder.id]: !expanded }))}
                >
                  {expanded ? <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" /> : <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />}
                </button>
              </Tip>
            )}
            {manage && (
              <>
                <Tip label="Folder actions">
                  <button
                    type="button"
                    className="mail-folder-more"
                    popoverTarget={menuID}
                    aria-label={`Folder actions for ${label}`}
                  >
                    <Ellipsis size={14} strokeWidth={1.75} aria-hidden="true" />
                  </button>
                </Tip>
                <div id={menuID} popover="auto" className="mail-folder-menu" aria-label={`Folder actions for ${label}`} role="group">
                  {takesChecked && (
                    <button type="button" onClick={runMenu(() => manage.onMoveChecked(folder))}>
                      Move {manage.checkedCount} selected here
                    </button>
                  )}
                  <button type="button" onClick={runMenu(() => manage.onNewFolder(folder))}>
                    New folder inside
                  </button>
                  {!isProtected && (
                    <>
                      <button type="button" onClick={runMenu(() => manage.onRename(folder))}>
                        Rename
                      </button>
                      <button type="button" data-danger="true" onClick={runMenu(() => manage.onDelete(folder))}>
                        Delete
                      </button>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
          {children.length > 0 && (
            <ul id={branchID} className="mail-folder-branch" hidden={!expanded}>
              {renderNodes(children)}
            </ul>
          )}
        </li>
      );
    });
  }

  return (
    <>
      {renderNodes(tree)}
      {manage && (
        <li className="mail-folder-node">
          <button type="button" className="mail-folder-new" onClick={() => manage.onNewFolder()}>
            <FolderPlus size={16} strokeWidth={1.5} aria-hidden="true" />
            <span>New folder</span>
          </button>
        </li>
      )}
    </>
  );
}
