package com.tumbleweedlabs.outpost.backgroundrefresh

import kotlinx.coroutines.CancellationException

object OutpostBackgroundRefreshConstants {
  const val UNIQUE_PERIODIC_WORK_NAME = "outpost_background_refresh_periodic"
  const val UNIQUE_PROCESSING_WORK_NAME = "outpost_background_refresh_processing"
  const val LEGACY_EXPO_BACKGROUND_WORK_NAME = "EXPO_BACKGROUND_WORKER"
  const val WORK_TAG = "outpost_background_refresh"
  const val MIN_INTERVAL_MINUTES = 15L
  const val DEFAULT_INTERVAL_MINUTES = 15L
  const val DEFAULT_PROCESSING_INTERVAL_MINUTES = 60L
  const val MAX_TRANSIENT_RETRY_ATTEMPTS = 2

  const val KEY_APP_SCOPE_KEY = "appScopeKey"
  const val KEY_TRIGGER = "trigger"
  const val TRIGGER_PERIODIC = "periodic"
  const val TRIGGER_PROCESSING = "processing"

  const val TASK_TYPE = "outpost-background-refresh"
  const val RESULT_SUCCESS = 1
  const val RESULT_FAILED = 2
}

enum class PeriodicWorkPolicyChoice {
  KEEP,
  UPDATE,
}

data class PeriodicWorkSpec(
  val uniqueWorkName: String,
  val repeatIntervalMinutes: Long,
  val requiresConnectedNetwork: Boolean,
  val appScopeKey: String,
  val policy: PeriodicWorkPolicyChoice,
  val requiresCharging: Boolean = false,
  val trigger: String = OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
)

data class BackgroundRefreshTaskConfig(
  val periodicIntervalMinutes: Long,
  val processingIntervalMinutes: Long,
  val processingRequiresCharging: Boolean,
)

interface PeriodicWorkBackend {
  fun enqueueUniquePeriodicWork(spec: PeriodicWorkSpec)
  fun cancelUniqueWork(uniqueWorkName: String)
}

sealed class BackgroundTaskRunOutcome {
  data object NoRegisteredTasks : BackgroundTaskRunOutcome()
  data object CompletedSuccess : BackgroundTaskRunOutcome()
  data class CompletedFailed(val reason: String? = null) : BackgroundTaskRunOutcome()
  data class Error(val message: String) : BackgroundTaskRunOutcome()
}

interface BackgroundTaskRunner {
  suspend fun executeRegisteredTasks(appScopeKey: String, trigger: String): BackgroundTaskRunOutcome
}

enum class WorkerExecutionOutcome {
  SUCCESS,
  RETRY,
}

/**
 * Pure-JVM resilient periodic background refresh scheduler replacing
 * `expo-background-task`'s fragile API 26+ chained `OneTimeWorkRequest`
 * (`ExistingWorkPolicy.APPEND`) scheduling.
 *
 * Mirrors iOS `BGAppRefreshTask` + `BGProcessingTask` (`ADR-0040`):
 * - Daytime 15-minute `PeriodicWorkRequest` (`UNIQUE_PERIODIC_WORK_NAME`,
 *   `NetworkType.CONNECTED`, `requiresCharging = false`, `trigger = "periodic"`)
 *   running `budget: 'short'` to protect Android's `Working set` battery quota.
 * - Charging-only `PeriodicWorkRequest` (`UNIQUE_PROCESSING_WORK_NAME`,
 *   `NetworkType.CONNECTED`, `requiresCharging = true`, `trigger = "processing"`)
 *   running `budget: 'full'` for deep 1-year Mail / ±1y Calendar / Drive backfills.
 * - Uses `KEEP` on normal/restore registration (preventing cancel/reschedule
 *   loops on cold wake) and `UPDATE` only when an effective schedule changes.
 * - `runWorker` never checks an in-memory registration counter, so cold wakes
 *   always restore persisted TaskManager consumers and route execution through
 *   the headless JS runner (never opening `cache.db` in Kotlin per ADR-0036).
 * - Never returns `Result.failure()` on transient errors: retries with backoff
 *   up to `MAX_TRANSIENT_RETRY_ATTEMPTS`, then returns `SUCCESS` so the
 *   periodic schedule continues cleanly without stalling or spinning.
 */
class OutpostBackgroundRefreshSchedulerCore(
  private val backend: PeriodicWorkBackend,
) {
  private data class ProcessingScheduleState(
    val intervalMinutes: Long,
    val requiresCharging: Boolean,
  )

  private val lock = Any()
  private val registeredTasks = LinkedHashMap<String, BackgroundRefreshTaskConfig>()
  private var lastScheduledPeriodicIntervalMinutes: Long? = null
  private var lastScheduledProcessingState: ProcessingScheduleState? = null
  private var legacyWorkCancelled = false

  fun clampIntervalMinutes(intervalMinutes: Long?): Long {
    val raw = intervalMinutes ?: OutpostBackgroundRefreshConstants.DEFAULT_INTERVAL_MINUTES
    return raw.coerceAtLeast(OutpostBackgroundRefreshConstants.MIN_INTERVAL_MINUTES)
  }

  fun clampProcessingIntervalMinutes(intervalMinutes: Long?): Long {
    val raw = intervalMinutes ?: OutpostBackgroundRefreshConstants.DEFAULT_PROCESSING_INTERVAL_MINUTES
    return raw.coerceAtLeast(OutpostBackgroundRefreshConstants.MIN_INTERVAL_MINUTES)
  }

  private fun effectiveConfigLocked(): BackgroundRefreshTaskConfig {
    var periodicMinutes = Long.MAX_VALUE
    var processingMinutes = Long.MAX_VALUE
    var requiresCharging = true
    for (config in registeredTasks.values) {
      periodicMinutes = minOf(periodicMinutes, config.periodicIntervalMinutes)
      processingMinutes = minOf(processingMinutes, config.processingIntervalMinutes)
      if (!config.processingRequiresCharging) {
        requiresCharging = false
      }
    }
    return BackgroundRefreshTaskConfig(
      periodicIntervalMinutes = if (periodicMinutes == Long.MAX_VALUE) {
        OutpostBackgroundRefreshConstants.DEFAULT_INTERVAL_MINUTES
      } else {
        periodicMinutes
      },
      processingIntervalMinutes = if (processingMinutes == Long.MAX_VALUE) {
        OutpostBackgroundRefreshConstants.DEFAULT_PROCESSING_INTERVAL_MINUTES
      } else {
        processingMinutes
      },
      processingRequiresCharging = requiresCharging,
    )
  }

  fun onTaskRegistered(
    appScopeKey: String,
    taskName: String,
    intervalMinutes: Long?,
    processingIntervalMinutes: Long? = null,
    processingRequiresCharging: Boolean = true,
  ) {
    val periodicSpec: PeriodicWorkSpec
    val processingSpec: PeriodicWorkSpec
    val shouldCancelLegacy: Boolean
    synchronized(lock) {
      registeredTasks[taskName] = BackgroundRefreshTaskConfig(
        periodicIntervalMinutes = clampIntervalMinutes(intervalMinutes),
        processingIntervalMinutes = clampProcessingIntervalMinutes(processingIntervalMinutes),
        processingRequiresCharging = processingRequiresCharging,
      )
      val effective = effectiveConfigLocked()
      val periodicPolicy = if (
        lastScheduledPeriodicIntervalMinutes != null &&
        lastScheduledPeriodicIntervalMinutes != effective.periodicIntervalMinutes
      ) {
        PeriodicWorkPolicyChoice.UPDATE
      } else {
        PeriodicWorkPolicyChoice.KEEP
      }
      val nextProcessingState = ProcessingScheduleState(
        intervalMinutes = effective.processingIntervalMinutes,
        requiresCharging = effective.processingRequiresCharging,
      )
      val processingPolicy = if (
        lastScheduledProcessingState != null &&
        lastScheduledProcessingState != nextProcessingState
      ) {
        PeriodicWorkPolicyChoice.UPDATE
      } else {
        PeriodicWorkPolicyChoice.KEEP
      }

      lastScheduledPeriodicIntervalMinutes = effective.periodicIntervalMinutes
      lastScheduledProcessingState = nextProcessingState
      shouldCancelLegacy = !legacyWorkCancelled
      legacyWorkCancelled = true

      periodicSpec = PeriodicWorkSpec(
        uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
        repeatIntervalMinutes = effective.periodicIntervalMinutes,
        requiresConnectedNetwork = true,
        appScopeKey = appScopeKey,
        policy = periodicPolicy,
        requiresCharging = false,
        trigger = OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
      )
      processingSpec = PeriodicWorkSpec(
        uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PROCESSING_WORK_NAME,
        repeatIntervalMinutes = effective.processingIntervalMinutes,
        requiresConnectedNetwork = true,
        appScopeKey = appScopeKey,
        policy = processingPolicy,
        requiresCharging = effective.processingRequiresCharging,
        trigger = OutpostBackgroundRefreshConstants.TRIGGER_PROCESSING,
      )
    }

    if (shouldCancelLegacy) {
      runCatching {
        backend.cancelUniqueWork(OutpostBackgroundRefreshConstants.LEGACY_EXPO_BACKGROUND_WORK_NAME)
      }
    }
    backend.enqueueUniquePeriodicWork(periodicSpec)
    backend.enqueueUniquePeriodicWork(processingSpec)
  }

  fun onTaskUnregistered(appScopeKey: String, taskName: String) {
    var cancelAll = false
    val updatedSpecs = mutableListOf<PeriodicWorkSpec>()

    synchronized(lock) {
      registeredTasks.remove(taskName)
      if (registeredTasks.isEmpty()) {
        lastScheduledPeriodicIntervalMinutes = null
        lastScheduledProcessingState = null
        cancelAll = true
      } else {
        val effective = effectiveConfigLocked()
        if (lastScheduledPeriodicIntervalMinutes != effective.periodicIntervalMinutes) {
          lastScheduledPeriodicIntervalMinutes = effective.periodicIntervalMinutes
          updatedSpecs.add(
            PeriodicWorkSpec(
              uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
              repeatIntervalMinutes = effective.periodicIntervalMinutes,
              requiresConnectedNetwork = true,
              appScopeKey = appScopeKey,
              policy = PeriodicWorkPolicyChoice.UPDATE,
              requiresCharging = false,
              trigger = OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
            ),
          )
        }
        val nextProcessingState = ProcessingScheduleState(
          intervalMinutes = effective.processingIntervalMinutes,
          requiresCharging = effective.processingRequiresCharging,
        )
        if (lastScheduledProcessingState != nextProcessingState) {
          lastScheduledProcessingState = nextProcessingState
          updatedSpecs.add(
            PeriodicWorkSpec(
              uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PROCESSING_WORK_NAME,
              repeatIntervalMinutes = effective.processingIntervalMinutes,
              requiresConnectedNetwork = true,
              appScopeKey = appScopeKey,
              policy = PeriodicWorkPolicyChoice.UPDATE,
              requiresCharging = effective.processingRequiresCharging,
              trigger = OutpostBackgroundRefreshConstants.TRIGGER_PROCESSING,
            ),
          )
        }
      }
    }

    if (cancelAll) {
      backend.cancelUniqueWork(OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME)
      backend.cancelUniqueWork(OutpostBackgroundRefreshConstants.UNIQUE_PROCESSING_WORK_NAME)
      runCatching {
        backend.cancelUniqueWork(OutpostBackgroundRefreshConstants.LEGACY_EXPO_BACKGROUND_WORK_NAME)
      }
    } else {
      for (spec in updatedSpecs) {
        backend.enqueueUniquePeriodicWork(spec)
      }
    }
  }

  fun hasRegisteredTasks(): Boolean = synchronized(lock) { registeredTasks.isNotEmpty() }

  suspend fun runWorker(
    appScopeKey: String?,
    runAttemptCount: Int,
    runner: BackgroundTaskRunner,
    trigger: String = OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
  ): WorkerExecutionOutcome {
    if (appScopeKey.isNullOrBlank()) {
      return WorkerExecutionOutcome.SUCCESS
    }
    val effectiveTrigger = trigger.trim().ifEmpty { OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC }

    val outcome = try {
      runner.executeRegisteredTasks(
        appScopeKey = appScopeKey,
        trigger = effectiveTrigger,
      )
    } catch (e: CancellationException) {
      throw e
    } catch (e: Throwable) {
      BackgroundTaskRunOutcome.Error(e.message ?: e::class.java.simpleName)
    }

    return when (outcome) {
      BackgroundTaskRunOutcome.NoRegisteredTasks,
      BackgroundTaskRunOutcome.CompletedSuccess -> WorkerExecutionOutcome.SUCCESS

      is BackgroundTaskRunOutcome.CompletedFailed,
      is BackgroundTaskRunOutcome.Error -> {
        if (runAttemptCount < OutpostBackgroundRefreshConstants.MAX_TRANSIENT_RETRY_ATTEMPTS) {
          WorkerExecutionOutcome.RETRY
        } else {
          WorkerExecutionOutcome.SUCCESS
        }
      }
    }
  }

  companion object {
    /**
     * Evaluates a TaskManager execution response map `{ "result": Int?, "error": Map? }`.
     */
    fun classifyTaskResponse(response: Map<String, Any?>?): BackgroundTaskRunOutcome {
      if (response == null) {
        return BackgroundTaskRunOutcome.CompletedSuccess
      }
      val error = response["error"]
      if (error != null) {
        val message = (error as? Map<*, *>)?.get("message")?.toString() ?: error.toString()
        return BackgroundTaskRunOutcome.CompletedFailed(message)
      }
      val resultCode = (response["result"] as? Number)?.toInt()
      return if (resultCode == OutpostBackgroundRefreshConstants.RESULT_FAILED) {
        BackgroundTaskRunOutcome.CompletedFailed("task_returned_failed")
      } else {
        BackgroundTaskRunOutcome.CompletedSuccess
      }
    }
  }
}
