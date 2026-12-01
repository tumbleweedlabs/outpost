import { useMemo, useState } from 'react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  Folder,
  Inbox,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type { MailFolder } from './api';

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

export function MailFolderTree({
  folders,
  selectedID,
  onSelect,
}: {
  folders: MailFolder[];
  selectedID?: string;
  onSelect: (id: string) => void;
}) {
  const tree = useMemo(() => buildFolderTree(folders), [folders]);
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const openForSelection = useMemo(() => ancestorIDs(folders, selectedID), [folders, selectedID]);

  const isExpanded = (id: string) => toggled[id] ?? openForSelection.has(id);

  function renderNodes(nodes: FolderNode[]) {
    return nodes.map(({ folder, children }) => {
      const Icon = folderIcon(folder.role);
      const label = folderLabel(folder);
      const branchID = `mail-folder-branch-${folder.id}`;
      const expanded = isExpanded(folder.id);
      const count = folder.unread_count > 0 ? <span className="mail-nav-count">{folder.unread_count}</span> : null;
      return (
        <li key={folder.id} className="mail-folder-node">
          <div className="mail-folder-row">
            {folder.selectable ? (
              <button
                type="button"
                className="mail-nav-item"
                aria-current={selectedID === folder.id ? 'page' : undefined}
                title={folder.role ? folder.imap_name : undefined}
                onClick={() => onSelect(folder.id)}
              >
                <Icon size={16} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
                {count}
              </button>
            ) : (
              <span className="mail-nav-item mail-nav-item-static">
                <Icon size={16} aria-hidden="true" />
                <span className="mail-nav-label">{label}</span>
              </span>
            )}
            {children.length > 0 && (
              <button
                type="button"
                className="mail-folder-disclosure"
                aria-expanded={expanded}
                aria-controls={branchID}
                aria-label={`${expanded ? 'Collapse' : 'Expand'} ${label}`}
                onClick={() => setToggled((prev) => ({ ...prev, [folder.id]: !expanded }))}
              >
                {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              </button>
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

  return <>{renderNodes(tree)}</>;
}
