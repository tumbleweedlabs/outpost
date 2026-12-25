package com.tumbleweedlabs.outpost.backgroundrefresh

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakePeriodicWorkBackend : PeriodicWorkBackend {
  val enqueuedSpecs = mutableListOf<PeriodicWorkSpec>()
  val cancelledWorkNames = mutableListOf<String>()

  override fun enqueueUniquePeriodicWork(spec: PeriodicWorkSpec) {
    enqueuedSpecs.add(spec)
  }

  override fun cancelUniqueWork(uniqueWorkName: String) {
    cancelledWorkNames.add(uniqueWorkName)
  }
}

class OutpostBackgroundRefreshSchedulerCoreTest {
  @Test
  fun schedulesDaytimeShortAndChargingOnlyFullPeriodicWorkWithKeepPolicyAndCancelsLegacyOneShotWorker() {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)

    core.onTaskRegistered(
      appScopeKey = "com.tumbleweedlabs.outpost",
      taskName = "outpost-background-mail-send",
      intervalMinutes = 5L, // below Android's 15-minute minimum
      processingIntervalMinutes = 10L, // below Android's 15-minute minimum
      processingRequiresCharging = true,
    )

    assertEquals(2, backend.enqueuedSpecs.size)
    assertEquals(
      PeriodicWorkSpec(
        uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
        repeatIntervalMinutes = 15L,
        requiresConnectedNetwork = true,
        appScopeKey = "com.tumbleweedlabs.outpost",
        policy = PeriodicWorkPolicyChoice.KEEP,
        requiresCharging = false,
        trigger = OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
      ),
      backend.enqueuedSpecs[0],
    )
    assertEquals(
      PeriodicWorkSpec(
        uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PROCESSING_WORK_NAME,
        repeatIntervalMinutes = 15L,
        requiresConnectedNetwork = true,
        appScopeKey = "com.tumbleweedlabs.outpost",
        policy = PeriodicWorkPolicyChoice.KEEP,
        requiresCharging = true,
        trigger = OutpostBackgroundRefreshConstants.TRIGGER_PROCESSING,
      ),
      backend.enqueuedSpecs[1],
    )
    assertEquals(
      listOf(OutpostBackgroundRefreshConstants.LEGACY_EXPO_BACKGROUND_WORK_NAME),
      backend.cancelledWorkNames,
    )
  }

  @Test
  fun defaultsProcessingWorkTo60MinutesChargingOnlyAndUpdatesIndependentlyWhenConfigChanges() {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)

    // Initial registration: daytime 15m (no charging) + processing 60m (charging-only), both KEEP.
    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 15L)
    // Cold restore / duplicate registration with identical config: both stay KEEP.
    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 15L, 60L, true)
    // Change daytime interval only: daytime uses UPDATE, processing stays KEEP.
    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 30L, 60L, true)
    // Change processing interval only: daytime stays KEEP, processing uses UPDATE.
    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 30L, 120L, true)

    assertEquals(8, backend.enqueuedSpecs.size)

    // Registration 1
    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[0].policy)
    assertEquals(15L, backend.enqueuedSpecs[0].repeatIntervalMinutes)
    assertFalse(backend.enqueuedSpecs[0].requiresCharging)
    assertEquals(OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC, backend.enqueuedSpecs[0].trigger)

    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[1].policy)
    assertEquals(60L, backend.enqueuedSpecs[1].repeatIntervalMinutes)
    assertTrue(backend.enqueuedSpecs[1].requiresCharging)
    assertEquals(OutpostBackgroundRefreshConstants.TRIGGER_PROCESSING, backend.enqueuedSpecs[1].trigger)

    // Registration 2 (unchanged)
    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[2].policy)
    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[3].policy)

    // Registration 3 (daytime interval changed 15 -> 30)
    assertEquals(PeriodicWorkPolicyChoice.UPDATE, backend.enqueuedSpecs[4].policy)
    assertEquals(30L, backend.enqueuedSpecs[4].repeatIntervalMinutes)
    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[5].policy)
    assertEquals(60L, backend.enqueuedSpecs[5].repeatIntervalMinutes)

    // Registration 4 (processing interval changed 60 -> 120)
    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[6].policy)
    assertEquals(30L, backend.enqueuedSpecs[6].repeatIntervalMinutes)
    assertEquals(PeriodicWorkPolicyChoice.UPDATE, backend.enqueuedSpecs[7].policy)
    assertEquals(120L, backend.enqueuedSpecs[7].repeatIntervalMinutes)
  }

  @Test
  fun cancelsBothPeriodicAndProcessingWorkWhenLastTaskUnregisters() {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)

    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 15L)
    assertTrue(core.hasRegisteredTasks())

    core.onTaskUnregistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send")
    assertFalse(core.hasRegisteredTasks())
    assertTrue(
      backend.cancelledWorkNames.contains(
        OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
      ),
    )
    assertTrue(
      backend.cancelledWorkNames.contains(
        OutpostBackgroundRefreshConstants.UNIQUE_PROCESSING_WORK_NAME,
      ),
    )
  }

  @Test
  fun coldWakeExecutesRegisteredTasksWithForwardedTriggerEvenWhenInMemoryRegistryIsEmpty() = runTest {
    val backend = FakePeriodicWorkBackend()
    val coldProcessCore = OutpostBackgroundRefreshSchedulerCore(backend)
    assertFalse(coldProcessCore.hasRegisteredTasks())

    val invoked = mutableListOf<Pair<String, String>>()
    val runner = object : BackgroundTaskRunner {
      override suspend fun executeRegisteredTasks(
        appScopeKey: String,
        trigger: String,
      ): BackgroundTaskRunOutcome {
        invoked.add(appScopeKey to trigger)
        return BackgroundTaskRunOutcome.CompletedSuccess
      }
    }

    val periodicOutcome = coldProcessCore.runWorker(
      appScopeKey = "com.tumbleweedlabs.outpost",
      runAttemptCount = 0,
      runner = runner,
      trigger = OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
    )
    val processingOutcome = coldProcessCore.runWorker(
      appScopeKey = "com.tumbleweedlabs.outpost",
      runAttemptCount = 0,
      runner = runner,
      trigger = OutpostBackgroundRefreshConstants.TRIGGER_PROCESSING,
    )

    assertEquals(WorkerExecutionOutcome.SUCCESS, periodicOutcome)
    assertEquals(WorkerExecutionOutcome.SUCCESS, processingOutcome)
    assertEquals(
      listOf(
        "com.tumbleweedlabs.outpost" to "periodic",
        "com.tumbleweedlabs.outpost" to "processing",
      ),
      invoked,
    )
  }

  @Test
  fun survivesExceptionsWithBoundedRetryAndNeverKillsPeriodicSchedule() = runTest {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)
    val throwingRunner = object : BackgroundTaskRunner {
      override suspend fun executeRegisteredTasks(
        appScopeKey: String,
        trigger: String,
      ): BackgroundTaskRunOutcome {
        throw IllegalStateException("Headless bridge transient boot error")
      }
    }

    // Attempts 0 and 1 retry with exponential backoff.
    assertEquals(
      WorkerExecutionOutcome.RETRY,
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 0, runner = throwingRunner),
    )
    assertEquals(
      WorkerExecutionOutcome.RETRY,
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 1, runner = throwingRunner),
    )
    // Once retry cap is reached, returns SUCCESS so WorkManager advances cleanly to next period.
    assertEquals(
      WorkerExecutionOutcome.SUCCESS,
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 2, runner = throwingRunner),
    )
  }

  @Test
  fun rethrowsCoroutineCancellationWithoutSwallowing() = runTest {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)
    val cancellingRunner = object : BackgroundTaskRunner {
      override suspend fun executeRegisteredTasks(
        appScopeKey: String,
        trigger: String,
      ): BackgroundTaskRunOutcome {
        throw CancellationException("WorkManager stopped worker")
      }
    }

    var caughtCancellation = false
    try {
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 0, runner = cancellingRunner)
    } catch (_: CancellationException) {
      caughtCancellation = true
    }
    assertTrue(caughtCancellation)
  }

  @Test
  fun classifiesTaskManagerResponseMapAccurately() {
    assertEquals(
      BackgroundTaskRunOutcome.CompletedSuccess,
      OutpostBackgroundRefreshSchedulerCore.classifyTaskResponse(mapOf("result" to 1, "error" to null)),
    )
    assertTrue(
      OutpostBackgroundRefreshSchedulerCore.classifyTaskResponse(mapOf("result" to 2, "error" to null))
        is BackgroundTaskRunOutcome.CompletedFailed,
    )
    assertTrue(
      OutpostBackgroundRefreshSchedulerCore.classifyTaskResponse(
        mapOf("result" to null, "error" to mapOf("code" to "ERR_TASK_NOT_DELIVERED", "message" to "timeout")),
      ) is BackgroundTaskRunOutcome.CompletedFailed,
    )
  }

  @Test
  fun expirationEventBusForwardsScopedReferenceAlongsideTrigger() {
    val observed = mutableListOf<BackgroundRefreshExpirationEvent>()
    val listener: (BackgroundRefreshExpirationEvent) -> Unit = { observed.add(it) }
    OutpostBackgroundRefreshEventBus.addExpirationListener(listener)
    try {
      OutpostBackgroundRefreshEventBus.emitExpired("push_new_mail", "prf_scoped_123")
      OutpostBackgroundRefreshEventBus.emitExpired("periodic")
    } finally {
      OutpostBackgroundRefreshEventBus.removeExpirationListener(listener)
    }
    assertEquals(
      listOf(
        BackgroundRefreshExpirationEvent(trigger = "push_new_mail", reference = "prf_scoped_123"),
        BackgroundRefreshExpirationEvent(trigger = "periodic", reference = null),
      ),
      observed,
    )
  }
}
