import type { ReactNode, RefObject } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { FolderDialog, MoveFolderPicker, type FolderDialogState } from './folder-manage';
import { rowNoun, sharedFolderRole } from './mail-list-rows';
import { SnoozePickerDialog } from './snooze/snooze-menu';
import { MailSourceDialog } from './source-dialog';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';

interface MailDialogsProps {
  userID: string;
  view: MailViewData;
  reading: MailReadingController;
  triage: MailTriageController;
  taskPickerDialog: ReactNode;
  folderDialog: FolderDialogState | null;
  onCloseFolderDialog: () => void;
  listPaneRef: RefObject<HTMLElement | null>;
  onClearSelectionAndReader: () => void;
}

export function MailDialogs({
  userID,
  view,
  reading,
  triage,
  taskPickerDialog,
  folderDialog,
  onCloseFolderDialog,
  listPaneRef,
  onClearSelectionAndReader,
}: MailDialogsProps) {
  const { grouping, folders, selection, zone } = view;
  const searchActive = view.search.active;
  const { activeMessage, sourceOpen } = reading;
  const { moveRows, snoozeRows, inSnoozed, confirmDelete } = triage;

  return (
    <>
      {!grouping && (
        <MailSourceDialog
          userID={userID}
          messageID={activeMessage?.id ?? null}
          subject={activeMessage?.subject ?? ''}
          open={sourceOpen}
          onClose={() => reading.setSourceOpen(false)}
        />
      )}
      {taskPickerDialog}
      {folderDialog && (
        <FolderDialog
          userID={userID}
          state={folderDialog}
          folders={folders}
          draftsAccountCounts={view.draftsAccountCounts}
          onEmptied={(emptied) => {
            if (selection.kind === 'folder' && selection.id === emptied.id) {
              onClearSelectionAndReader();
              // When the in-view Empty button unmounts, return focus to the
              // active folder item (or the list pane on compact screens) so
              // focus does not drop to <body>.
              requestAnimationFrame(() => {
                const active = document.activeElement;
                if (!active || active === document.body) {
                  const folderBtn = document.querySelector<HTMLElement>(
                    `.mail-folder-row[data-folder-id="${CSS.escape(emptied.id)}"] button.mail-nav-item`,
                  );
                  if (folderBtn && folderBtn.offsetParent !== null) {
                    folderBtn.focus();
                  } else {
                    listPaneRef.current?.focus();
                  }
                }
              });
            }
          }}
          onClose={onCloseFolderDialog}
        />
      )}
      {moveRows && (
        <MoveFolderPicker
          userID={userID}
          folders={folders}
          accountIDs={[...new Set(moveRows.map((row) => row.accountID))]}
          count={moveRows.length}
          excludeFolderID={!searchActive && selection.kind === 'folder' ? selection.id : undefined}
          excludeRole={sharedFolderRole(moveRows)}
          onMove={(folder) => triage.runAction('move', moveRows, undefined, folder.id)}
          onClose={() => triage.setMoveRows(null)}
        />
      )}
      {snoozeRows && (
        <SnoozePickerDialog
          zone={zone}
          snoozedUntil={snoozeRows.length === 1 ? snoozeRows[0]?.snoozedUntil : undefined}
          canUnsnooze={inSnoozed}
          onSnooze={(wakeAt) => {
            triage.runSnooze(snoozeRows, wakeAt);
            triage.setSnoozeRows(null);
          }}
          onUnsnooze={() => {
            triage.runUnsnooze(snoozeRows);
            triage.setSnoozeRows(null);
          }}
          onClose={() => triage.setSnoozeRows(null)}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title="Delete forever?"
          message={`${confirmDelete.rows.length === 1 ? `This ${rowNoun(confirmDelete.rows)} is` : `These ${confirmDelete.rows.length} ${rowNoun(confirmDelete.rows)}s are`} deleted for good. You can’t undo this.`}
          confirmLabel="Delete forever"
          destructive
          testID="mail-delete-confirm"
          onConfirm={() => {
            triage.runAction('delete', confirmDelete.rows, confirmDelete.allowed, undefined, true);
            triage.setConfirmDelete(null);
          }}
          close={() => triage.setConfirmDelete(null)}
        />
      )}
    </>
  );
}
