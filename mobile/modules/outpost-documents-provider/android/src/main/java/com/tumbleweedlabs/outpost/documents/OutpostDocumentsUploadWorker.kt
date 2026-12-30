package com.tumbleweedlabs.outpost.documents

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * Background WorkManager worker that uploads durably staged `OutpostDocumentsProvider`
 * file edits (`<noBackupFilesDir>/outpost-documents-provider/pending-writes/`) via
 * direct upload (`<= 5 MiB`) or `outpost-tus` (`> 5 MiB`, `TransferProcess.FILE_PROVIDER`),
 * completely independently of the Outpost main app lifecycle.
 */
class OutpostDocumentsUploadWorker(
  context: Context,
  params: WorkerParameters
) : Worker(context, params) {
  override fun doWork(): Result {
    val service = OutpostDocumentsProviderRuntime.get(applicationContext)
    val drain = service.processPendingQueue()
    val isDeferredRetry = inputData.getBoolean(EXTRA_DEFERRED_RETRY, false)
    return when (decideWorkerAction(drain, isDeferredRetry)) {
      WorkerAction.FAIL -> Result.failure()
      WorkerAction.RETRY -> Result.retry()
      WorkerAction.SCHEDULE_DEFERRED_AND_SUCCEED -> {
        WorkManagerDocumentsWriteScheduler(applicationContext).scheduleDeferredRetry()
        Result.success()
      }
      WorkerAction.SUCCEED -> Result.success()
    }
  }

  internal enum class WorkerAction {
    FAIL,
    RETRY,
    SCHEDULE_DEFERRED_AND_SUCCEED,
    SUCCEED
  }

  companion object {
    const val EXTRA_WRITE_ID = "outpost_documents_write_id"
    const val EXTRA_DEFERRED_RETRY = "outpost_documents_deferred_retry"

    internal fun decideWorkerAction(
      drain: PendingQueueDrainResult,
      isDeferredRetry: Boolean
    ): WorkerAction = when {
      drain.unauthenticated -> WorkerAction.FAIL
      drain.shouldRetry -> WorkerAction.RETRY
      drain.terminalSkippedMutationIds.isNotEmpty() ->
        if (isDeferredRetry) WorkerAction.RETRY else WorkerAction.SCHEDULE_DEFERRED_AND_SUCCEED
      else -> WorkerAction.SUCCEED
    }
  }
}
