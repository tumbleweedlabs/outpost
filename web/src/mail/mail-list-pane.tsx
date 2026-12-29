import { useQuery } from '@tanstack/react-query';
import { useVirtualizer, useWindowVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Crown,
  Paperclip,
  Pin,
  RefreshCw,
  Star,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { preferencesQuery } from '../api/queries';
import type { SelectionController } from '../components/selection';
import { ContextMenu, ContextMenuActionList } from '../components/ui/context-menu';
import { IconButton } from '../components/ui/icon-button';
import {
  SwipeableListProvider,
  SwipeableRow,
  useElementWidth,
  type SwipeableRowAction,
} from '../components/ui/swipeable-row';
import { showToast } from '../components/ui/toast';
import { PillarBar, PillarBarLead } from '../shell/pillar-frame';
import { hasCanonicalOperator, toggleOperatorToken } from '../shell/search-operators';
import { useDateTimePreferences } from '../lib/date-time';
import { useToday } from '../lib/use-now';
import {
  buildStickyRangeExtractor,
  computeStickyPush,
  DEFAULT_VIRTUAL_INITIAL_RECT,
  findActiveStickyIndexAtOffset,
  readStickyTopInset,
  safeMeasureElement,
  safeObserveElementRect,
  useActivityVirtualizerMeasure,
  useStickyTopInset,
  useWindowScrollMargin,
} from '../lib/virtual-list';
import type { useAddToTasksController } from '../tasks/add-to-tasks';
import { useAddMailToCalendar } from './use-add-to-calendar';
import { openReply } from './compose/reply';
import { openDraft, type ReplyKind } from './compose/store';
import type { FolderDialogState } from './folder-manage';
import { formatShortDate } from './format';
import { MailListEnd } from './list-end';
import type { ListRow } from './mail-list-rows';
import {
  buildMailVirtualItems,
  estimateMailItemHeight,
  type MailListHandle,
  type MailVirtualItem,
  type MailVirtualModel,
} from './mail-virtual-items';
import {
  MailDensityMenu,
  MailLayoutPicker,
  type useMailDensity,
  type useMailLayout,
} from './reading-layout';
import {
  formatPOP3StorageBytes,
  resolveAccountPOP3TrashUsage,
  selectPOP3TrashWarningBanners,
} from './pop3-trash-usage';
import type { CreateRuleFromMessageRequest } from './rule-prefill';
import {
  DEFAULT_MAIL_SWIPE_LEFT,
  DEFAULT_MAIL_SWIPE_RIGHT,
  buildMailSwipeTrayActions,
  normalizeMailSwipeAction,
  toSwipeableRowActions,
  type MailSwipeResolvedKind,
} from './mail-swipe';
import { MailFilterButton, MailSearchResults } from './search';
import { popoverFilters } from './search-query';
import { MailSenderAvatar, resolveSenderPhoto, useMailSenderPhotos } from './sender-avatar';
import { SnoozedUntil } from './snooze/snoozed-until';
import { mailMessageContextActions, type MailContextMenuActions } from './triage';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';
import { isMailViewOverrideTarget } from './views-api';
import {
  isAddressVIP,
  isRowVIPSender,
  resolveVIPTargetAddresses,
  useToggleMailVIP,
} from './vips-api';

interface MailListPaneProps {
  userID: string;
  phone: boolean;
  listPaneRef: RefObject<HTMLElement | null>;
  listHandleRef?: Ref<MailListHandle>;
  readerSolePane: boolean;
  selecting: boolean;
  mailboxesButton: ReactNode;
  filter: string;
  onFilterChange: (next: string) => void;
  readingLayout: ReturnType<typeof useMailLayout>;
  rowDensity: ReturnType<typeof useMailDensity>;
  view: MailViewData;
  rowSelection: SelectionController<ListRow>;
  reading: MailReadingController;
  triage: MailTriageController;
  mailTasks: ReturnType<typeof useAddToTasksController>;
  conversationToggleReadRef: RefObject<(() => void) | null>;
  onOpenFolderDialog: (state: FolderDialogState) => void;
  onToggleSection: (sectionKey: string) => void;
  onToggleAllDateSections: () => void;
  onCreateRule: (request: CreateRuleFromMessageRequest) => void;
  onPrintRow: (row: ListRow) => void;
  onOpenManageVIPs: () => void;
  ownAddresses: ReadonlySet<string>;
}

export function MailListPane({
  userID,
  phone,
  listPaneRef,
  listHandleRef,
  readerSolePane,
  selecting,
  mailboxesButton,
  filter,
  onFilterChange,
  readingLayout,
  rowDensity,
  view,
  rowSelection,
  reading,
  triage,
  mailTasks,
  conversationToggleReadRef,
  onOpenFolderDialog,
  onToggleSection,
  onToggleAllDateSections,
  onCreateRule,
  onPrintRow,
  onOpenManageVIPs,
  ownAddresses,
}: MailListPaneProps) {
  const {
    listInteractive,
    listTitle,
    headingUnread,
    filterOnly,
    filtersOnList,
    syncPending,
    handleSyncAll,
    accounts,
    accountsByID,
    foldersByAccount,
    canEmptySelectedFolder,
    selectedFolder,
    search,
    listQuery,
    grouped,
    sections,
    dateSectionCount,
    allDateSectionsCollapsed,
    collapsedSectionKeys,
    hasLoadedRows,
    visibleRows,
    selectableRowsByID,
    grouping,
    showAccountTag,
    zone,
    selection,
    activeMailView,
    mailViewFiltersActive,
    mailVIPs,
    vipEmailSet,
  } = view;
  const density = rowDensity.density;
  const dateTimePrefs = useDateTimePreferences(userID);
  // Subscribe to local-midnight / wake rollovers so compact timestamps flip from time to date.
  useToday(zone);
  const selectedRows = rowSelection.selectedItems;
  const skipContextFinalFocusRef = useRef(false);
  const toggleVIP = useToggleMailVIP(userID);
  const isVIPView = !search.active && selection.kind === 'mail_view' && selection.id === 'vip';

  const senderPhotoTargets = useMemo(
    () =>
      visibleRows.map((row) => ({ email: row.primarySender?.address, messageID: row.messageID })),
    [visibleRows],
  );
  // Pause automatic pagination while every date section is collapsed so
  // shrinking the list never pulls `MailListEnd` into view and triggers
  // background page loads of older mail.
  const pagedList = useMemo(
    () => (allDateSectionsCollapsed ? { ...listQuery, hasNextPage: false } : listQuery),
    [allDateSectionsCollapsed, listQuery],
  );
  const senderPhotos = useMailSenderPhotos(
    userID,
    senderPhotoTargets,
    density === 'comfortable' && listInteractive,
  );

  const { data: prefs } = useQuery(preferencesQuery(userID));
  const swipeLeft = normalizeMailSwipeAction(prefs?.mail_swipe_left, DEFAULT_MAIL_SWIPE_LEFT);
  const swipeRight = normalizeMailSwipeAction(prefs?.mail_swipe_right, DEFAULT_MAIL_SWIPE_RIGHT);
  const listWidth = useElementWidth(listPaneRef);

  const getSwipePropsForRow = useCallback(
    (
      row: ListRow,
      options?: { searchActive?: boolean },
    ): {
      leftActions: readonly SwipeableRowAction[];
      rightActions: readonly SwipeableRowAction[];
      enabled: boolean;
      resetKey: string;
    } => {
      const folderRole = row.folderRole ?? triage.actionScopeRole;
      const acctFolders = foldersByAccount.get(row.accountID) ?? [];
      const needsCreateArchive =
        acctFolders.length > 0 && !acctFolders.some((f) => f.role === 'archive' && f.selectable);
      const trays = buildMailSwipeTrayActions({
        swipeLeft,
        swipeRight,
        item: row,
        folderRole,
        rowWidth: listWidth,
      });
      const onExecute = (
        actionKind: MailSwipeResolvedKind,
      ): void | boolean | Promise<void | boolean> => {
        if (actionKind === 'snooze') {
          triage.setSnoozeRows([row]);
          return;
        }
        if (actionKind === 'move') {
          triage.setMoveRows([row]);
          return;
        }
        const allowed = triage.allowedActionsForRows([row]);
        const isOpenSingle = row.id === reading.selectedSummary?.id;
        if (actionKind === 'mark_read' || actionKind === 'mark_unread') {
          if (isOpenSingle && reading.readingConversation && conversationToggleReadRef.current) {
            conversationToggleReadRef.current();
            return;
          }
          if (isOpenSingle && (!grouping || search.active) && reading.activeMessage) {
            reading.handleToggleRead();
            return;
          }
        }
        return triage.runAction(actionKind, [row], allowed, undefined, false, true);
      };
      return {
        leftActions: toSwipeableRowActions({
          resolved: trays.left,
          row,
          selection,
          folderRole,
          searchActive: options?.searchActive,
          archiveStaysInActiveView: triage.archiveStaysInActiveView,
          needsCreateArchive,
          onExecute,
        }),
        rightActions: toSwipeableRowActions({
          resolved: trays.right,
          row,
          selection,
          folderRole,
          searchActive: options?.searchActive,
          archiveStaysInActiveView: triage.archiveStaysInActiveView,
          needsCreateArchive,
          onExecute,
        }),
        enabled: listInteractive && !rowSelection.touchMode,
        resetKey: `${view.selectionScopeKey}:${row.id}`,
      };
    },
    [
      conversationToggleReadRef,
      foldersByAccount,
      grouping,
      listInteractive,
      listWidth,
      reading,
      rowSelection.touchMode,
      search.active,
      selection,
      swipeLeft,
      swipeRight,
      triage,
      view.selectionScopeKey,
    ],
  );

  const canSend = accounts.some((account) => account.has_smtp);
  const addMailToCalendar = useAddMailToCalendar();

  const pop3TrashBanners = useMemo(
    () =>
      search.active
        ? []
        : selectPOP3TrashWarningBanners({
            selection,
            selectedFolder,
            accounts,
            accountsByID,
            foldersByAccount,
          }),
    [search.active, selection, selectedFolder, accounts, accountsByID, foldersByAccount],
  );
  const selectedFolderPOP3Usage = useMemo(() => {
    if (!selectedFolder || (selectedFolder.role !== 'trash' && selectedFolder.role !== 'spam')) {
      return null;
    }
    const acct = accountsByID.get(selectedFolder.account_id);
    return resolveAccountPOP3TrashUsage(
      acct,
      foldersByAccount.get(selectedFolder.account_id) ?? [],
      selectedFolder,
    );
  }, [selectedFolder, accountsByID, foldersByAccount]);
  const selectedFolderCoveredByPOP3Banner = Boolean(
    selectedFolder &&
    pop3TrashBanners.some(
      (banner) =>
        banner.account.id === selectedFolder.account_id &&
        ((selectedFolder.role === 'trash' && banner.canEmptyTrash) ||
          (selectedFolder.role === 'spam' && banner.canEmptySpam)),
    ),
  );

  function startContextReply(row: ListRow, kind: ReplyKind) {
    skipContextFinalFocusRef.current = true;
    void openReply(
      { id: row.messageID },
      kind,
      row.id,
      () => reading.selectedMessageIDRef.current === row.id,
    ).catch(() => showToast({ message: 'Could not start the reply. Try again.', tone: 'error' }));
  }

  function buildContextMenuTarget(row: ListRow, count: number): MailContextMenuActions {
    const rows = count > 1 && selectedRows.length > 0 ? selectedRows : [row];
    const allowed = triage.allowedActionsForRows(rows);
    const role = row.folderRole ?? triage.actionScopeRole;
    const isSingle = rows.length === 1 && !row.id.startsWith('drf_');
    const isNonDraftSingle = isSingle && role !== 'drafts';
    const isOpenSingle = rows.length === 1 && rows[0]?.id === reading.selectedSummary?.id;
    const taskTarget = {
      kind: 'email' as const,
      id: row.messageID,
      title: row.subject || '(No subject)',
    };
    const vipTargets = resolveVIPTargetAddresses(
      rows,
      triage.actionScopeRole,
      ownAddresses,
      vipEmailSet,
    );
    const allVIP =
      vipTargets.length > 0 && vipTargets.every((addr) => isAddressVIP(vipEmailSet, addr));
    return {
      canSend,
      canReply: isNonDraftSingle,
      canAddToTasks: isNonDraftSingle,
      canAddToCalendar: isNonDraftSingle,
      canCreateRule: isNonDraftSingle,
      canPrint: isSingle,
      allPinned: rows.every((entry) => entry.isPinned),
      allFlagged: rows.every((entry) => entry.isFlagged),
      anyUnread: rows.some((entry) => !entry.isRead),
      allowed,
      canSnooze: triage.canSnooze(rows),
      canEditViews: triage.canEditMailViews(rows),
      canToggleVIP: vipTargets.length > 0,
      allVIP,
      currentMailViewName:
        !search.active && activeMailView && isMailViewOverrideTarget(activeMailView)
          ? activeMailView.name
          : undefined,
      pending: triage.anyActionPending || toggleVIP.isPending,
      onReply: () => startContextReply(row, 'reply'),
      onReplyAll: () => startContextReply(row, 'reply_all'),
      onForward: () => startContextReply(row, 'forward'),
      onArchive: () => triage.runAction('archive', rows, allowed),
      onMoveToInbox: () => triage.runAction('move_to_inbox', rows, allowed),
      onPin: () =>
        triage.runAction(rows.every((entry) => entry.isPinned) ? 'unpin' : 'pin', rows, allowed),
      onFlag: () =>
        triage.runAction(rows.every((entry) => entry.isFlagged) ? 'unflag' : 'flag', rows, allowed),
      onToggleRead: () => {
        if (isOpenSingle && reading.readingConversation && conversationToggleReadRef.current) {
          conversationToggleReadRef.current();
        } else if (isOpenSingle && (!grouping || search.active) && reading.activeMessage) {
          reading.handleToggleRead();
        } else {
          triage.runAction(
            rows.some((entry) => !entry.isRead) ? 'mark_read' : 'mark_unread',
            rows,
            allowed,
          );
        }
      },
      onSnooze: () => {
        skipContextFinalFocusRef.current = true;
        triage.setSnoozeRows(rows);
      },
      onMove: () => {
        skipContextFinalFocusRef.current = true;
        triage.setMoveRows(rows);
      },
      onEditViews: () => {
        skipContextFinalFocusRef.current = true;
        triage.setViewsPickerRows(rows);
      },
      onToggleVIP:
        vipTargets.length > 0
          ? () => toggleVIP.mutate({ addresses: vipTargets, remove: allVIP })
          : undefined,
      onRemoveFromCurrentView:
        !search.active && activeMailView && isMailViewOverrideTarget(activeMailView)
          ? () => triage.runMailViewOverride(activeMailView, 'manual_remove', rows)
          : undefined,
      onAddToTasksNew: () => {
        skipContextFinalFocusRef.current = true;
        mailTasks.startNewTask(taskTarget);
      },
      onAddToTasksExisting: () => {
        skipContextFinalFocusRef.current = true;
        mailTasks.openExistingPicker(taskTarget);
      },
      onAddToCalendar: () => {
        skipContextFinalFocusRef.current = true;
        addMailToCalendar({
          id: row.messageID,
          subject: row.subject,
          from: row.primarySender,
          received_at: row.receivedAt,
        });
      },
      onCreateRule: () => {
        skipContextFinalFocusRef.current = true;
        onCreateRule({
          messageID: row.messageID,
          accountID: row.accountID,
          from: row.primarySender,
        });
      },
      onPrint: () => {
        onPrintRow(row);
      },
      onSpam: () => triage.runAction(allowed.has('not_spam') ? 'not_spam' : 'spam', rows, allowed),
      onTrash: () => triage.runAction('trash', rows, allowed),
      onDelete: () => {
        skipContextFinalFocusRef.current = true;
        triage.runAction('delete', rows, allowed);
      },
    };
  }

  const virtualModel = useMemo(
    () =>
      buildMailVirtualItems({
        grouped,
        sections,
        collapsedSectionKeys,
        visibleRows,
      }),
    [grouped, sections, collapsedSectionKeys, visibleRows],
  );

  const searchListHandleRef = useRef<MailListHandle | null>(null);
  const mainListHandleRef = useRef<MailListHandle | null>(null);

  useImperativeHandle(
    listHandleRef,
    () => ({
      scrollToRow: (id, options) => {
        if (search.active) {
          searchListHandleRef.current?.scrollToRow(id, options);
        } else {
          mainListHandleRef.current?.scrollToRow(id, options);
        }
      },
    }),
    [search.active],
  );

  const renderMailRowContent = useCallback(
    (row: ListRow) => {
      const isCurrent = reading.selectedSummary?.id === row.id;
      const msgAccount = accountsByID.get(row.accountID);
      const senderPhoto =
        density === 'comfortable'
          ? resolveSenderPhoto(senderPhotos, row.primarySender?.address, row.messageID)
          : undefined;
      const draftTimeMs = row.draftUpdatedAt ? Date.parse(row.draftUpdatedAt) : Number.NaN;
      const receivedTimeMs = Date.parse(row.receivedAt);
      const draftIsNewer =
        row.hasDraft &&
        Boolean(row.draftUpdatedAt) &&
        (Number.isFinite(draftTimeMs) && Number.isFinite(receivedTimeMs)
          ? draftTimeMs > receivedTimeMs
          : (row.draftUpdatedAt ?? '') > row.receivedAt);
      const displayTime = draftIsNewer ? row.draftUpdatedAt! : row.receivedAt;
      const hasDraftSnippet = Boolean(row.hasDraft && row.draftSnippet);
      const displaySnippet = hasDraftSnippet ? row.draftSnippet : row.snippet;
      const draftIndicator = row.hasDraft ? (
        <span className="mail-row-draft-indicator">
          , {row.draftCount && row.draftCount > 1 ? `Draft (${row.draftCount})` : 'Draft'}
        </span>
      ) : null;
      const rowMeta = (
        <span className="mail-row-meta">
          {row.isPinned && (
            <Pin size={13} strokeWidth={1.75} className="mail-pin-icon" aria-label="Pinned" />
          )}
          {row.isFlagged && (
            <Star size={13} strokeWidth={1.75} className="mail-flag-icon" aria-label="Starred" />
          )}
          {row.hasAttachments && (
            <Paperclip size={13} strokeWidth={1.75} aria-label="Has attachment" />
          )}
          {row.snoozedUntil && <SnoozedUntil at={row.snoozedUntil} zone={zone} />}
          <time dateTime={displayTime}>{formatShortDate(displayTime, dateTimePrefs)}</time>
        </span>
      );
      const rowCount = row.count > 1 && (
        <span className="mail-row-count" title={`${row.count} messages`}>
          {row.count}
        </span>
      );
      const rowIsVIP =
        triage.actionScopeRole !== 'drafts' &&
        triage.actionScopeRole !== 'sent' &&
        isRowVIPSender(row, vipEmailSet);
      const vipIndicator = rowIsVIP ? (
        <Crown
          size={12}
          strokeWidth={1.75}
          className="mail-vip-indicator"
          data-testid="mail-vip-indicator"
          aria-label="VIP sender"
        />
      ) : null;

      return (
        <button
          type="button"
          className="mail-message-row"
          data-selection-row=""
          data-message-id={row.messageID}
          data-conversation-id={grouping ? row.id : undefined}
          data-unread={row.isRead ? 'false' : 'true'}
          data-pinned={row.isPinned ? 'true' : undefined}
          data-has-draft={row.hasDraft ? 'true' : undefined}
          aria-current={isCurrent ? 'true' : undefined}
          onClick={() => {
            // Mouse and touch clicks are handled in capture by rowSelection.getItemProps;
            // keyboard Enter/Space arrives here with detail === 0.
            if (rowSelection.touchMode) rowSelection.select(row.id, 'toggle');
            else rowSelection.select(row.id, 'replace');
          }}
        >
          {showAccountTag && msgAccount && (
            <>
              <span
                className="mail-account-tag"
                style={{ '--mail-account-color': msgAccount.color } as CSSProperties}
                title={msgAccount.name}
                aria-hidden="true"
              />
              <span className="sr-only">{msgAccount.name}, </span>
            </>
          )}
          {density === 'comfortable' ? (
            <>
              <span className="mail-row-lead">
                <MailSenderAvatar sender={row.primarySender} photo={senderPhoto} />
              </span>
              <span className="mail-row-body">
                <span className="mail-row-top">
                  <span className="mail-row-sender">
                    <span className="mail-row-sender-group">
                      {vipIndicator}
                      <span className="mail-row-senders">{row.senders}</span>
                      {draftIndicator}
                    </span>
                    {rowCount}
                  </span>
                  {rowMeta}
                </span>
                <span className="mail-row-subject">{row.subject || '(No subject)'}</span>
                {displaySnippet && (
                  <span
                    className="mail-row-snippet"
                    data-draft-snippet={hasDraftSnippet ? 'true' : undefined}
                  >
                    {displaySnippet}
                  </span>
                )}
              </span>
            </>
          ) : (
            <>
              <span className="mail-row-top">
                <span className="mail-row-sender">
                  <span className="mail-row-sender-group">
                    {vipIndicator}
                    <span className="mail-row-senders">{row.senders}</span>
                    {draftIndicator}
                  </span>
                  {rowCount}
                </span>
                {rowMeta}
              </span>
              <span className="mail-row-subject">{row.subject || '(No subject)'}</span>
              {displaySnippet && (
                <span
                  className="mail-row-snippet"
                  data-draft-snippet={hasDraftSnippet ? 'true' : undefined}
                >
                  {displaySnippet}
                </span>
              )}
            </>
          )}
        </button>
      );
    },
    [
      accountsByID,
      dateTimePrefs,
      density,
      grouping,
      reading.selectedSummary?.id,
      rowSelection,
      senderPhotos,
      showAccountTag,
      triage.actionScopeRole,
      vipEmailSet,
      zone,
    ],
  );

  return (
    <section
      ref={listPaneRef}
      tabIndex={-1}
      className="mail-list-pane"
      aria-label="Message list"
      data-testid="mail-list-pane"
    >
      <PillarBar className="mail-list-header" replaced={selecting}>
        {!readerSolePane && !selecting && <PillarBarLead hideOnPhone />}
        {mailboxesButton}
        <div className="mail-list-title">
          <h2 className="mail-list-heading">{listTitle}</h2>
          {(!search.active || filtersOnList) && headingUnread > 0 && (
            <span className="mail-list-count">
              {headingUnread}
              <span className="sr-only"> unread</span>
            </span>
          )}
        </div>
        <MailFilterButton value={filter} onChange={onFilterChange} />
        <MailLayoutPicker
          prefs={readingLayout}
          onChange={(next) => {
            // Switching to Full-width List shows the list, not the open message.
            if (next === 'list') {
              reading.closeReader();
            }
          }}
        />
        <MailDensityMenu prefs={rowDensity} />
        {dateSectionCount >= 2 && (
          <IconButton
            icon={allDateSectionsCollapsed ? ChevronsUpDown : ChevronsDownUp}
            label={
              allDateSectionsCollapsed ? 'Expand all date sections' : 'Collapse all date sections'
            }
            data-testid="mail-toggle-all-date-sections"
            onClick={onToggleAllDateSections}
          />
        )}
        <IconButton
          icon={RefreshCw}
          label="Sync now"
          className={syncPending ? 'mail-sync-button mail-spinning' : 'mail-sync-button'}
          disabled={syncPending || accounts.length === 0}
          onClick={handleSyncAll}
        />
      </PillarBar>

      {pop3TrashBanners.map((banner) => {
        const isExceeded = banner.level === 'exceeded';
        const isStrictlyOver = banner.usage.used_bytes > banner.usage.cap_bytes;
        const showAccountPrefix = selection.kind !== 'folder' && accounts.length > 1;
        const usedLabel = formatPOP3StorageBytes(banner.usage.used_bytes, banner.usage.cap_bytes);
        const capLabel = formatPOP3StorageBytes(banner.usage.cap_bytes);
        const dialogAccountName = showAccountPrefix ? banner.account.name : undefined;
        return (
          <div
            key={banner.account.id}
            className="mail-pop3-usage-banner"
            data-testid="mail-pop3-trash-usage-banner"
            data-severity={banner.level}
            data-account-id={banner.account.id}
            role={isExceeded ? 'alert' : 'status'}
          >
            <div className="mail-pop3-usage-copy">
              <AlertTriangle
                size={isExceeded ? 15 : 14}
                strokeWidth={1.75}
                className="mail-pop3-usage-icon"
                aria-hidden="true"
              />
              <div className="mail-pop3-usage-text">
                <span className="mail-pop3-usage-title">
                  {showAccountPrefix ? `${banner.account.name}: ` : ''}
                  {isExceeded
                    ? isStrictlyOver
                      ? `POP3 Trash & Spam over ${capLabel} (${usedLabel}, ${banner.percent}%)`
                      : `POP3 Trash & Spam limit reached (${usedLabel} of ${capLabel}, ${banner.percent}%)`
                    : `POP3 Trash & Spam using ${usedLabel} of ${capLabel} (${banner.percent}%)`}
                </span>
                <span className="mail-pop3-usage-detail">
                  {isExceeded
                    ? 'Outpost never auto-deletes POP3 mail or blocks moves. Empty Trash or Spam to free local space.'
                    : 'Outpost never auto-deletes POP3 mail. Empty Trash or Spam to free local space.'}
                </span>
              </div>
            </div>
            {(banner.canEmptyTrash || banner.canEmptySpam) && (
              <div className="mail-pop3-usage-actions">
                {banner.canEmptyTrash && banner.trashFolder && (
                  <button
                    type="button"
                    className={
                      isExceeded
                        ? 'primary-button mail-pop3-usage-empty-button'
                        : 'secondary-button mail-empty-folder-button'
                    }
                    data-tone={isExceeded ? 'danger' : undefined}
                    data-testid="mail-pop3-empty-trash"
                    aria-label={
                      showAccountPrefix ? `Empty Trash for ${banner.account.name}` : undefined
                    }
                    onClick={() =>
                      onOpenFolderDialog({
                        kind: 'empty',
                        folder: banner.trashFolder!,
                        accountName: dialogAccountName,
                      })
                    }
                  >
                    Empty Trash
                  </button>
                )}
                {banner.canEmptySpam && banner.spamFolder && (
                  <button
                    type="button"
                    className={
                      isExceeded
                        ? 'primary-button mail-pop3-usage-empty-button'
                        : 'secondary-button mail-empty-folder-button'
                    }
                    data-tone={isExceeded ? 'danger' : undefined}
                    data-testid="mail-pop3-empty-spam"
                    aria-label={
                      showAccountPrefix ? `Empty Spam for ${banner.account.name}` : undefined
                    }
                    onClick={() =>
                      onOpenFolderDialog({
                        kind: 'empty',
                        folder: banner.spamFolder!,
                        accountName: dialogAccountName,
                      })
                    }
                  >
                    Empty Spam
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}

      {canEmptySelectedFolder && selectedFolder && !selectedFolderCoveredByPOP3Banner && (
        <div className="mail-empty-folder-bar" data-testid="mail-empty-folder-bar">
          <span className="mail-empty-folder-summary">
            {selectedFolder.total_count === 1
              ? `1 message in ${selectedFolder.role === 'spam' ? 'Spam' : 'Trash'}`
              : `${selectedFolder.total_count} messages in ${selectedFolder.role === 'spam' ? 'Spam' : 'Trash'}`}
            {selectedFolderPOP3Usage
              ? ` · ${formatPOP3StorageBytes(selectedFolderPOP3Usage.used_bytes, selectedFolderPOP3Usage.cap_bytes)} of ${formatPOP3StorageBytes(selectedFolderPOP3Usage.cap_bytes)}`
              : ''}
          </span>
          <button
            type="button"
            className="secondary-button mail-empty-folder-button"
            onClick={() => onOpenFolderDialog({ kind: 'empty', folder: selectedFolder })}
          >
            {selectedFolder.role === 'spam' ? 'Empty Spam' : 'Empty Trash'}
          </button>
        </div>
      )}

      {!search.active && selection.kind === 'mail_view' && (
        <div
          className="mail-search-chips mail-view-filter-chips"
          role="group"
          aria-label="Mail view filters"
          data-testid="mail-view-filter-chips"
        >
          {popoverFilters.map(({ operator, label }) => {
            const active = hasCanonicalOperator(filter, operator, 'mail');
            return (
              <button
                key={operator}
                type="button"
                className="mail-search-chip"
                aria-pressed={active}
                onClick={() => onFilterChange(toggleOperatorToken(filter, operator, 'mail'))}
              >
                {label}
              </button>
            );
          })}
          {isVIPView && (
            <button
              type="button"
              className="secondary-button mail-vip-header-manage"
              data-testid="mail-vip-header-manage"
              onClick={onOpenManageVIPs}
            >
              <Crown size={13} strokeWidth={1.75} aria-hidden="true" />
              Manage VIPs
            </button>
          )}
        </div>
      )}

      {triage.actionError && (
        <div className="mail-sync-banner" role="alert" data-testid="mail-action-error">
          <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{triage.actionError.message}</span>
        </div>
      )}

      {accounts.some((a) => a.state === 'reauthorization_required' || a.state === 'error') && (
        <div className="mail-sync-banner" role="alert">
          <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>
            {accounts.find((a) => a.last_error)?.last_error ?? 'A Mail Account could not sync.'}{' '}
            <Link to="/settings/mail">Mail settings</Link>
          </span>
        </div>
      )}

      <ContextMenu<ListRow>
        selection={{ selectedIds: rowSelection.selectedIds, setSingle: rowSelection.setSingle }}
        triggerClassName="mail-list-context"
        popupClassName="mail-context-menu"
        markTarget
        suppressTouch={phone}
        label={(state) => {
          if (!state) return 'Message actions';
          return state.count > 1
            ? `Actions for ${state.count} selected messages`
            : `Actions for ${state.target.subject || '(No subject)'}`;
        }}
        resolveTarget={(event) => {
          const target = event.target;
          const el =
            target instanceof Element
              ? target
              : target instanceof Node
                ? target.parentElement
                : null;
          const rowEl = el?.closest<HTMLElement>('li.mail-row-item[data-row-id]') ?? null;
          const id = rowEl?.dataset.rowId;
          if (!rowEl || !id || id.startsWith('drf_')) return null;
          const row = selectableRowsByID.get(id);
          return row ? { id, element: rowEl, target: row } : null;
        }}
        finalFocus={(state) => {
          if (skipContextFinalFocusRef.current) {
            skipContextFinalFocusRef.current = false;
            return false;
          }
          const button = state?.element.querySelector<HTMLElement>('.mail-message-row');
          return button?.isConnected ? button : true;
        }}
        renderMenu={(state) => (
          <ContextMenuActionList
            entries={mailMessageContextActions}
            context={{
              target: buildContextMenuTarget(state.target, state.count),
              count: state.count,
            }}
          />
        )}
      >
        <SwipeableListProvider>
          {search.active ? (
            <MailSearchResults
              search={search}
              scope={filtersOnList ? 'list' : filterOnly ? 'all mail' : 'all'}
              phone={phone}
              selectedID={reading.selectedSummary?.id ?? null}
              selecting={selecting}
              density={density}
              showAccountTag={filtersOnList && showAccountTag}
              accountsByID={accountsByID}
              senderPhotos={senderPhotos}
              listHandleRef={searchListHandleRef}
              getRowProps={(hit) => {
                const row = selectableRowsByID.get(hit.id);
                if (!row) return {};
                return {
                  ...rowSelection.getItemProps(row),
                  'data-dragging': triage.dragRowIDs.has(row.id) ? 'true' : undefined,
                  draggable: !phone,
                  onDragStart: (e) => triage.startMailDrag(e, row),
                  onDragEnd: triage.clearMailDrag,
                };
              }}
              getRowSwipe={(hit) => {
                const row = selectableRowsByID.get(hit.id);
                if (!row) return null;
                return getSwipePropsForRow(row, { searchActive: true });
              }}
              onSelect={(id) => {
                // Keyboard Enter/Space (detail === 0) or Outpost drafts (drf_).
                if (id.startsWith('drf_')) {
                  void openDraft(id).catch(() => undefined);
                  return;
                }
                if (rowSelection.touchMode) rowSelection.select(id, 'toggle');
                else rowSelection.select(id, 'replace');
              }}
            />
          ) : listQuery.isPending ? (
            <div className="mail-list-empty" role="status">
              <p>Loading messages…</p>
            </div>
          ) : listQuery.isError && !listQuery.data ? (
            // Only with nothing loaded: when a later page fails, the
            // rows stay and the end of the list offers Try again.
            <div className="mail-list-empty" role="alert">
              <p>Could not load messages.</p>
            </div>
          ) : !hasLoadedRows ? (
            isVIPView && !mailViewFiltersActive ? (
              <div
                className="mail-list-empty mail-vip-empty"
                role="status"
                data-testid="mail-vip-empty"
              >
                <div className="empty-state">
                  <span className="empty-icon">
                    <Crown size={22} strokeWidth={1.5} aria-hidden="true" />
                  </span>
                  <h3>
                    {mailVIPs.length === 0 ? 'No VIPs yet' : 'No messages from your VIPs yet'}
                  </h3>
                  <p>
                    {mailVIPs.length === 0
                      ? 'Add contacts or email addresses as VIPs to see their messages here.'
                      : 'Active emails from your VIP senders will appear here automatically.'}
                  </p>
                  <button
                    type="button"
                    className={mailVIPs.length === 0 ? 'primary-button' : 'secondary-button'}
                    data-testid="mail-vip-empty-manage"
                    onClick={onOpenManageVIPs}
                  >
                    Manage VIPs
                  </button>
                </div>
              </div>
            ) : (
              <div className="mail-list-empty" role="status">
                <p>
                  {selection.kind === 'mail_view'
                    ? mailViewFiltersActive
                      ? 'No messages in this view match these filters.'
                      : 'No messages in this view yet.'
                    : 'No messages in this folder yet.'}
                </p>
              </div>
            )
          ) : (
            <MailVirtualMessageList
              key={phone ? 'window' : 'element'}
              phone={phone}
              model={virtualModel}
              totalRowCount={visibleRows.length}
              grouped={grouped}
              density={density}
              selecting={selecting}
              rowSelection={rowSelection}
              getSwipePropsForRow={getSwipePropsForRow}
              triage={triage}
              onToggleSection={onToggleSection}
              renderRowContent={renderMailRowContent}
              handleRef={mainListHandleRef}
              footer={
                <MailListEnd
                  list={pagedList}
                  loading="Loading older mail…"
                  end={
                    !allDateSectionsCollapsed && (listQuery.data?.pages.length ?? 0) > 1
                      ? 'No more mail'
                      : undefined
                  }
                />
              }
            />
          )}
        </SwipeableListProvider>
      </ContextMenu>
    </section>
  );
}

interface MailVirtualMessageListProps {
  phone: boolean;
  model: MailVirtualModel;
  totalRowCount: number;
  grouped: boolean;
  density: ReturnType<typeof useMailDensity>['density'];
  selecting: boolean;
  rowSelection: SelectionController<ListRow>;
  getSwipePropsForRow: (row: ListRow) => {
    leftActions: readonly SwipeableRowAction[];
    rightActions: readonly SwipeableRowAction[];
    enabled: boolean;
    resetKey: string;
  };
  triage: MailTriageController;
  onToggleSection: (sectionKey: string) => void;
  renderRowContent: (row: ListRow) => ReactNode;
  handleRef: Ref<MailListHandle>;
  footer: ReactNode;
}

function MailVirtualMessageList(props: MailVirtualMessageListProps) {
  if (props.phone) {
    return <MailVirtualMessageListWindow {...props} />;
  }
  return <MailVirtualMessageListElement {...props} />;
}

function MailVirtualMessageListElement(props: MailVirtualMessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [focusedRowID, setFocusedRowID] = useState<string | null>(null);
  const pendingFocusIDRef = useRef<string | null>(null);
  const { model, density, grouped } = props;

  const focusedItemIndex = focusedRowID ? model.indexByRowID.get(focusedRowID) : undefined;
  const pinnedIndices = useMemo(
    () => (focusedItemIndex !== undefined ? [focusedItemIndex] : undefined),
    [focusedItemIndex],
  );

  const rangeExtractor = useMemo(
    () =>
      buildStickyRangeExtractor({
        stickyIndices: model.stickyIndices,
        pinnedIndices,
        count: model.items.length,
      }),
    [model.stickyIndices, pinnedIndices, model.items.length],
  );

  const stickyHeaderHeight = grouped ? 33 : 0;

  const virtualizer = useVirtualizer({
    count: model.items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => estimateMailItemHeight(model.items[index], density, false),
    getItemKey: (index) => model.items[index]?.key ?? index,
    measureElement: safeMeasureElement,
    observeElementRect: safeObserveElementRect,
    initialRect: DEFAULT_VIRTUAL_INITIAL_RECT,
    overscan: 6,
    scrollPaddingStart: stickyHeaderHeight,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(virtualizer, `${density}:${grouped ? 'g' : 'f'}`);

  return (
    <MailVirtualMessageListBody
      {...props}
      scrollRef={scrollRef}
      listRef={listRef}
      virtualizer={virtualizer}
      scrollMargin={0}
      stickyTopInset={0}
      setFocusedRowID={setFocusedRowID}
      pendingFocusIDRef={pendingFocusIDRef}
    />
  );
}

function MailVirtualMessageListWindow(props: MailVirtualMessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [focusedRowID, setFocusedRowID] = useState<string | null>(null);
  const pendingFocusIDRef = useRef<string | null>(null);
  const { model, density, grouped } = props;

  const scrollMargin = useWindowScrollMargin(listRef, true);
  const stickyTopInset = useStickyTopInset(listRef, grouped, 44);
  const focusedItemIndex = focusedRowID ? model.indexByRowID.get(focusedRowID) : undefined;
  const pinnedIndices = useMemo(
    () => (focusedItemIndex !== undefined ? [focusedItemIndex] : undefined),
    [focusedItemIndex],
  );

  const rangeExtractor = useMemo(
    () =>
      buildStickyRangeExtractor({
        stickyIndices: model.stickyIndices,
        pinnedIndices,
        count: model.items.length,
      }),
    [model.stickyIndices, pinnedIndices, model.items.length],
  );

  const stickyHeaderHeight = grouped ? 44 : 0;

  const virtualizer = useWindowVirtualizer({
    count: model.items.length,
    estimateSize: (index) => estimateMailItemHeight(model.items[index], density, true),
    getItemKey: (index) => model.items[index]?.key ?? index,
    measureElement: safeMeasureElement,
    overscan: 6,
    scrollMargin,
    scrollPaddingStart: stickyHeaderHeight + stickyTopInset,
    rangeExtractor,
    useFlushSync: false,
  });

  useActivityVirtualizerMeasure(virtualizer, `phone:${density}:${grouped ? 'g' : 'f'}`);

  return (
    <MailVirtualMessageListBody
      {...props}
      scrollRef={scrollRef}
      listRef={listRef}
      virtualizer={virtualizer}
      scrollMargin={scrollMargin}
      stickyTopInset={stickyTopInset}
      setFocusedRowID={setFocusedRowID}
      pendingFocusIDRef={pendingFocusIDRef}
    />
  );
}

function MailVirtualMessageListBody<TScrollElement extends Element | Window>({
  phone,
  model,
  totalRowCount,
  grouped,
  density,
  selecting,
  rowSelection,
  getSwipePropsForRow,
  triage,
  onToggleSection,
  renderRowContent,
  handleRef,
  footer,
  scrollRef,
  listRef,
  virtualizer,
  scrollMargin,
  stickyTopInset,
  setFocusedRowID,
  pendingFocusIDRef,
}: MailVirtualMessageListProps & {
  scrollRef: RefObject<HTMLDivElement | null>;
  listRef: RefObject<HTMLUListElement | null>;
  virtualizer: Virtualizer<TScrollElement, Element>;
  scrollMargin: number;
  stickyTopInset: number;
  setFocusedRowID: (id: string | null) => void;
  pendingFocusIDRef: RefObject<string | null>;
}) {
  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();
  const scrollOffset = virtualizer.scrollOffset ?? 0;
  const effectiveScrollOffset = scrollOffset + stickyTopInset;
  const firstVisibleIndex = virtualizer.range?.startIndex ?? 0;
  const [scrollActiveSticky, setScrollActiveSticky] = useState<number | null>(null);
  const computedActiveSticky = grouped
    ? findActiveStickyIndexAtOffset({
        stickyIndices: model.stickyIndices,
        getStart: (idx) => virtualizer.measurementsCache[idx]?.start,
        offset: effectiveScrollOffset,
        fallbackStartIndex: firstVisibleIndex,
      })
    : -1;
  const activeStickyIndex =
    grouped && scrollActiveSticky !== null && model.stickyIndices.includes(scrollActiveSticky)
      ? scrollActiveSticky
      : computedActiveSticky;

  const stickySyncRef = useRef({
    activeStickyIndex,
    stickyIndices: model.stickyIndices,
    virtualizer,
    stickyTopInset,
    phone,
  });
  stickySyncRef.current = {
    activeStickyIndex,
    stickyIndices: model.stickyIndices,
    virtualizer,
    stickyTopInset,
    phone,
  };

  useEffect(() => {
    setScrollActiveSticky(null);
  }, [model.stickyIndices, grouped]);

  // Keep sticky section push-up, data-stuck, and active-section swaps locked to
  // live scroll frames even when virtual-core skips re-rendering within a row.
  useEffect(() => {
    if (!grouped || model.stickyIndices.length === 0) return;
    const target: EventTarget | null = phone ? window : scrollRef.current;
    if (!target) return;

    const syncStickyHeader = () => {
      const {
        activeStickyIndex: currentActive,
        stickyIndices,
        virtualizer: v,
        stickyTopInset: insetFallback,
        phone: isPhone,
      } = stickySyncRef.current;
      const listEl = listRef.current;
      const rawOffset = isPhone ? window.scrollY : (scrollRef.current?.scrollTop ?? 0);
      const inset = isPhone ? readStickyTopInset(listEl, insetFallback) : 0;
      const effOffset = rawOffset + inset;
      const getStart = (idx: number) => v.measurementsCache[idx]?.start;
      const nextActive = findActiveStickyIndexAtOffset({
        stickyIndices,
        getStart,
        offset: effOffset,
        fallbackStartIndex: v.range?.startIndex ?? 0,
      });
      if (nextActive !== currentActive) {
        setScrollActiveSticky(nextActive);
      }
      if (!listEl || nextActive < 0) return;
      const stickyEl = listEl.querySelector<HTMLElement>(
        `li.mail-group-header-item[data-index="${nextActive}"][data-sticky="true"]`,
      );
      if (!stickyEl) return;
      const activeMeasurement = v.measurementsCache[nextActive];
      const activeStart = activeMeasurement?.start ?? 0;
      const activeSize =
        activeMeasurement?.size ?? Math.round(stickyEl.getBoundingClientRect().height);
      const stuck = effOffset > activeStart;
      const push = computeStickyPush({
        activeStickyIndex: nextActive,
        stickyIndices,
        getStart,
        scrollOffset: effOffset,
        activeHeaderSize: activeSize,
      });
      if (stuck) stickyEl.dataset.stuck = 'true';
      else delete stickyEl.dataset.stuck;
      stickyEl.style.transform = push !== 0 ? `translateY(${push}px)` : '';
    };

    syncStickyHeader();
    target.addEventListener('scroll', syncStickyHeader, { passive: true });
    return () => target.removeEventListener('scroll', syncStickyHeader);
  }, [grouped, model.stickyIndices, phone, scrollRef, listRef]);

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToRow: (id, options) => {
        const index = model.indexByRowID.get(id);
        if (index === undefined) return;
        virtualizer.scrollToIndex(index, { align: options?.align ?? 'auto' });
        if (options?.focus) {
          pendingFocusIDRef.current = id;
          setFocusedRowID(id);
          const existing = listRef.current?.querySelector<HTMLElement>(
            `li.mail-row-item[data-row-id="${CSS.escape(id)}"] .mail-message-row`,
          );
          if (existing) {
            pendingFocusIDRef.current = null;
            existing.focus({ preventScroll: true });
          }
        }
      },
    }),
    [listRef, model.indexByRowID, pendingFocusIDRef, setFocusedRowID, virtualizer],
  );

  useLayoutEffect(() => {
    const targetID = pendingFocusIDRef.current;
    if (!targetID) return;
    const button = listRef.current?.querySelector<HTMLElement>(
      `li.mail-row-item[data-row-id="${CSS.escape(targetID)}"] .mail-message-row`,
    );
    if (!button) return;
    pendingFocusIDRef.current = null;
    button.focus({ preventScroll: true });
  });

  const renderVirtualItem = (vItem: (typeof virtualItems)[number]) => {
    const item: MailVirtualItem | undefined = model.items[vItem.index];
    if (!item) return null;
    const offsetY = vItem.start - scrollMargin;

    if (item.kind === 'header') {
      const isActiveSticky = vItem.index === activeStickyIndex;
      const isStuck = isActiveSticky && effectiveScrollOffset > vItem.start;
      const push = isActiveSticky
        ? computeStickyPush({
            activeStickyIndex,
            stickyIndices: model.stickyIndices,
            getStart: (idx) => virtualizer.measurementsCache[idx]?.start,
            scrollOffset: effectiveScrollOffset,
            activeHeaderSize: vItem.size,
          })
        : 0;
      const headerStyle: CSSProperties = isActiveSticky
        ? {
            position: 'sticky',
            zIndex: 2,
            transform: push !== 0 ? `translateY(${push}px)` : undefined,
          }
        : {
            position: 'absolute',
            top: 0,
            left: 0,
            width: '100%',
            zIndex: 1,
            transform: `translateY(${offsetY}px)`,
          };
      return (
        <li
          key={item.key}
          ref={virtualizer.measureElement}
          data-index={vItem.index}
          className="mail-group-header-item"
          data-section-kind={item.sectionKind}
          data-section-key={item.sectionKey}
          data-collapsed={item.collapsed ? 'true' : undefined}
          data-after-pinned={item.afterPinned ? 'true' : undefined}
          data-sticky={isActiveSticky ? 'true' : undefined}
          data-stuck={isStuck ? 'true' : undefined}
          style={headerStyle}
        >
          <h3 className="mail-group-heading">
            <button
              type="button"
              className="mail-group-toggle"
              aria-expanded={!item.collapsed}
              data-testid={`mail-group-toggle-${item.sectionKey}`}
              onClick={() => onToggleSection(item.sectionKey)}
            >
              {item.collapsed ? (
                <ChevronRight
                  size={14}
                  strokeWidth={1.75}
                  className="mail-group-chevron"
                  aria-hidden="true"
                />
              ) : (
                <ChevronDown
                  size={14}
                  strokeWidth={1.75}
                  className="mail-group-chevron"
                  aria-hidden="true"
                />
              )}
              {item.sectionKind === 'pinned' && (
                <Pin
                  size={12}
                  strokeWidth={1.75}
                  className="mail-group-pin-icon"
                  aria-hidden="true"
                />
              )}
              <span className="mail-group-label">{item.label}</span>
            </button>
          </h3>
        </li>
      );
    }

    const { row } = item;
    const swipeProps = getSwipePropsForRow(row);

    return (
      <li
        key={item.key}
        ref={virtualizer.measureElement}
        data-index={vItem.index}
        aria-posinset={item.rowIndex + 1}
        aria-setsize={totalRowCount}
        className="mail-row-item"
        data-row-id={row.id}
        data-section-kind={item.sectionKind}
        data-dragging={triage.dragRowIDs.has(row.id) ? 'true' : undefined}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          transform: `translateY(${offsetY}px)`,
        }}
        {...rowSelection.getItemProps(row)}
        draggable={!phone}
      >
        <SwipeableRow
          rowId={row.id}
          {...swipeProps}
          onFocus={() => setFocusedRowID(row.id)}
          onBlur={(e) => {
            if (!listRef.current?.contains(e.relatedTarget as Node | null)) setFocusedRowID(null);
          }}
        >
          {renderRowContent(row)}
        </SwipeableRow>
      </li>
    );
  };

  const dragStateRef = useRef({ items: model.items, triage });
  dragStateRef.current = { items: model.items, triage };

  useEffect(() => {
    const ul = listRef.current;
    if (!ul) return;
    const onDragStart = (event: globalThis.DragEvent) => {
      const id = (event.target as Element | null)?.closest<HTMLLIElement>('li[data-row-id]')
        ?.dataset.rowId;
      const entry = id
        ? dragStateRef.current.items.find((it) => it.kind === 'row' && it.row.id === id)
        : undefined;
      if (entry?.kind === 'row') dragStateRef.current.triage.startMailDrag(event, entry.row);
    };
    const onDragEnd = () => dragStateRef.current.triage.clearMailDrag();
    ul.addEventListener('dragstart', onDragStart);
    ul.addEventListener('dragend', onDragEnd);
    return () => {
      ul.removeEventListener('dragstart', onDragStart);
      ul.removeEventListener('dragend', onDragEnd);
    };
  }, [listRef]);

  return (
    <div
      ref={scrollRef}
      className="mail-message-list-scroll"
      data-grouped={grouped ? 'true' : undefined}
    >
      <ul
        ref={listRef}
        className="mail-message-list"
        data-row-count={totalRowCount}
        data-density={density}
        data-selecting={selecting ? '' : undefined}
        data-virtualized="true"
        style={{ height: `${totalSize}px`, position: 'relative' }}
      >
        {virtualItems.map(renderVirtualItem)}
      </ul>
      {footer}
    </div>
  );
}
