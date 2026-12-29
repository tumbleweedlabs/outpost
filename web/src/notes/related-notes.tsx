import { useQuery } from '@tanstack/react-query';
import { downloadItemURL } from '../drive/download';
import { AddToTasksMenu } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { openTaskDialog } from '../workbench/workbench-store';
import { isMarkdownFile } from './api';
import { isPlainLinkClick, noteLinkHref, readRelatedLinks, type RelatedNoteLink } from './link-api';

type OpenNote = (id: string, line?: number) => void;

function ReferenceList({
  items,
  incoming,
  truncated,
  open,
}: {
  items: RelatedNoteLink[];
  incoming: boolean;
  truncated: boolean;
  open: OpenNote;
}) {
  if (!items.length) return <p>{incoming ? 'No linked backlinks.' : 'No outgoing links.'}</p>;
  return (
    <>
      <ul className="notes-reference-list">
        {items.map((item, i) => {
          const target = incoming ? item.note : item.target;
          const line = incoming ? item.line : item.heading_line;
          const label = incoming
            ? item.note.name.slice(0, -3)
            : (!item.embed && item.label) || item.destination || target?.name;
          return (
            <li key={`${item.note.id}:${item.line}:${i}`}>
              {target?.in_note_folder ? (
                <a
                  href={noteLinkHref(target.id, line)}
                  title={target.path}
                  onClick={(event) => {
                    if (isPlainLinkClick(event)) {
                      event.preventDefault();
                      open(target.id, line);
                    }
                  }}
                >
                  {label}
                </a>
              ) : target ? (
                <a href={downloadItemURL(target.id)} title={target.path} download={target.name}>
                  {label}
                </a>
              ) : (
                <span className="notes-reference-unresolved" title="Note or file unavailable">
                  {label}
                </span>
              )}
              {incoming && <p>{item.excerpt}</p>}
              {!incoming && target && isMarkdownFile(target.name) && <small>{target.path}</small>}
            </li>
          );
        })}
      </ul>
      {truncated && <p>Showing the first {items.length} links.</p>}
    </>
  );
}

export function RelatedNotes({
  noteID,
  userID,
  open,
}: {
  noteID: string;
  userID: string;
  open: OpenNote;
}) {
  const links = useQuery({
    queryKey: ['notes', userID, 'related', noteID],
    queryFn: ({ signal }) => readRelatedLinks(noteID, signal),
    retry: false,
  });
  if (links.isPending) return <p role="status">Loading links…</p>;
  if (links.isError) {
    return (
      <p role="status">
        Could not load links.{' '}
        <button type="button" onClick={() => void links.refetch()}>
          Retry
        </button>
      </p>
    );
  }
  return (
    <>
      <section aria-label="Linked Backlinks" className="notes-reference-section">
        <h2>Linked Backlinks</h2>
        <ReferenceList
          items={links.data.backlinks ?? []}
          incoming
          truncated={links.data.backlinks_truncated}
          open={open}
        />
      </section>
      <section aria-label="Outgoing links" className="notes-reference-section">
        <h2>Outgoing links</h2>
        <ReferenceList
          items={links.data.outgoing ?? []}
          incoming={false}
          truncated={links.data.outgoing_truncated}
          open={open}
        />
      </section>
    </>
  );
}

export function NoteLinkedTasks({
  userID,
  noteID,
  title,
  inNoteFolder,
  onClosePanel,
}: {
  userID: string;
  noteID: string;
  title: string;
  inNoteFolder: boolean;
  onClosePanel?: () => void;
}) {
  const kind = inNoteFolder ? 'note' : 'file';
  return (
    <section aria-label="Linked tasks" className="notes-reference-section">
      <LinkedTasksList
        userID={userID}
        kind={kind}
        targetID={noteID}
        hideWhenEmpty={false}
        emptyText="No linked tasks."
        compact
        testID="note-linked-tasks"
        headerAction={
          <AddToTasksMenu
            userID={userID}
            target={{ kind, id: noteID, title }}
            variant="compact"
            testID="note-info-add-to-tasks"
            onBeforeNewTask={onClosePanel}
            onBeforeExistingPicker={onClosePanel}
          />
        }
        onOpenTask={(task) => {
          onClosePanel?.();
          openTaskDialog(task.ref);
        }}
      />
    </section>
  );
}
