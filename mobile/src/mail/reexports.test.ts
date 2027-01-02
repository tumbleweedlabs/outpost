/** @jest-environment node */
import {
  BUILT_IN_MAIL_VIEWS as SETTINGS_BUILT_IN_MAIL_VIEWS,
} from '../screens/settings/mail-settings-service';
import {
  CACHE_MAIL_CURSOR_PREFIX as SCREEN_CACHE_MAIL_CURSOR_PREFIX,
  EMPTY_SENDER_PHOTOS as SCREEN_EMPTY_SENDER_PHOTOS,
  MAIL_CACHED_ACCOUNTS_KEY as SCREEN_MAIL_CACHED_ACCOUNTS_KEY,
  MAIL_CACHED_DRAFTS_VIEW_KEY as SCREEN_MAIL_CACHED_DRAFTS_VIEW_KEY,
  MAIL_CACHED_FOLDERS_KEY as SCREEN_MAIL_CACHED_FOLDERS_KEY,
  MAIL_CACHED_FOLLOW_UPS_KEY as SCREEN_MAIL_CACHED_FOLLOW_UPS_KEY,
  MAIL_CACHED_FOLLOW_UP_COUNTS_KEY as SCREEN_MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
  MAIL_CACHED_OUTBOX_KEY as SCREEN_MAIL_CACHED_OUTBOX_KEY,
  MAIL_CACHED_SCHEDULED_KEY as SCREEN_MAIL_CACHED_SCHEDULED_KEY,
  MAIL_CACHED_SNOOZE_COUNTS_KEY as SCREEN_MAIL_CACHED_SNOOZE_COUNTS_KEY,
  MAIL_CACHED_VIEWS_KEY as SCREEN_MAIL_CACHED_VIEWS_KEY,
  MAIL_CACHED_VIPS_KEY as SCREEN_MAIL_CACHED_VIPS_KEY,
  MAIL_QUERY_KEYS as SCREEN_MAIL_QUERY_KEYS,
  UNIFIED_VIEW_ITEMS as SCREEN_UNIFIED_VIEW_ITEMS,
  allInboxesUnreadCount as screenAllInboxesUnreadCount,
  buildMailFolderTree as screenBuildMailFolderTree,
  canOverrideMailView as screenCanOverrideMailView,
  defaultMailSelection as screenDefaultMailSelection,
  folderDisplayLabel as screenFolderDisplayLabel,
  followUpDrawerBadge as screenFollowUpDrawerBadge,
  formatEmailTimestamp as screenFormatEmailTimestamp,
  groupEmailListItems as screenGroupEmailListItems,
  isCacheMailCursor as screenIsCacheMailCursor,
  isMultiAccountSelection as screenIsMultiAccountSelection,
  isPinnedFirstSelection as screenIsPinnedFirstSelection,
  isProtectedFolder as screenIsProtectedFolder,
  mailViewDrawerBadge as screenMailViewDrawerBadge,
  normalizeConversationSummary as screenNormalizeConversationSummary,
  normalizeMessageSummary as screenNormalizeMessageSummary,
  orderMailViews as screenOrderMailViews,
  resolveFolderRole as screenResolveFolderRole,
  selectionTitle as screenSelectionTitle,
  serializeMailSelection as screenSerializeMailSelection,
  shouldGroupByDate as screenShouldGroupByDate,
} from '../screens/email/mail-queries';
import {
  REMOTE_IMAGE_PROXY_URL_RE as STORAGE_REMOTE_IMAGE_PROXY_URL_RE,
  containsRemoteImageProxyUrl as storageContainsRemoteImageProxyUrl,
  isSafeBlockedMailHtmlDocument as storageIsSafeBlockedMailHtmlDocument,
} from '../storage/bulk-cache';
import {
  DEFAULT_MAIL_SEARCH_RETENTION_CAP as STORAGE_DEFAULT_MAIL_SEARCH_RETENTION_CAP,
} from '../storage/search-index';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS as PREFETCH_DEFAULT_LOCAL_COPY_DAYS,
  MAIL_PREFETCH_PAGE_SIZE as PREFETCH_PAGE_SIZE,
  MOBILE_MAIL_PREFETCH_MAX_DAYS as PREFETCH_MAX_DAYS,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT as PREFETCH_SHORT_CONV_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT as PREFETCH_SHORT_MSG_LIMIT,
  resolveMobileMailPrefetchCutoffMs as prefetchResolveCutoffMs,
  resolveMobileMailPrefetchWindowDays as prefetchResolveWindowDays,
} from '../sync/mail-background-prefetch';
import {
  BUILT_IN_MAIL_VIEWS,
  CACHE_MAIL_CURSOR_PREFIX,
  DEFAULT_MAIL_SEARCH_RETENTION_CAP,
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  EMPTY_SENDER_PHOTOS,
  MAIL_CACHED_ACCOUNTS_KEY,
  MAIL_CACHED_DRAFTS_VIEW_KEY,
  MAIL_CACHED_FOLDERS_KEY,
  MAIL_CACHED_FOLLOW_UPS_KEY,
  MAIL_CACHED_FOLLOW_UP_COUNTS_KEY,
  MAIL_CACHED_OUTBOX_KEY,
  MAIL_CACHED_SCHEDULED_KEY,
  MAIL_CACHED_SNOOZE_COUNTS_KEY,
  MAIL_CACHED_VIEWS_KEY,
  MAIL_CACHED_VIPS_KEY,
  MAIL_PREFETCH_PAGE_SIZE,
  MAIL_QUERY_KEYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  REMOTE_IMAGE_PROXY_URL_RE,
  SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT,
  SHORT_BUDGET_NEWEST_MESSAGE_LIMIT,
  UNIFIED_VIEW_ITEMS,
  allInboxesUnreadCount,
  buildMailFolderTree,
  canOverrideMailView,
  containsRemoteImageProxyUrl,
  defaultMailSelection,
  folderDisplayLabel,
  followUpDrawerBadge,
  formatEmailTimestamp,
  groupEmailListItems,
  isCacheMailCursor,
  isMultiAccountSelection,
  isPinnedFirstSelection,
  isProtectedFolder,
  isSafeBlockedMailHtmlDocument,
  mailHtmlCacheKey,
  mailViewDrawerBadge,
  normalizeConversationSummary,
  normalizeMessageSummary,
  orderMailViews,
  resolveFolderRole,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  selectionTitle,
  serializeMailSelection,
  shouldGroupByDate,
} from './domain';
import {
  REMOTE_IMAGE_PROXY_URL_RE as PIPELINE_REMOTE_IMAGE_PROXY_URL_RE,
  containsRemoteImageProxyUrl as pipelineContainsRemoteImageProxyUrl,
  isSafeBlockedMailHtmlDocument as pipelineIsSafeBlockedMailHtmlDocument,
  mailHtmlCacheKey as pipelineMailHtmlCacheKey,
} from './html-pipeline';

describe('Mail pure module re-exports preserve zero-churn caller compatibility (#1779)', () => {
  it('re-exports identical symbol references across screens, settings, html-pipeline, storage, and prefetch', () => {
    expect(SETTINGS_BUILT_IN_MAIL_VIEWS).toBe(BUILT_IN_MAIL_VIEWS);

    expect(SCREEN_MAIL_QUERY_KEYS).toBe(MAIL_QUERY_KEYS);
    expect(SCREEN_EMPTY_SENDER_PHOTOS).toBe(EMPTY_SENDER_PHOTOS);
    expect(SCREEN_UNIFIED_VIEW_ITEMS).toBe(UNIFIED_VIEW_ITEMS);
    expect(SCREEN_CACHE_MAIL_CURSOR_PREFIX).toBe(CACHE_MAIL_CURSOR_PREFIX);
    expect(screenIsCacheMailCursor).toBe(isCacheMailCursor);

    expect(SCREEN_MAIL_CACHED_ACCOUNTS_KEY).toBe(MAIL_CACHED_ACCOUNTS_KEY);
    expect(SCREEN_MAIL_CACHED_FOLDERS_KEY).toBe(MAIL_CACHED_FOLDERS_KEY);
    expect(SCREEN_MAIL_CACHED_VIEWS_KEY).toBe(MAIL_CACHED_VIEWS_KEY);
    expect(SCREEN_MAIL_CACHED_FOLLOW_UP_COUNTS_KEY).toBe(MAIL_CACHED_FOLLOW_UP_COUNTS_KEY);
    expect(SCREEN_MAIL_CACHED_SNOOZE_COUNTS_KEY).toBe(MAIL_CACHED_SNOOZE_COUNTS_KEY);
    expect(SCREEN_MAIL_CACHED_VIPS_KEY).toBe(MAIL_CACHED_VIPS_KEY);
    expect(SCREEN_MAIL_CACHED_FOLLOW_UPS_KEY).toBe(MAIL_CACHED_FOLLOW_UPS_KEY);
    expect(SCREEN_MAIL_CACHED_DRAFTS_VIEW_KEY).toBe(MAIL_CACHED_DRAFTS_VIEW_KEY);
    expect(SCREEN_MAIL_CACHED_SCHEDULED_KEY).toBe(MAIL_CACHED_SCHEDULED_KEY);
    expect(SCREEN_MAIL_CACHED_OUTBOX_KEY).toBe(MAIL_CACHED_OUTBOX_KEY);

    expect(screenSerializeMailSelection).toBe(serializeMailSelection);
    expect(screenSelectionTitle).toBe(selectionTitle);
    expect(screenIsMultiAccountSelection).toBe(isMultiAccountSelection);
    expect(screenResolveFolderRole).toBe(resolveFolderRole);
    expect(screenDefaultMailSelection).toBe(defaultMailSelection);
    expect(screenAllInboxesUnreadCount).toBe(allInboxesUnreadCount);
    expect(screenIsPinnedFirstSelection).toBe(isPinnedFirstSelection);
    expect(screenShouldGroupByDate).toBe(shouldGroupByDate);
    expect(screenNormalizeConversationSummary).toBe(normalizeConversationSummary);
    expect(screenNormalizeMessageSummary).toBe(normalizeMessageSummary);
    expect(screenGroupEmailListItems).toBe(groupEmailListItems);
    expect(screenFormatEmailTimestamp).toBe(formatEmailTimestamp);
    expect(screenOrderMailViews).toBe(orderMailViews);
    expect(screenCanOverrideMailView).toBe(canOverrideMailView);
    expect(screenFollowUpDrawerBadge).toBe(followUpDrawerBadge);
    expect(screenMailViewDrawerBadge).toBe(mailViewDrawerBadge);
    expect(screenFolderDisplayLabel).toBe(folderDisplayLabel);
    expect(screenIsProtectedFolder).toBe(isProtectedFolder);
    expect(screenBuildMailFolderTree).toBe(buildMailFolderTree);

    expect(PIPELINE_REMOTE_IMAGE_PROXY_URL_RE).toBe(REMOTE_IMAGE_PROXY_URL_RE);
    expect(pipelineContainsRemoteImageProxyUrl).toBe(containsRemoteImageProxyUrl);
    expect(pipelineIsSafeBlockedMailHtmlDocument).toBe(isSafeBlockedMailHtmlDocument);
    expect(pipelineMailHtmlCacheKey).toBe(mailHtmlCacheKey);

    expect(STORAGE_REMOTE_IMAGE_PROXY_URL_RE).toBe(REMOTE_IMAGE_PROXY_URL_RE);
    expect(storageContainsRemoteImageProxyUrl).toBe(containsRemoteImageProxyUrl);
    expect(storageIsSafeBlockedMailHtmlDocument).toBe(isSafeBlockedMailHtmlDocument);
    expect(STORAGE_DEFAULT_MAIL_SEARCH_RETENTION_CAP).toBe(DEFAULT_MAIL_SEARCH_RETENTION_CAP);

    expect(PREFETCH_DEFAULT_LOCAL_COPY_DAYS).toBe(DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS);
    expect(PREFETCH_MAX_DAYS).toBe(MOBILE_MAIL_PREFETCH_MAX_DAYS);
    expect(PREFETCH_PAGE_SIZE).toBe(MAIL_PREFETCH_PAGE_SIZE);
    expect(PREFETCH_SHORT_CONV_LIMIT).toBe(SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT);
    expect(PREFETCH_SHORT_MSG_LIMIT).toBe(SHORT_BUDGET_NEWEST_MESSAGE_LIMIT);
    expect(prefetchResolveWindowDays).toBe(resolveMobileMailPrefetchWindowDays);
    expect(prefetchResolveCutoffMs).toBe(resolveMobileMailPrefetchCutoffMs);
  });
});
