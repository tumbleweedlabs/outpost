# iOS & Android Background Execution Limits, Foreground Catch-Up, and Mobile Online SQLite-First Gaps

Research findings for [tumbleweedlabs/outpost#1364](https://github.com/tumbleweedlabs/outpost/issues/1364) (part of map [#1361](https://github.com/tumbleweedlabs/outpost/issues/1361)).

All platform claims below come from official Apple, Android, and Firebase primary documentation; all codebase findings cite exact paths and line numbers in this checkout.

---

## Executive Summary

1. **iOS background freshness is opportunistic and never guaranteed.** `BGAppRefreshTask` gives short bursts (~30 seconds), `BGProcessingTask` runs only while idle (and is terminated if the user unlocks and uses the phone), silent APNs pushes (`content-available: 1`) are throttled above 2–3 per hour, and Low Power Mode suspends opportunistic refreshes. Outpost already uses the right legal iOS primitives — daytime `BGAppRefreshTask`, overnight/charging `BGProcessingTask`, and visible new-mail pushes carrying both `mutable-content: 1` and `content-available: 1` — so the biggest iOS freshness win left is **fast, storm-free foreground catch-up** paired with **eager 6-App sign-in hydration**.
2. **Android allows stronger background freshness, with strict priority rules.** `WorkManager` `PeriodicWorkRequest` enforces a 15-minute repeat floor and 5-minute flex floor, standard workers cap at ~10 minutes, and `App Standby Buckets` meter job budgets on battery (from 20 min/hour in `Active` down to once/day in `Restricted`, lifted while charging except `Restricted`). `HIGH`-priority FCM bypasses Doze **only** for user-visible alerts; FCM tracks 7 days of behavior and deprioritizes apps whose `HIGH` pushes do not show notifications. Outpost's Android push and `WorkManager` setup already obeys these constraints.
3. **Five of six mobile Apps still wait on HTTP while online even when `cache.db` already has the data.** Only **Notes** (and partially **Drive** listings/folders and **Email** standard lists via post-mount `useEffect`s) reads `cache.db` while online. Opening an Email thread, message detail, or pre-fetched safe HTML body, navigating Calendar months or opening Event details, switching Contacts books/groups/sorts or opening a Contact detail, and opening any Tasks view or Task detail all wait on HTTP when online — despite indexed bulk SQLite tables already sitting on disk.
4. **Mail Views and Tasks have structural `cache.db` gaps.**
   - **Mail Views**: `cache.db` has no view-membership join table, `MailConversationSummary` omits `views`, `runMailBackgroundPrefetch` never fetches `/api/v1/mail/views/{id}/conversations`, and `readCachedMailListPage` falls back to scanning up to 5,000 `mail_cached_conversations` rows in JavaScript looking for `detail_json.views` (which is empty for any thread whose full detail was not hydrated).
   - **Tasks**: Tasks has no dedicated `tasks_cached_items` bulk SQLite table (relying on whole-view JSON blobs in `cache_values` plus thin FTS5 rows in `tasks_search_items`), and `useTaskDetailQuery` passes no `placeholderData` when online even when the Task is already loaded in `QueryClient`.
5. **Foreground resume triggers a multi-fetch storm across all mounted tabs.** Returning from background fires `focusManager.setFocused(true)` and `MobileSyncEngine.handleForegroundChange('foreground')` simultaneously. Because `RootProviders` leaves `staleTime` at TanStack Query's default (`0`) and `refetchOnWindowFocus` at `true`, every mounted Expo Router tab — including hidden inactive tabs — refetches immediately on focus, and then `runDeltaCatchUp` invalidates changed pillars a second time while `inactiveTabInvalidation` kicks off quiet background prefetchers in parallel. Meanwhile, eager sign-in hydration only covers Contacts and Notes, leaving Email, Calendar, Tasks, and Drive cold until first visit or an OS background wake.

---

## 1. iOS Background Execution & Push Limits (Apple Primary Docs)

### 1.1 `BGAppRefreshTask` vs. `BGProcessingTask`

Apple's `BackgroundTasks` framework splits background work into two task classes ([Using background tasks to update your app](https://developer.apple.com/documentation/uikit/using-background-tasks-to-update-your-app), [BGTaskScheduler](https://developer.apple.com/documentation/backgroundtasks/bgtaskscheduler)):

| Capability | `BGAppRefreshTask` | `BGProcessingTask` |
| --- | --- | --- |
| Primary purpose | Short-duration content refreshes ([BGAppRefreshTask](https://developer.apple.com/documentation/backgroundtasks/bgapprefreshtask)) | Long data updates, sync backfill, DB maintenance ([BGProcessingTask](https://developer.apple.com/documentation/backgroundtasks/bgprocessingtask)) |
| Runtime budget | Short burst (~30 seconds typical before expiration handler fires) | Several minutes, **only while the device is idle** — Apple states *"The system terminates any background processing tasks running when the user starts using the device. Background refresh tasks aren't affected."* ([BGProcessingTask](https://developer.apple.com/documentation/backgroundtasks/bgprocessingtask)) |
| Request constraints | `earliestBeginDate` only ([BGAppRefreshTaskRequest](https://developer.apple.com/documentation/backgroundtasks/bgapprefreshtaskrequest)) | `earliestBeginDate`, `requiresNetworkConnectivity`, `requiresExternalPower` ([BGProcessingTaskRequest](https://developer.apple.com/documentation/backgroundtasks/bgprocessingtaskrequest)) |
| `earliestBeginDate` semantics | Lower bound only: *"the system doesn't guarantee launching the task at the specified date, but only that it won't begin sooner"* ([earliestBeginDate](https://developer.apple.com/documentation/backgroundtasks/bgtaskrequest/earliestbegindate)) | Same — lower bound only; resubmitting an identifier replaces the previous pending request ([Using background tasks to update your app](https://developer.apple.com/documentation/uikit/using-background-tasks-to-update-your-app)) |
| Rescheduling | One-shot; app must submit the next request before calling `setTaskCompleted(success:)` | Same |
| Low Power Mode / battery | Opportunistic scheduling is throttled or suspended when Low Power Mode is active ([isLowPowerModeEnabled](https://developer.apple.com/documentation/foundation/processinfo/islowpowermodeenabled)) or battery is critically low | Same; `requiresExternalPower = true` further restricts execution to charging/idle windows |

**OS heuristics and penalties**:
- iOS schedules `BGTaskScheduler` wakes using on-device usage prediction (favoring times shortly before the user normally opens the app) and progressively throttles apps that are rarely opened, crash/expire without calling `setTaskCompleted(success:)`, or burn excessive CPU/network budget.
- Resubmitting a `BGProcessingTaskRequest` with a new `earliestBeginDate` on every foreground open pushes back an already-pending overnight request. Outpost already avoids this trap in `OutpostBackgroundRefreshCoordinator.reconcilePendingTasks` (`mobile/modules/outpost-background-refresh/ios/Core/OutpostBackgroundRefreshCore.swift:229-278`), which checks `pendingTaskIdentifiers()` and submits only missing task kinds unless configuration changed.
- Outpost's iOS scheduler registers both `com.tumbleweedlabs.outpost.background.refresh` (`BGAppRefreshTask`, default `earliestBeginDate` +15 min, JS budget `'short'`) and `com.tumbleweedlabs.outpost.background.processing` (`BGProcessingTask`, default +60 min, `requiresNetworkConnectivity = true`, `requiresExternalPower = true`, JS budget `'full'`) in `OutpostBackgroundRefreshAppDelegateSubscriber.swift:26-44` and `OutpostBackgroundRefreshSystemScheduler.swift:9-26`. Rescheduling runs synchronously before `setTaskCompleted` via `OutpostBackgroundTaskLifecycle.complete` (`OutpostBackgroundRefreshCore.swift:387-393`).
- In `mobile/src/queue/background-refresh.ts:340-343`, Outpost also skips read steps (`delta_catch_up`, `read_prefetch`) when `lowPowerMode` is true or battery is `< 20%` and not charging, while still letting the user's queued writes (`pending_flush`, `mail_send`) finish.

### 1.2 Silent Push (`content-available: 1`) vs. Visible Push / NSE Wakes (`ADR-0026`)

- **Silent background pushes (`apns-push-type: background`, `apns-priority: 5`, `aps: { "content-available": 1 }`)**:
  - Apple's primary doc ([Pushing background updates to your app](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app)) states verbatim:
    > *"The system treats background notifications as low priority: you can use them to refresh your app's content, but the system doesn't guarantee their delivery. In addition, the system may throttle the delivery of background notifications if the total number becomes excessive. The number of background notifications allowed by the system depends on current conditions, but **don't try to send more than two or three per hour**."*
  - Setting `apns-priority` to `10` on a `background` push is an error; `apns-priority: 5` and `apns-push-type: background` are mandatory, and the `aps` dictionary must omit `alert`, `sound`, and `badge`.
  - APNs stores at most **one** undelivered notification per bundle ID while a device is offline, and low-priority pushes may be grouped, delayed, or dropped depending on user engagement and power state ([Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)).
  - **What this means for Outpost**: Outpost cannot send silent APNs pushes on every Calendar, Task, Drive, or Contact mutation without blowing past the 2–3/hour ceiling and getting throttled — which would also degrade Outpost's existing 20-minute rate-limited cross-device dismissal `sweep` pushes (`docs/adr/0026-push-notifications.md:27`).
- **Visible pushes + Notification Service Extension (`UNNotificationServiceExtension`)**:
  - A Notification Service Extension (`mutable-content: 1`) runs **only** for remote notifications configured to display a visible alert (not if alerts are disabled or if a payload only plays sound/updates badge), and gets **about 30 seconds** before `serviceExtensionTimeWillExpire()` fires ([Modifying content in newly delivered notifications](https://developer.apple.com/documentation/usernotifications/modifying-content-in-newly-delivered-notifications), [UNNotificationServiceExtension](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension)).
  - In Outpost, `NotificationService.swift:12-87` hydrates zero-content pushes directly from the **Instance** under a strict <24 MB memory budget without starting React Native or touching SQLite (`ADR-0036` prevents `0xdead10cc` shared-container WAL lock crashes).
  - Apple declined Outpost's request for the optional `com.apple.developer.usernotifications.filtering` entitlement (`28HV8QA45M`, `docs/adr/0026-push-notifications.md:72`), so NSE cannot drop visible pushes silently.
- **Piggybacking `content-available: 1` on visible new-mail alerts (already implemented)**:
  - For visible new-mail `op: "notify"` pushes, `outpost-push-relay` sets both `"mutable-content": 1` (for NSE banner hydration) and `"content-available": 1` (waking the main app's `didReceiveRemoteNotification` in the background, `docs/adr/0026-push-notifications.md:50`).
  - `OutpostPushAppDelegateSubscriber.swift:104-199` routes new-mail wakes through a serial `PushNewMailWakeQueue` (`PushEventRouter.swift:149-302`) with a 25-second cooperative budget into `runPushNewMailPrefetch` (`mobile/src/sync/mail-background-prefetch.ts:1447-1871`), which resolves the opaque reference, syncs Inbox page 1, and caches the notified message JSON, parent conversation JSON, and strictly blocked (`load_remote=false`) safe HTML into `cache.db`.
  - **Crucial limit**: When the user force-quits the app from the iOS App Switcher, iOS does **not** launch the main app for `content-available: 1` background wakes (though the NSE still runs to hydrate the visible alert banner). And if the user turns off visible alerts for a category, Outpost must not send fake visible alerts just to trigger background sync.

### 1.3 `URLSession` Background Transfers on iOS

- `URLSessionConfiguration.background(withIdentifier:)` hands HTTP transfers to the system `nsurlsessiond` daemon so uploads/downloads finish even if the app is suspended or terminated, waking the app via `application(_:handleEventsForBackgroundURLSession:completionHandler:)` when `sessionSendsLaunchEvents` is `true` ([Downloading files in the background](https://developer.apple.com/documentation/foundation/url_loading_system/downloading_files_in_the_background), [sessionSendsLaunchEvents](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/sessionsendslaunchevents)).
- **Discretionary trap**: Per Apple's primary doc for [isDiscretionary](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/isdiscretionary), *"The session object applies the value of this property only to transfers that your app starts while it is in the foreground. For transfers started while your app is in the background, the system always starts transfers at its discretion—in other words, the system assumes this property is `true` and ignores any value you specified."*
- **Extension boundary**: `UNNotificationServiceExtension` must deliver modified content via `contentHandler` within its ~30-second window and cannot rely on a long-lived background `URLSession` to keep running inside the extension process.
- **What this means for Outpost**: Background `URLSession` is ideal for **Available Offline** Drive file downloads and `outpost-tus` uploads (`ADR-0036`), which Outpost already uses. It is **not** a workaround for small interactive JSON metadata syncs (Email/Calendar/Tasks/Contacts/Notes), because background-initiated transfers are forced discretionary and can be delayed until Wi-Fi + charging, plus waking the app from `URLSession` still needs JS/SQLite write serialization.

### 1.4 What Outpost Can Legally & Reliably Do on iOS Across All 6 Apps

| Mechanism | Safe, Legal Role in Outpost | Hard Platform Ceiling |
| --- | --- | --- |
| `BGAppRefreshTask` (`budget: 'short'`) | Opportunistic daytime bursts: `delta_catch_up` -> `pending_flush` -> `mail_send` -> fast all-6-App read prefetch (Mail Views + Inbox + newest threads, near Calendar window, Tasks, Contacts, Drive Recent/Starred/delta, Notes delta). | ~30s per wake; OS decides frequency; paused in Low Power Mode or after disuse; never fires after user force-quit. |
| `BGProcessingTask` (`budget: 'full'`, charging + network) | Overnight/charging full backfill: Mail `Local-Copy Window` (up to 1y) + safe HTML, Calendar ±1y, full Contacts + groups, full Drive recursive tree, full Notes bodies (500 MiB LRU). | Idle + charging only; killed immediately if user starts using device. |
| Visible push (`notify`) + `content-available: 1` | Immediate cache warm of the notified item + Inbox on visible new-mail pushes; could optionally extend to visible `calendar_reminder` / `task_reminder` / `mail_followup` pushes (piggybacking on alerts the user already receives — zero extra pushes). | Only for events that already produce a real visible notification; skipped by iOS if app was force-quit. |
| Silent push (`op: "sweep"`) | Keep strictly for rate-limited cross-device notification dismissal (≤1 per 20 min, staying safely under Apple's 2–3/hour guidance) and device challenges. Do **not** emit silent pushes for routine Calendar/Drive/Notes/Contacts edits. | Apple throttles above 2–3/hour and drops under battery pressure. |
| `URLSession` background config | **Available Offline** Drive file downloads and `outpost-tus` uploads. | Forced `isDiscretionary = true` when initiated in background. |
| **Foreground resume + eager sign-in warm-up** | **Primary reliability guarantee on iOS.** Immediately runs delta catch-up on resume (`0` extra requests when nothing changed) and fills stale/unwarmed Apps in priority order. | Only runs while app is open, so online reads must always render `cache.db` first on frame 1. |

---

## 2. Android Background Execution & Push Limits (Android & Firebase Primary Docs)

### 2.1 `WorkManager` `PeriodicWorkRequest`, Constraints, Flex & Expedited Work

From Android's primary WorkManager documentation ([Define work requests](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work), [PeriodicWorkRequest](https://developer.android.com/reference/androidx/work/PeriodicWorkRequest), [Long-running workers](https://developer.android.com/develop/background-work/background-tasks/persistent/how-to/long-running), [OutOfQuotaPolicy](https://developer.android.com/reference/androidx/work/OutOfQuotaPolicy)):

- **Minimum repeat & flex intervals**:
  - `PeriodicWorkRequest.MIN_PERIODIC_INTERVAL_MILLIS` = **15 minutes** (900,000 ms), matching `JobScheduler`'s minimum interval.
  - `PeriodicWorkRequest.MIN_PERIODIC_FLEX_MILLIS` = **5 minutes** (300,000 ms). A flex interval restricts execution to the final flex window of each repeat period.
- **Execution time ceiling**: Standard `WorkManager` workers are bounded by `JobScheduler`'s ~10-minute background execution window; anything longer requires promoting to a foreground service with a persistent user-visible notification via `setForeground()` ([Long-running workers](https://developer.android.com/develop/background-work/background-tasks/persistent/how-to/long-running)). Outpost's silent background cache refreshes must stay well inside standard worker bounds and never show a fake foreground-service notification.
- **Expedited work (`setExpedited(OutOfQuotaPolicy)`)**:
  - Available **only** on `OneTimeWorkRequest` (not `PeriodicWorkRequest`), intended for short, important, user-visible tasks.
  - Backed by `JobScheduler` expedited jobs on Android 12+ (API 31+) and a foreground service (`getForegroundInfo()`) on Android 11 and earlier.
  - Strictly governed by per-bucket expedited quotas; callers must specify `OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST` or `OutOfQuotaPolicy.DROP_WORK_REQUEST`.
- **Current Outpost Android implementation**:
  - `WorkManagerPeriodicBackend.kt:19-60` and `OutpostBackgroundRefreshSchedulerCore.kt:88-120` enqueue one unique `PeriodicWorkRequest` (`outpost_background_refresh_periodic`, default 15 min, `NetworkType.CONNECTED`, `ExistingPeriodicWorkPolicy.KEEP`, exponential backoff, max 2 transient retries before returning `SUCCESS` so the periodic schedule never stalls).
  - `OutpostPushHydrationWorker.kt:279-302` correctly uses `.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)` strictly for hydrating a visible fallback notification in place.
  - `OutpostPushMailSyncWakeWorker.kt:212-246` correctly uses a **non-expedited** `OneTimeWorkRequest` (`NetworkType.CONNECTED`, per-reference unique `KEEP`) for background new-mail cache prefetch, conserving expedited quota for visible notification hydration.

### 2.2 Doze Mode & App Standby Buckets

From [Optimize for Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby), [App Standby Buckets](https://developer.android.com/topic/performance/appstandby), and [Power management resource limits](https://developer.android.com/topic/performance/power/power-details):

- **Doze mode** activates when the device is unplugged, stationary, and screen-off for an extended period. Network access, standard `WorkManager` / `JobScheduler` jobs, and normal-priority FCM messages are deferred until periodic **maintenance windows** (which grow progressively further apart while the device stays idle).
- **App Standby Buckets** enforce rolling execution quotas on battery power (WorkManager delegates to `JobScheduler` when the app is not visible, so these limits directly govern Outpost's `PeriodicWorkRequest` and one-time sync workers):

| Standby Bucket | Regular Jobs Quota (`WorkManager` / `JobScheduler`) | Expedited Jobs Quota | Alarms | Network Access |
| --- | --- | --- | --- | --- |
| **Active** | Up to 20 min / rolling 60 min | Up to 30 min / rolling 24h | Unlimited | Unrestricted |
| **Working set** | Up to 10 min / rolling 4h | Up to 15 min / rolling 24h | 10 / hour | Unrestricted |
| **Frequent** | Up to 10 min / rolling 12h | Up to 10 min / rolling 24h | 2 / hour | Unrestricted |
| **Rare** | Up to 10 min / rolling 24h | Up to 10 min / rolling 24h | 1 / hour | Disabled |
| **Restricted** | Once per day, up to 10 min (batched) | Up to 5 min / rolling 24h | 1 / day | Disabled |

- **Charging exemption**: While the device is plugged in and charging, regular job, alarm, and network limits are lifted for all buckets **except `Restricted`** (and except when the user manually restricts the app's battery usage in Android Settings) ([Power management resource limits](https://developer.android.com/topic/performance/power/power-details)).
- **Implication for Outpost**: A daily-driver user sits in `Active` or `Working set`, where a 15-minute `PeriodicWorkRequest` runs reliably during the day (up to 10 min per 4 hours on battery, unlimited on charger). However, if the user stops opening Outpost for days (`Rare`/`Restricted`) or leaves the phone in deep Doze, periodic work stretches out — so Outpost could optionally add a **secondary charging-only `PeriodicWorkRequest`** (`setRequiresCharging(true)`, `NetworkType.CONNECTED`, e.g. every 2–6 hours) for heavy `'full'` 1-year Mail / ±1y Calendar / Drive tree backfills, while switching the daytime 15-minute `PeriodicWorkRequest` to `'short'` budget on battery (preserving `Working set`'s 10-minute/4-hour quota instead of burning it on a 1-year backfill!). Today, `OutpostBackgroundRefreshSchedulerCore.kt:15` passes `trigger = "periodic"`, which maps to `budget = 'full'` on every 15-minute Android wake (`mobile/src/queue/background-refresh.ts:102-104`).

### 2.3 FCM High-Priority vs. Normal-Priority Wakeups

From Firebase's primary documentation ([Set and manage message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority) and [Understand message delivery](https://firebase.google.com/docs/cloud-messaging/understand-delivery)):

- **`HIGH` priority**: Bypasses Doze mode immediately to wake the device and grant temporary network access. Intended **strictly** for time-sensitive, user-visible notifications.
  - **7-day deprioritization rule**: Firebase states verbatim: *"If FCM detects a pattern in which messages don't result in user-facing notifications, your messages may be deprioritized to normal priority or delegated for handling by Google Play services. FCM uses 7 days of message behavior when determining whether to deprioritize or proxy messages; it makes this determination independently for every instance of your application."*
- **`NORMAL` priority**: Delivered immediately when the device is awake; delayed in Doze mode until a maintenance window or wake. Appropriate for non-urgent syncs and silent dismissals.
- **Current Outpost Android behavior**:
  - `OutpostFirebaseMessagingService.kt` + `ADR-0026` strictly reserve `HIGH` priority for user-visible alerts (`notify`), posting a coarse fallback notification immediately if the fast-path token check cannot hydrate synchronously, and updating it in place via expedited `OutpostPushHydrationWorker` (`setOnlyAlertOnce(true)`).
  - Cross-device `dismiss` and `sweep` use `NORMAL` priority so they never trigger FCM's 7-day deprioritization penalty.
  - **Rule for Zero-Wait UX**: Never send `HIGH`-priority FCM messages to silently warm Calendar, Drive, Notes, Contacts, or Tasks caches when there is no user-visible notification. Non-visible Android freshness should rely on `WorkManager` periodic refresh (split into daytime `'short'` vs. charging `'full'`), piggybacking on real visible alerts, and foreground resume catch-up.

---

## 3. Exhaustive `mobile/src/` Audit of Online SQLite-First Gaps

### 3.1 Summary Matrix Across All 6 Apps

| App | Indexed SQLite Bulk Store in `cache.db` | Online SQLite-First Read Today? | Eager Sign-In Hydration? | Default `staleTime` on Core Queries |
| --- | --- | --- | --- | --- |
| **Notes** | `notes_offline_text` (500 MiB LRU) + `notes.folders_snapshot` + `notes.scratchpad.document` | **Yes** (`useNotesLibrary` `useCachedWhileLoading` + `note-editor-controller` `initialDoc`) | **Yes** (`liveNotesHydrator.hydrateAll()`) | `0` (all 6 hooks!) |
| **Drive** | `drive_cached_items` + `cache_values` (`recent`, `starred`, `tags`, `tree:meta`, `folder-layout`) | **Partial** (`useDriveListingQuery` & `useDriveFolderChildrenQuery` post-mount `useEffect` seed; tags, tagged search, item detail & overlay folder wait on HTTP) | **No** | `15s`–`60s` |
| **Email** | `mail_cached_conversations`, `mail_cached_conversation_folders`, `mail_cached_messages` (incl. `safe_html_json`) — **NO Mail Views table** | **Partial (list only)** (`EmailScreen` post-mount `useEffect` seeds standard lists, but **Mail Views** miss; thread, flat message, message detail, safe HTML, Follow-ups, Drafts, Scheduled, Outbox all wait on HTTP) | **No** | `0` on `listQuery`; `15s`–`60s` on metadata/reader |
| **Calendar** | `calendar_cached_occurrences` (±1y), `calendar_cached_events`, `cache_values` (`calendar:cached:calendars`) | **No** (all SQLite reads are gated behind `if (offline \|\| !apiClient)` or error catch; `placeholderData` checks `QueryClient` RAM only) | **No** | `0` (all 9 hooks!) |
| **Contacts** | `contacts_cached_items` (summaries + details) + `cache_values` (books, groups, indexes) | **No** (all 5 hooks read `cache.db` only when offline or on error; cold-launch Contact detail & switching books/groups/sorts wait on HTTP) | **Yes** (`prefetchAllContactsToCache`) | `60s` on core 5; `0` on memberships, recent mail, VIPs, sync connections |
| **Tasks** | **Missing dedicated table** (`cache_values` whole-view JSON blobs + thin FTS5 `tasks_search_items` only) | **No** (all 6 hooks read `cache.db` only when offline or on error; `useTaskDetailQuery` has no `placeholderData` at all) | **No** | `0` (all 8 hooks!) |

### 3.2 Complete Inventory of Online HTTP-Blocking Hooks & Screens (`file:line`)

#### Email
- **`EmailScreen.tsx` `listQuery`** (`mobile/src/screens/email/EmailScreen.tsx:681-754`, seed `useEffect` at `:775-813`):
  - Seeds page 1 from `readCachedMailListPage` in a post-mount `useEffect` (1-frame async flash before data appears), does not pass `{ updatedAt: 0 }`, and omits `staleTime` (defaults to `0`).
  - For **Mail Views** (`selection.kind === 'mail_view'`), `readCachedMailListPage` almost always misses or returns an incomplete list (see Section 3.3).
- **`EmailScreen.tsx` Follow-ups, Drafts view, Scheduled, Outbox** (`mobile/src/screens/email/EmailScreen.tsx:524-565, 661-675`):
  - `draftsViewQuery` (`:524-537`), `scheduledQuery` (`:539-552`), `outboxQuery` (`:554-565`), and `followUpsQuery` (`:661-675`) are 100% HTTP-only with zero `cache.db` persistence, excluded from `isCompactLaunchSnapshotQueryKey` (`mobile/src/storage/query-persistence.ts:154-180`) and `runMailBackgroundPrefetch`.
- **`EmailScreen.tsx` metadata queries** (`:455-522, 567-576, 959-970`):
  - `accountsQuery`, `foldersQuery`, `viewsQuery`, `followUpCountsQuery`, `snoozeCountsQuery`, `vipsQuery`, and `senderPhotosQuery` rely strictly on cold-launch `query_snapshots`; if absent from `QueryClient`, they wait on HTTP with no `cache_values` fallback.
- **`EmailThreadView.tsx` `conversationQuery` & `flatMessageQuery`** (`mobile/src/screens/email/EmailThreadView.tsx:308-375`):
  - Calls `fetchMailConversation` (`mobile/src/screens/email/mail-queries.ts:2065-2148`) and `fetchMailMessageDetail` (`:2163-2222`). Both helpers gate `readCachedMailConversation` / `readCachedMailMessageDetail` strictly behind `if (isOffline || !apiClient)` (`:2071-2073`, `:2169-2171`) or 5xx/network catch.
  - When **online**, tapping ANY prefetched email waits on `GET /api/v1/mail/conversations/{id}` (grouped) or `GET /api/v1/mail/messages/{id}` (flat), ignoring `mail_cached_conversations.detail_json` and `mail_cached_messages.detail_json` completely.
- **`MessageReaderCard.tsx` `detailQuery` & `htmlQuery` & `invitationQuery`** (`mobile/src/screens/email/MessageReaderCard.tsx:250-363`):
  - `detailQuery` (`:250-270`) calls `fetchMailMessageDetail`, which ignores `mail_cached_messages.detail_json` while online.
  - `htmlQuery` (`:277-343`) gates `offlineHtmlCache.read(workspaceId, messageId)` strictly inside `if (isOffline)` (`:283-288`). While **online**, every expanded HTML message waits on `GET /api/v1/mail/messages/{id}/html` plus sequential inline `cid:` image fetches (`mobile/src/mail/html-pipeline.ts:539-670`), completely bypassing already-prefetched `mail_cached_messages.safe_html_json`! (Online reads should render cached `load_remote=false` safe HTML immediately on frame 1 when `effectiveLoadRemote === false`, reconciling quietly only if the message `etag` changed or `load_remote=true` is requested.)
  - `invitationQuery` (`:350-363`) fires `GET /api/v1/mail/messages/{id}/invitation` over HTTP for every expanded message when online, never cached in SQLite (and not gated on an invite indicator).

#### Calendar
- **`useCalendarCalendarsQuery`** (`mobile/src/screens/calendar/calendar-queries.ts:1762-1827`): Reads `readCachedCalendarsFromDb` (`cache_values` `calendar:cached:calendars`) ONLY when `offline || !apiClient` or on error (`:1784-1825`). Default `staleTime: 0`.
- **`useCalendarOccurrencesQuery`** (`mobile/src/screens/calendar/calendar-queries.ts:1872-1968`): `placeholderData` (`:1901-1902`) checks only in-memory `QueryClient` windows (`collectOverlappingCachedOccurrences`). `readCachedOccurrencesFromDb` (`calendar_cached_occurrences` ±1y table!) runs ONLY inside `if (offline)` or error fallback (`:1905-1966`). Navigating to any month/week outside the initial launch snapshot while online waits on `GET /api/v1/calendar/occurrences`. Default `staleTime: 0`.
- **`useCalendarEventDetailQuery`** (`mobile/src/screens/calendar/calendar-queries.ts:986-1056`): Reads `getCachedCalendarEvent` (`calendar_cached_events`) ONLY when `offline || !apiClient` or on error (`:1030-1054`). No online SQLite-first seed or `placeholderData`. Default `staleTime: 0`.
- **`useCalendarTasksQuery`** (`mobile/src/screens/calendar/calendar-queries.ts:2021-2104`): `placeholderData` checks `QueryClient` RAM only; `readCachedCalendarTasksFromDb` (`tasks_search_items`) runs ONLY when `offline || !apiClient`. Default `staleTime: 0`.
- **`useCalendarBirthdaysQuery`** (`mobile/src/screens/calendar/calendar-queries.ts:1970-2019`): `placeholderData` checks `QueryClient` RAM only; no SQLite bulk table exists for birthdays and `calendar-background-prefetch.ts` does not prefetch birthdays. Default `staleTime: 0`.
- **`useCalendarSyncConnectionsQuery`** (`:1691-1725`), **`useCalendarPreferencesQuery`** (`:1829-1870`), **`useCalendarAttendeePhotosQuery`** (`:1058-1079`), **`useCalendarSendingIdentitiesQuery`** (`:1081-1091`), **`useCalendarTrashQuery`** (`:1727-1740`), **`useCalendarCollectionTrashQuery`** (`:1742-1754`): All wait on HTTP online with zero SQLite seed and `staleTime: 0`.

#### Contacts
- **`useAddressBooksQuery`** (`mobile/src/screens/contacts/contacts-queries.ts:1360-1410`), **`useAllContactGroupsQuery`** (`:1412-1461`), **`useContactsIndexQuery`** (`:1463-1531`), **`useContactsListQuery`** (`:1533-1630`): All four read `cache.db` (`readCachedAddressBooksFromDb`, `readCachedContactGroupsFromDb`, `readCachedContactsIndexFromDb`, `readCachedContactsPageFromDb`) strictly when `offline || !apiClient` or on error. While online, switching sort (`first` ↔ `last`), switching Address Book or Contact Group, or jumping via the A–Z rail (`anchorCursor`) waits on HTTP even though `contacts_cached_items` already has the full indexed directory.
- **`useContactDetailQuery`** (`mobile/src/screens/contacts/contacts-queries.ts:2476-2520`): Reads `getCachedContact` (`contacts_cached_items.detail_json`) strictly when `offline || !apiClient` or on error (`:2489-2514`). Because `contacts.detail` is excluded from `query_snapshots` (`mobile/src/storage/query-persistence.ts:227-244`), opening a Contact on cold launch waits on `GET /api/v1/contacts/{id}` while showing only a thin email/phone stub synthesized from `summary` (`mobile/src/screens/contacts/ContactDetailPane.tsx:193-214`).
- **`useContactMembershipsQuery`** (`:2712-2723`), **`useRecentMailForContactQuery`** (`:2743-2755`), **`useSyncConnectionsQuery`** (`:1632-1641`), **`useMailAccountsQuery`** (`:2725-2732` — also duplicates `['mail', 'accounts']` under `['contacts', 'mail-accounts']`), **`useMailVIPsQuery`** (`:2734-2741`), **`useContactsTrashQuery`** (`:1643-1650`), **`useAddressBookTrashQuery`** (`:1652-1663`): HTTP-only and all omit `staleTime` (`staleTime: 0`).

#### Tasks
- **`useTaskDetailQuery`** (`mobile/src/screens/tasks/tasks-queries.ts:703-789`): No `placeholderData`, no online SQLite seed, and `staleTime: 0` (see Section 3.4).
- **`useTaskStagesQuery`** (`:800-859`), **`useTaskCountsQuery`** (`:861-918`), **`useTaskTagsQuery`** (`:920-973`), **`useTasksViewQuery`** (`:1000-1080`), **`usePagedTasksQuery`** (`:1082-1174`): All five read `cache.db` strictly when `offline || !apiClient` or on error, never seeding from `cache.db` on online cold/unvisited misses, and all five omit `staleTime` (`staleTime: 0`).
- **`useLinkedTasksQuery`** (`mobile/src/screens/tasks/tasks-queries.ts:2985-3030`): HTTP-only across Email, Calendar, and Contacts detail views (`GET /api/v1/tasks/linked`).
- **`useTaskPreferencesQuery`** (`:975-985`) & **`useQuickAddContactsQuery`** (`:987-997`): HTTP-only with `staleTime: 0` (`useQuickAddContactsQuery` hits `GET /api/v1/contacts?limit=200` instead of reading `contacts_cached_items`).

#### Drive
- **`useDriveListingQuery`** (`mobile/src/screens/drive/drive-queries.ts:918-1097`) & **`useDriveFolderChildrenQuery`** (`:1132-1244`): Already implement online `cache.db` seeding via `useEffect` with `{ updatedAt: 0 }`, making prefetched folders/Recent/Starred fast after 1 post-mount tick.
- **Remaining Drive gaps**:
  - `useDriveTagsQuery` (`mobile/src/screens/drive/drive-queries.ts:1265-1315`): Reads `readCachedDriveTagsFromDb` ONLY when `offline || !apiClient` or on error.
  - `DriveScreen.tsx` `detailsQuery` (`mobile/src/screens/drive/DriveScreen.tsx:646-672`): Uses `placeholderData: detailsFromList`, but when opened by ID outside the open listing (e.g. wide-tablet current folder or deep link), reads `getCachedDriveItem` ONLY when `isOffline || !apiClient`.
  - `DriveOverlayPreview.tsx` `folderChildrenQuery` (`mobile/src/screens/drive/DriveOverlayPreview.tsx:255-305`): Reads SQLite (`listCachedFolderChildren` against `drive_search_items`, not `drive_cached_items`) ONLY offline or on error.
  - `useDriveTaggedQuery` (`mobile/src/screens/drive/drive-queries.ts:1322-1365`): 100% HTTP-only (`GET /api/v1/drive/search?tag=...`), ignoring tags already stored in `drive_cached_items.item_json` and `drive_search_items.tags_json`.
  - `useDriveTrashQuery` (`:1367-1394`) & `useDrivePreferencesQuery` (`:1408-1427`): HTTP-only.

#### Notes (Baseline Reference + Minor Remaining Edges)
- **Already SQLite-first online**: `useNotesLibrary` (`mobile/src/screens/notes/notes-queries.ts:823-956`) reads `notes.folders_snapshot` and `listOfflineNoteSummaries` in parallel with live HTTP and renders cached rows immediately via `useCachedWhileLoading` (`:918-924`). Opening a Note (`mobile/src/screens/notes/note-editor-controller.ts:1034-1051`) reads `getOfflineNoteText` and passes `initialDoc` to `createNoteSession` before starting live reconciliation.
- **Remaining minor gaps**:
  - `foldersQuery` (`:833`), `offlineQuery` (`:857`), `liveListQuery` (`:879`), `tagsQuery` (`:889`), `useRelatedNoteLinks` (`mobile/src/screens/notes/note-info.ts:88`), `useNoteTemplates` (`:138`), and `useNotesTrash` (`mobile/src/screens/notes/notes-queries.ts:1052`) all omit `staleTime` (`0`), causing unnecessary foreground-resume refetches.
  - `useCachedWhileLoading` (`:918-924`) requires `offlineScopedRows.length > 0`, so genuinely empty folders wait on HTTP before exiting loading state.
  - `useRelatedNoteLinks` and `useNoteTemplates` are HTTP-only (`NoteOverlayPane.tsx:191-225` `foldersQuery`/`pinnedQuery` also wait on HTTP if `QueryClient` is cold).

---

### 3.3 Deep Dive: Why Mail Views Miss `cache.db` Today (and How to Make Them Instant)

Every piece of the **Mail View** cache-miss chain is visible in source:

1. **No view-membership table in `cache.db`**: `mobile/src/storage/cache-db.ts:563-601` defines `mail_cached_conversations` and a folder join table `mail_cached_conversation_folders (thread_id, folder_id, account_id, latest_at_ms)`, but **no** `mail_cached_conversation_views` or `mail_cached_message_views` table.
2. **Server summary schema omits `views`**: In `packages/api-client/src/schema.d.ts:10424-10474`, `MailConversationSummary` has no `views` field. Only full `MailConversation` (`GET /api/v1/mail/conversations/{id}`, `schema.d.ts:10365-10376`) returns `views?: string[] | null`.
3. **Online Mail View fetches discard view membership**: When `fetchMailListPage` fetches `GET /api/v1/mail/views/{id}/conversations` or `/messages` (`mobile/src/screens/email/mail-queries.ts:2270-2332`), it calls `persistMailListSummariesToBulkCache` with `folderId: ''`, writing `summary_json` without recording which `viewId` returned those rows.
4. **Local lookup scans 5,000 rows for `detail_json.views`**: `readCachedMailListPage` (`mobile/src/screens/email/mail-queries.ts:1775-1823`) queries up to 5,000 rows from `mail_cached_conversations`, JSON-parses every row, and filters `Array.isArray(row.detail?.views) && row.detail.views.includes(selection.id)`. Any conversation whose `detail_json` was not fetched — including everything beyond `SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT = 15` during daytime `BGAppRefreshTask` (`mobile/src/sync/mail-background-prefetch.ts:62`) and everything before an overnight `BGProcessingTask` finishes — is invisible to Mail Views! In flat mode (`mail-queries.ts:1800-1823`), it performs a second 5,000-row scan of `mail_cached_messages`.
5. **Background prefetch never fetches Mail View lists**: `runMailBackgroundPrefetch` (`mobile/src/sync/mail-background-prefetch.ts:815-822, 990-1180`) refreshes `GET /api/v1/mail/views` (the drawer list and unread counts) and scans IMAP `folders`, but **never** calls `GET /api/v1/mail/views/{id}/conversations` (or `/messages`).
6. **Launch snapshots exclude Mail Views**: `isCompactLaunchSnapshotQueryKey` (`mobile/src/storage/query-persistence.ts:176-178`) persists only `arg2 === 'unified:all_inboxes'`, dropping all `mail_view:<id>` list queries from `query_snapshots`.

**Required schema & prefetch additions to make every Mail View instant**:
- **Schema (`cache.db` v5 -> v6, disposable rebuild per `ADR-0036`)**:
  - Add `mail_cached_conversation_views (view_id TEXT NOT NULL, thread_id TEXT NOT NULL, account_id TEXT NOT NULL, latest_at_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (view_id, thread_id))` with index `(view_id, latest_at_ms DESC, thread_id ASC)` and secondary index `(thread_id)` for fast delete/reconcile cascades.
  - Add `mail_cached_message_views (view_id TEXT NOT NULL, message_id TEXT NOT NULL, thread_id TEXT NOT NULL, account_id TEXT NOT NULL, date_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (view_id, message_id))` with index `(view_id, date_ms DESC, message_id ASC)` for flat mode.
- **Write paths**:
  - Populate `mail_cached_conversation_views` / `mail_cached_message_views` whenever (a) `fetchMailListPage` loads `/api/v1/mail/views/{id}/conversations` or `/messages` (reconciling page-1 memberships cleanly), (b) `upsertCachedMailConversations` writes a `detail` carrying `detail.views`, and (c) optionally from an additive `views?: string[]` field on `MailConversationSummary` / `MailMessageSummary` if added to the Go server.
- **Prefetch & launch warm-up**:
  - In `runMailBackgroundPrefetch` (both `'short'` and `'full'` budgets, and during eager sign-in hydration), iterate visible enabled views from `GET /api/v1/mail/views` (built-in **VIP**, **Invites**, **Notifications**, **Newsletters**, **Purchases** plus enabled **Mail Rule**-backed views) and prefetch page 1 of each view into `mail_cached_conversation_views` (and `mail_cached_message_views` when ungrouped), reconciling head memberships on each pass.
  - Optionally allow visible `mail_view:<id>` page-1 keys in `isCompactLaunchSnapshotQueryKey` (capped to visible views) OR serve them instantaneously from `mail_cached_conversation_views` via `readCachedMailListPage` with synchronous/pre-mount seeding.

---

### 3.4 Deep Dive: Tasks `cache.db` & Online Detail Gaps

1. **No dedicated bulk SQLite table**: `REQUIRED_CACHE_TABLES` in `mobile/src/storage/cache-db.ts:23-51` has dedicated bulk tables for Mail, Calendar, Contacts, Drive, and Notes, but **none for Tasks**. Tasks persists whole view lists as JSON blobs in `cache_values` (`tasks:cached:view:all`, `tasks:cached:view:today`, `tasks:cached:view:upcoming`, `tasks:cached:archive:page1`, `tasks:cached:stages`, `tasks:cached:counts`, `tasks:cached:tags` — `mobile/src/screens/tasks/tasks-queries.ts:127-134`) plus stripped FTS5 rows in `tasks_search_items` (`cache-db.ts:323-361`) that drop `subtasks`, `links`, `recurrence`, `reminder`, `follow`, and structured `waiting_on`.
2. **Whole-blob scan & rewrite costs**:
   - `findCachedTaskInDb` (`tasks-queries.ts:363-392`) deserializes up to 4 full view JSON blobs just to find one Task by `id` or `T-` ref.
   - `reconcileTasksCacheForSyncChanges` (`mobile/src/sync/tasks-background-prefetch.ts:303-355`) deserializes, recursively prunes, and re-serializes all 4 view blobs on every `task` delete tombstone, and cannot patch individual upserted tasks in place.
3. **Missing online `placeholderData` on `useTaskDetailQuery`**:
   - `useTaskDetailQuery` (`tasks-queries.ts:703-789`) defines `findInQueryClient()` (`:718-734`) to locate a Task inside already-loaded `['tasks', 'list', ...]` caches, **but never passes it to `placeholderData`**. It only invokes `findInQueryClient()` and `findCachedTaskInDb()` inside `queryFn` when `offline || !apiClient` or on network error (`:747-783`). Opening any Task online therefore blocks on `GET /api/v1/tasks/{id}`.
4. **Offline-only DB reads on all list/metadata hooks**: `useTaskStagesQuery`, `useTaskCountsQuery`, `useTaskTagsQuery`, `useTasksViewQuery`, and `usePagedTasksQuery` (`tasks-queries.ts:800-1174`) all check `cache.db` only when offline or on error and default to `staleTime: 0`.

**Required Tasks additions**:
- Add `tasks_cached_items` (indexed by `task_id PRIMARY KEY`, `task_ref`, `parent_id`, `column_id`, `due_date`, `start_date`, `completed_at`, `archived_at`, `deleted_at`, `tags_json`, `payload_json`, `etag`, `updated_at`) plus `tasks_cached_view_order (view_name, task_id, ordinal)` in `cache.db` v6 so single-task lookups (`T-` ref or ID), view queries (`all`, `today`, `upcoming`, `archive`), tag filtering, and delta tombstones/upserts are O(1)/indexed SQL queries.
- Wire `placeholderData` on `useTaskDetailQuery` to return `findInQueryClient()` synchronously (and seed from `tasks_cached_items` when not in `QueryClient`), and add online SQLite-first seeding to all 5 Tasks list/metadata hooks.

---

## 4. Foreground-Resume Double-Fetch Storm & Eager Sign-In Hydration

### 4.1 Exact Trace of Today's Foreground-Resume Storm

When the user returns to Outpost Mobile (`AppState` `'background' -> 'active'`):

1. `DEFAULT_FOREGROUND_SOURCE` (`mobile/src/core/root-providers.tsx:419-435`) emits `'foreground'`.
2. `foregroundBridge` (`root-providers.tsx:474-516, 1158-1161`) clears the short-lived in-memory access-token cache, then updates React's `foregroundState` to `'foreground'`.
3. **Leg 1 — Blanket `focusManager.setFocused(true)` (`root-providers.tsx:4236-4238`)**:
   - `RootProviders` creates its `QueryClient` with only `gcTime: OFFLINE_PERSISTED_QUERY_GC_TIME_MS` (`root-providers.tsx:1079-1087`), leaving TanStack Query's defaults **`staleTime: 0`** and **`refetchOnWindowFocus: true`** in force.
   - In `mobile/app/(tabs)/_layout.tsx:222-246`, Expo Router `<Tabs>` keeps visited tab screens mounted in the React tree (and explicitly sets `detachInactiveScreens={false}` on Android so Fragments are not torn down). Even though `ShellTabScene` freezes rendering on inactive tabs, their `useQuery` / `useInfiniteQuery` observers stay **active** in TanStack Query.
   - As a result, `focusManager.setFocused(true)` immediately refetches **every mounted query across every visited tab** whose `staleTime` has elapsed — including all `staleTime: 0` hooks in Mail (`listQuery`), Calendar (all 9 hooks), Tasks (all 8 hooks), Notes (all 6 hooks), and Contacts (5 hooks), plus every 15s–60s hook in Mail/Drive/Contacts after a short background stay — **even when zero changes occurred on the Instance**.
4. **Leg 2 — `MobileSyncEngine.handleForegroundChange('foreground')` (`mobile/src/sync/engine.ts:897-916`)**:
   - On the exact same `'foreground'` event, `MobileSyncEngine` resets backoff and calls `runSyncCycle()` -> `runDeltaCatchUp()` (`GET /api/v1/sync/changes?since=<cursor>`, `mobile/src/sync/catch-up.ts:241-677`), then opens foreground SSE (`GET /api/v1/events`).
   - Whenever `runDeltaCatchUp` returns any change, `invalidateQueriesForChanges` (`mobile/src/sync/invalidation.ts:1032-1102`) invokes `queryClient.invalidateQueries({ queryKey: [pillar] })` across every affected pillar — **re-invalidating and double-fetching queries that Leg 1 just started or completed**.
5. **Leg 3 — Duplicate inactive-tab quiet refreshers (`root-providers.tsx:2947-3176`, `invalidation.ts:478-580, 740-870`)**:
   - For any changed pillar whose tab is not focused (`!isTabFocused(pillar)`), `mailCacheInvalidation` and `inactiveTabInvalidation` run `run<Pillar>BackgroundPrefetch({ budget: 'short' })` — **at the same time** that `invalidateDefaultQueriesForChange` (`invalidation.ts:141-149`) already called `queryClient.invalidateQueries({ queryKey: [pillar] })` with default `refetchType: 'active'`, which triggers live HTTP refetches on the mounted hidden tab's observers!

### 4.2 Eager Sign-In Hydration Gap

In `mobile/src/core/root-providers.tsx`:
- **Contacts** runs eager sign-in hydration via `prefetchAllContactsToCache` (`root-providers.tsx:4018-4084`).
- **Notes** runs eager sign-in hydration (and post-`410`-rebuild re-hydration) via `liveNotesHydrator.hydrateAll()` (`root-providers.tsx:4088-4198`).
- **Email (including Mail Views), Calendar, Tasks, and Drive** have **no** eager sign-in hydration. Until the user manually visits each tab or the OS grants a background wakeup (which iOS may withhold for hours or indefinitely in Low Power Mode), their `cache.db` bulk tables remain empty.

### 4.3 Target Architecture for Zero-Wait, Storm-Free Mobile Sync

1. **Make `MobileSyncEngine` delta catch-up the single authoritative foreground-resume trigger**:
   - Configure `RootProviders`'s `QueryClient` defaults with `refetchOnWindowFocus: false` and a delta-backed `staleTime` (e.g., `5 * 60_000` or `Infinity` for delta-synced Workspace queries, keeping explicit shorter `staleTime` / focus refetch only for genuinely non-delta ephemeral data if any).
   - Keep `focusManager.setFocused(foregroundState === 'foreground')` wired for TanStack Query's internal lifecycle, or guard it so returning to the foreground triggers **only** `GET /api/v1/sync/changes?since=<cursor>` (+ SSE reconnect). When `changes.length === 0`, **zero App queries refetch**.
   - Keep `useLocalToday` (`tasks-queries.ts:1185-1245`) invalidating `['tasks']` on local midnight rollover so `Today`/`Upcoming` date boundaries stay exact even with zero server deltas.
2. **Split focused vs. unfocused invalidation in `invalidation.ts`**:
   - When a delta arrives for the **currently focused** tab (`isTabFocused(pillar)`), call `queryClient.invalidateQueries({ queryKey })` with `refetchType: 'active'` so the visible screen refreshes immediately at `foreground` priority.
   - When a delta arrives for an **inactive** mounted tab (`!isTabFocused(pillar)`), mark its `QueryClient` entries stale with `refetchType: 'none'` instead of triggering duplicate observer refetches, and let the coalesced `inactiveTabInvalidation` / `mailCacheInvalidation` quiet refresher update `cache.db` and patch/seed `QueryClient` at `background` priority.
   - When the user switches onto a tab whose queries were marked stale and not yet updated by the quiet refresher, TanStack Query renders cached data immediately on frame 1 and quietly reconciles in the background.
3. **Prioritized all-App foreground resume & eager sign-in warm-up coordinator**:
   - Replace the two ad-hoc `useEffect` hydrators in `root-providers.tsx` (Contacts + Notes) with one **6-App prioritized warm-up coordinator** backed by `backgroundApiClient` (`priority: 'background'`, bounded concurrency, immediately yielding to `foreground` / `critical` requests via `HostHttpScheduler`):
     - **Priority 0 (frame 1)**: Active App's compact snapshot & delta catch-up (`critical` / `foreground`).
     - **Priority 1 (sign-in & post-`410` rebuild, plus resume catch-up for any unwarmed/stale App)**:
       1. **Email**: Accounts, folders, **Mail Views** metadata + page 1 of every visible Mail View + Inbox page 1 + top recent/unread thread details & safe `load_remote=false` HTML.
       2. **Tasks**: Stages, counts, tags, Board (`all`), Today, Upcoming, Archive page 1 into dedicated `tasks_cached_items`.
       3. **Calendar**: Calendars list + active window immediately, then ±1 year occurrences into `calendar_cached_occurrences`.
       4. **Contacts**: Address Books, Groups, A–Z index, directory, and detail records into `contacts_cached_items`.
       5. **Drive**: Recent, Starred, Tags, and full folder tree metadata (`recursive=true` + delta replay or BFS fallback) into `drive_cached_items`.
       6. **Notes**: Folder tree, list page 1, tags, Scratchpad, and Markdown bodies into `notes_offline_text` (500 MiB LRU).
4. **Uniform online SQLite-first read hook pattern across all 6 Apps**:
   - Eliminate the `if (isOffline || !apiClient)` gate in front of `cache.db` reads across Email (`EmailThreadView`, `MessageReaderCard`, `EmailScreen`), Calendar (`calendar-queries.ts`), Contacts (`contacts-queries.ts`), Tasks (`tasks-queries.ts`), and Drive (`useDriveTagsQuery`, `DriveScreen` details, `DriveOverlayPreview`, `useDriveTaggedQuery`).
   - Standardize on one shared read-through helper (matching Notes' instantness): if `QueryClient` lacks a key when a screen or detail pane mounts online, immediately populate from `cache.db` (or synchronous `placeholderData` when already in `QueryClient`) while background revalidation runs only when stale or invalidated by delta sync — zero spinners on warm data.

---

## Primary Sources Cited

### Official Apple Developer Documentation
- [Using background tasks to update your app](https://developer.apple.com/documentation/uikit/using-background-tasks-to-update-your-app)
- [BGTaskScheduler](https://developer.apple.com/documentation/backgroundtasks/bgtaskscheduler)
- [BGAppRefreshTask](https://developer.apple.com/documentation/backgroundtasks/bgapprefreshtask) / [BGAppRefreshTaskRequest](https://developer.apple.com/documentation/backgroundtasks/bgapprefreshtaskrequest)
- [BGProcessingTask](https://developer.apple.com/documentation/backgroundtasks/bgprocessingtask) / [BGProcessingTaskRequest](https://developer.apple.com/documentation/backgroundtasks/bgprocessingtaskrequest)
- [BGTaskRequest.earliestBeginDate](https://developer.apple.com/documentation/backgroundtasks/bgtaskrequest/earliestbegindate)
- [ProcessInfo.isLowPowerModeEnabled](https://developer.apple.com/documentation/foundation/processinfo/islowpowermodeenabled)
- [Pushing background updates to your app](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app)
- [Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)
- [Modifying content in newly delivered notifications](https://developer.apple.com/documentation/usernotifications/modifying-content-in-newly-delivered-notifications) / [UNNotificationServiceExtension](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension)
- [Downloading files in the background](https://developer.apple.com/documentation/foundation/url_loading_system/downloading_files_in_the_background)
- [URLSessionConfiguration.isDiscretionary](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/isdiscretionary) / [sessionSendsLaunchEvents](https://developer.apple.com/documentation/foundation/urlsessionconfiguration/sessionsendslaunchevents)

### Official Android & Firebase Documentation
- [WorkManager: Define work requests (periodic, flex, expedited)](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work)
- [PeriodicWorkRequest API Reference](https://developer.android.com/reference/androidx/work/PeriodicWorkRequest) / [PeriodicWorkRequest.Builder](https://developer.android.com/reference/androidx/work/PeriodicWorkRequest.Builder)
- [OutOfQuotaPolicy API Reference](https://developer.android.com/reference/androidx/work/OutOfQuotaPolicy) / [Constraints API Reference](https://developer.android.com/reference/androidx/work/Constraints)
- [WorkManager: Support for long-running workers](https://developer.android.com/develop/background-work/background-tasks/persistent/how-to/long-running)
- [Optimize for Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby)
- [App Standby Buckets](https://developer.android.com/topic/performance/appstandby)
- [Power management resource limits (bucket quotas table)](https://developer.android.com/topic/performance/power/power-details)
- [FCM: Set and manage message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority) / [Understand message delivery](https://firebase.google.com/docs/cloud-messaging/understand-delivery)

### Outpost Primary Source Files
- `docs/adr/0026-push-notifications.md`, `docs/adr/0036-mobile-on-device-storage.md`
- `mobile/modules/outpost-background-refresh/ios/Core/OutpostBackgroundRefreshCore.swift`, `.../ios/Expo/OutpostBackgroundRefreshAppDelegateSubscriber.swift`, `.../ios/Expo/OutpostBackgroundRefreshSystemScheduler.swift`
- `mobile/modules/outpost-background-refresh/android/src/main/java/com/tumbleweedlabs/outpost/backgroundrefresh/WorkManagerPeriodicBackend.kt`, `.../OutpostBackgroundRefreshSchedulerCore.kt`
- `mobile/modules/outpost-push/ios/Expo/OutpostPushAppDelegateSubscriber.swift`, `.../ios/Core/PushEventRouter.swift`, `.../ios/NotificationService/NotificationService.swift`
- `mobile/modules/outpost-push/android/src/main/java/com/tumbleweedlabs/outpost/push/OutpostFirebaseMessagingService.kt`, `.../OutpostPushHydrationWorker.kt`, `.../OutpostPushMailSyncWakeWorker.kt`
- `mobile/app/(tabs)/_layout.tsx`
- `mobile/src/core/root-providers.tsx`
- `mobile/src/queue/background-refresh.ts`, `mobile/src/queue/background-mail-send.ts`
- `mobile/src/storage/cache-db.ts`, `mobile/src/storage/bulk-cache.ts`, `mobile/src/storage/query-persistence.ts`
- `mobile/src/sync/engine.ts`, `mobile/src/sync/catch-up.ts`, `mobile/src/sync/invalidation.ts`, `mobile/src/sync/background-prefetch.ts`, `mobile/src/sync/mail-background-prefetch.ts`, `mobile/src/sync/calendar-background-prefetch.ts`, `mobile/src/sync/contacts-background-prefetch.ts`, `mobile/src/sync/tasks-background-prefetch.ts`, `mobile/src/sync/drive-background-prefetch.ts`, `mobile/src/sync/notes-background-prefetch.ts`
- `mobile/src/screens/email/mail-queries.ts`, `mobile/src/screens/email/EmailScreen.tsx`, `mobile/src/screens/email/EmailThreadView.tsx`, `mobile/src/screens/email/MessageReaderCard.tsx`, `mobile/src/mail/html-pipeline.ts`
- `mobile/src/screens/calendar/calendar-queries.ts`, `mobile/src/screens/calendar/CalendarScreen.tsx`, `mobile/src/screens/calendar/CalendarEventDetailPane.tsx`
- `mobile/src/screens/contacts/contacts-queries.ts`, `mobile/src/screens/contacts/ContactDetailPane.tsx`
- `mobile/src/screens/tasks/tasks-queries.ts`
- `mobile/src/screens/drive/drive-queries.ts`, `mobile/src/screens/drive/DriveScreen.tsx`, `mobile/src/screens/drive/DriveOverlayPreview.tsx`
- `mobile/src/screens/notes/notes-queries.ts`, `mobile/src/screens/notes/note-editor-controller.ts`, `mobile/src/screens/notes/note-info.ts`
- `packages/api-client/src/schema.d.ts`
