package com.tumbleweedlabs.outpost.documents

import android.content.Context
import android.provider.DocumentsContract
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.tumbleweedlabs.outpost.tus.OutpostTransferManager
import com.tumbleweedlabs.outpost.tus.RunOutcome
import com.tumbleweedlabs.outpost.tus.TransferErrorInfo
import com.tumbleweedlabs.outpost.tus.TransferHttp
import com.tumbleweedlabs.outpost.tus.TransferProcess
import com.tumbleweedlabs.outpost.tus.TransferState
import com.tumbleweedlabs.outpost.tus.UploadRequest
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Abstraction for notifying Android `ContentResolver` about root or folder changes.
 */
interface DocumentsChangeNotifier {
  fun notifyRootsChanged()
  fun notifyChildDocumentsChanged(parentDocumentId: String)
}

class AndroidDocumentsChangeNotifier(
  private val context: Context
) : DocumentsChangeNotifier {
  private val appContext = context.applicationContext
  private val authority: String = "${appContext.packageName}.documents"

  override fun notifyRootsChanged() {
    val rootsUri = DocumentsContract.buildRootsUri(authority)
    appContext.contentResolver.notifyChange(rootsUri, null)
  }

  override fun notifyChildDocumentsChanged(parentDocumentId: String) {
    val childUri = DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId)
    appContext.contentResolver.notifyChange(childUri, null)
  }
}

/**
 * Schedules durable background uploads via WorkManager after `ParcelFileDescriptor.OnCloseListener`
 * fires, so edits finish reliably even if the Outpost main app is closed or offline.
 */
interface DocumentsWriteScheduler {
  fun enqueueUpload(writeId: String)
  fun cancelAll()
}

class WorkManagerDocumentsWriteScheduler(
  private val context: Context
) : DocumentsWriteScheduler {
  private val appContext = context.applicationContext

  override fun enqueueUpload(writeId: String) {
    val constraints = Constraints.Builder()
      .setRequiredNetworkType(NetworkType.CONNECTED)
      .build()
    val input = Data.Builder()
      .putString(OutpostDocumentsUploadWorker.EXTRA_WRITE_ID, writeId)
      .build()
    val request = OneTimeWorkRequestBuilder<OutpostDocumentsUploadWorker>()
      .setConstraints(constraints)
      .setInputData(input)
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
      .addTag(WORK_TAG)
      .build()

    WorkManager.getInstance(appContext).enqueueUniqueWork(
      QUEUE_UNIQUE_WORK_NAME,
      ExistingWorkPolicy.APPEND_OR_REPLACE,
      request
    )
  }

  /**
   * Schedules a non-blocking delayed retry on a separate unique work chain for mutations
   * that hit terminal-for-this-drain failures (e.g. temporary 403/422 or failed S3 jobs),
   * so retries on a rejected item never delay new Drive uploads on [QUEUE_UNIQUE_WORK_NAME].
   */
  fun scheduleDeferredRetry() {
    val constraints = Constraints.Builder()
      .setRequiredNetworkType(NetworkType.CONNECTED)
      .build()
    val input = Data.Builder()
      .putBoolean(OutpostDocumentsUploadWorker.EXTRA_DEFERRED_RETRY, true)
      .build()
    val request = OneTimeWorkRequestBuilder<OutpostDocumentsUploadWorker>()
      .setConstraints(constraints)
      .setInputData(input)
      .setInitialDelay(DEFERRED_RETRY_DELAY_MINUTES, TimeUnit.MINUTES)
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, DEFERRED_RETRY_DELAY_MINUTES, TimeUnit.MINUTES)
      .addTag(WORK_TAG)
      .build()

    WorkManager.getInstance(appContext).enqueueUniqueWork(
      DEFERRED_RETRY_UNIQUE_WORK_NAME,
      ExistingWorkPolicy.KEEP,
      request
    )
  }

  override fun cancelAll() {
    WorkManager.getInstance(appContext).cancelAllWorkByTag(WORK_TAG)
  }

  companion object {
    const val WORK_TAG = "outpost-documents-provider-upload"
    private const val QUEUE_UNIQUE_WORK_NAME = "outpost-documents-provider-queue"
    private const val DEFERRED_RETRY_UNIQUE_WORK_NAME = "outpost-documents-provider-deferred-retry"
    private const val DEFERRED_RETRY_DELAY_MINUTES = 5L
  }
}

/**
 * Large-file (`>5 MiB`) `tus` upload bridge into `outpost-tus` under
 * `TransferProcess.FILE_PROVIDER`.
 */
data class DocumentsTusUploadRequest(
  val transferId: String,
  val instanceUrl: String,
  val sourceFile: File,
  val fileName: String,
  val parentId: String?,
  val byteSize: Long,
  val collision: String?,
  val ifMatch: String?,
  val idempotencyKey: String,
  val protocolRevision: Int = DocumentsProviderConstants.DEFAULT_PROTOCOL_REVISION,
  val ownerProcess: TransferProcess = TransferProcess.FILE_PROVIDER
) {
  val sourceUri: String
    get() = "file://${sourceFile.absolutePath.let { if (it.startsWith("/")) it else "/$it" }}"
}

sealed class DocumentsTusUploadOutcome {
  data class Completed(val itemId: String?, val writeETag: String?) : DocumentsTusUploadOutcome()
  data class Conflict(val currentETag: String?) : DocumentsTusUploadOutcome()
  data class NameCollision(
    val existingName: String? = null,
    val remoteWriteETag: String? = null
  ) : DocumentsTusUploadOutcome()
  data class NotFound(val message: String) : DocumentsTusUploadOutcome()
  data class StorageJobConflict(val message: String) : DocumentsTusUploadOutcome()
  data class Offline(val message: String) : DocumentsTusUploadOutcome()
  object Unauthenticated : DocumentsTusUploadOutcome()
  data class Failed(val message: String) : DocumentsTusUploadOutcome()
}

/**
 * Production HTTP status + RFC 9457 error-code mapper for `tus` uploads (`POST /api/v1/uploads`
 * and chunk `PATCH`), routing raw HTTP error bodies through [TransferHttp.errorInfo] so
 * [OutpostTusDocumentsUploader] and pure-JVM contract tests share the exact same mapper.
 */
object DocumentsTusOutcomeMapper {
  fun fromHttpError(
    statusCode: Int,
    body: ByteArray? = null,
    headers: Map<String, String> = emptyMap()
  ): DocumentsTusUploadOutcome {
    val bodyStr = body?.takeIf { it.isNotEmpty() }?.toString(Charsets.UTF_8)
    val etagHeader = headers.entries.firstOrNull { it.key.equals("ETag", ignoreCase = true) }?.value
    val info = TransferHttp.errorInfo(
      status = statusCode,
      body = bodyStr,
      fallbackCode = TransferHttp.UPLOAD_FAILED,
      etagHeader = etagHeader
    )
    return fromErrorInfo(info)
  }

  fun fromErrorInfo(info: TransferErrorInfo?): DocumentsTusUploadOutcome {
    if (info == null) {
      return fromStatusAndCode(message = "tus upload failed.")
    }
    return fromStatusAndCode(
      statusCode = info.httpStatus,
      code = info.code,
      message = info.message,
      existingName = info.existingName,
      remoteWriteETag = DocumentMetadataHelper.normalizedStrongETag(info.etag)
    )
  }

  fun fromStatusAndCode(
    statusCode: Int? = null,
    code: String? = null,
    message: String = "tus upload failed.",
    existingName: String? = null,
    remoteWriteETag: String? = null
  ): DocumentsTusUploadOutcome {
    val normalizedCode = code?.trim()?.lowercase().orEmpty()
    val effectiveMessage = message.ifBlank { "tus upload failed." }
    val isGenericOrEmpty = normalizedCode.isEmpty() || normalizedCode == TransferHttp.UPLOAD_FAILED
    return when {
      normalizedCode == "storage_job_conflict" ->
        DocumentsTusUploadOutcome.StorageJobConflict(effectiveMessage)
      normalizedCode == "tus_version_unsupported" ->
        DocumentsTusUploadOutcome.Failed(effectiveMessage)
      normalizedCode == "version_conflict" || normalizedCode == "precondition_failed" || normalizedCode == "http_412" ->
        DocumentsTusUploadOutcome.Conflict(currentETag = remoteWriteETag)
      normalizedCode == "already_exists" || normalizedCode == "name_conflict" || normalizedCode == "http_409" ->
        DocumentsTusUploadOutcome.NameCollision(existingName = existingName, remoteWriteETag = remoteWriteETag)
      normalizedCode == "unauthenticated" || normalizedCode == "unauthorized" ||
        normalizedCode == "http_401" || normalizedCode == "auth_unavailable" ->
        DocumentsTusUploadOutcome.Unauthenticated
      normalizedCode == "network_error" || normalizedCode == "http_408" || normalizedCode == "http_425" ||
        normalizedCode == "http_429" || normalizedCode == "http_500" || normalizedCode == "http_502" ||
        normalizedCode == "http_503" || normalizedCode == "http_504" || normalizedCode == "http_507" ->
        DocumentsTusUploadOutcome.Offline(effectiveMessage)
      statusCode == 401 -> DocumentsTusUploadOutcome.Unauthenticated
      statusCode == 409 && isGenericOrEmpty -> DocumentsTusUploadOutcome.NameCollision(
        existingName = existingName,
        remoteWriteETag = remoteWriteETag
      )
      statusCode == 412 && isGenericOrEmpty -> DocumentsTusUploadOutcome.Conflict(
        currentETag = remoteWriteETag
      )
      (statusCode == 404 || statusCode == 410) &&
        (isGenericOrEmpty || normalizedCode == "not_found" || normalizedCode == "parent_not_found" || normalizedCode == "upload_session_expired") ->
        DocumentsTusUploadOutcome.NotFound(effectiveMessage)
      statusCode == 408 || statusCode == 425 || statusCode == 429 ||
        (statusCode != null && statusCode in 500..599 && statusCode != 501) ->
        DocumentsTusUploadOutcome.Offline(effectiveMessage)
      else -> DocumentsTusUploadOutcome.Failed(effectiveMessage)
    }
  }
}

interface DocumentsTusUploader {
  fun uploadViaTus(request: DocumentsTusUploadRequest): DocumentsTusUploadOutcome
}

/**
 * Production `outpost-tus` uploader running in the `TransferProcess.FILE_PROVIDER`
 * partition. Works with the Outpost main app completely closed and surfaces active
 * transfers in the `FILE_PROVIDER` partition of `OutpostTransferManager`.
 */
class OutpostTusDocumentsUploader(
  private val context: Context
) : DocumentsTusUploader {
  override fun uploadViaTus(request: DocumentsTusUploadRequest): DocumentsTusUploadOutcome {
    val manager = OutpostTransferManager.get(context.applicationContext)
    val uploadRequest = UploadRequest(
      transferId = request.transferId,
      instanceUrl = request.instanceUrl,
      sourceUri = request.sourceUri,
      fileName = request.fileName,
      parentId = request.parentId,
      byteSize = request.byteSize,
      chunkSizeBytes = OutpostTransferManager.CHUNK_4_MIB,
      collision = request.collision,
      ifMatch = request.ifMatch,
      idempotencyKey = request.idempotencyKey,
      requiresUnmeteredNetwork = false,
      protocolRevision = request.protocolRevision,
      ownerProcess = request.ownerProcess
    )
    manager.startUpload(uploadRequest)
    val outcome = manager.runTransfer(
      transferId = request.transferId,
      systemStopped = { false },
      onProgress = { _, _ -> }
    )
    if (outcome == RunOutcome.RETRY) {
      return DocumentsTusUploadOutcome.Offline("Network interrupted during tus upload.")
    }
    val record = manager.coordinator.findPartition(request.transferId)?.second
      ?: return DocumentsTusUploadOutcome.Failed("Transfer record disappeared after run.")
    return when (record.state) {
      TransferState.COMPLETED -> DocumentsTusUploadOutcome.Completed(
        itemId = record.itemId,
        writeETag = DocumentMetadataHelper.normalizedStrongETag(record.etag)
      )
      TransferState.FAILED -> DocumentsTusOutcomeMapper.fromErrorInfo(record.error)
      TransferState.CANCELLED -> DocumentsTusUploadOutcome.Unauthenticated
      else -> DocumentsTusUploadOutcome.Offline("Transfer did not complete yet.")
    }
  }
}
