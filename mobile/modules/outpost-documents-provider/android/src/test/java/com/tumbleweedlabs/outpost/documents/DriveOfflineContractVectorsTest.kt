package com.tumbleweedlabs.outpost.documents

import com.tumbleweedlabs.outpost.authstore.AuthCredentialRecord
import com.tumbleweedlabs.outpost.authstore.AuthHttpClient
import com.tumbleweedlabs.outpost.authstore.AuthHttpResponse
import com.tumbleweedlabs.outpost.authstore.CredentialReadResult
import com.tumbleweedlabs.outpost.authstore.CredentialStorage
import com.tumbleweedlabs.outpost.authstore.FileInstallMarkerStorage
import com.tumbleweedlabs.outpost.authstore.FileSharedMetadataStorage
import com.tumbleweedlabs.outpost.authstore.FileSignInMarkerStorage
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.SharedCapabilitiesMetadata
import com.tumbleweedlabs.outpost.tus.TransferHttp
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URLDecoder
import java.net.UnknownHostException
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Shared Offline Drive JSON Contract Test Vector conformance adapter for Android Kotlin
 * (`outpost-documents-provider`, Ticket #1617 / Spec #1597).
 *
 * Auto-discovers every vector JSON file in `testdata/drive-offline-contract/vectors/` in
 * lexicographical order via `outpost.driveOfflineContractDir` (with upward-walk IDE
 * fallback), asserts the catalog is non-empty, fails on unknown tiers, routes scripted
 * `tus` upload responses through production [DocumentsTusOutcomeMapper], and executes
 * 100% of `core_replay` and `mobile_capability_gate` vectors with zero per-vector skips
 * and zero wall-clock sleeps.
 */
@RunWith(Parameterized::class)
class DriveOfflineContractVectorsTest(
  private val vectorId: String,
  private val vectorFile: File
) {
  companion object {
    private const val DEFAULT_NOW_RFC3339 = "2026-12-01T12:00:00Z"
    private const val DEFAULT_MAX_DRAIN_PASSES = 16
    private const val CONTRACT_INSTANCE_URL = "https://outpost.example.com"
    private const val CONTRACT_USER_ID = "usr_contract_test"

    private val KNOWN_TIERS = setOf(
      "core_replay",
      "tus_wire",
      "conflict_resolution",
      "mobile_capability_gate"
    )
    private val KOTLIN_TIERS = setOf(
      "core_replay",
      "mobile_capability_gate"
    )
    private val DEFAULT_CAPABILITIES = listOf(
      DocumentsProviderConstants.DRIVE_WRITE_ETAG_CAPABILITY,
      DocumentsProviderConstants.DRIVE_MUTATION_PRECONDITIONS_CAPABILITY,
      "drive_content_sha256",
      "drive_device_attribution"
    )

    @JvmStatic
    @Parameterized.Parameters(name = "{0}")
    fun discoverVectors(): Collection<Array<Any>> {
      val contractDir = resolveContractDir()
      val vectorsDir = File(contractDir, "vectors")
      assertTrue(
        "Expected drive-offline-contract vectors directory at ${vectorsDir.absolutePath}",
        vectorsDir.isDirectory
      )
      val vectorFiles = vectorsDir.listFiles { f -> f.isFile && f.name.endsWith(".json") }
        ?.sortedBy { it.name }
        ?: emptyList()
      assertTrue(
        "drive-offline-contract vectors catalog at ${vectorsDir.absolutePath} must not be empty",
        vectorFiles.isNotEmpty()
      )

      val seenIds = mutableSetOf<String>()
      val selected = mutableListOf<Array<Any>>()
      for (file in vectorFiles) {
        val root = JSONObject(file.readText(Charsets.UTF_8))
        val meta = root.getJSONObject("metadata")
        val id = meta.getString("id")
        val tier = meta.getString("tier")
        assertEquals(
          "Vector metadata.id must match filename stem for ${file.name}",
          file.nameWithoutExtension,
          id
        )
        assertTrue("Duplicate vector id '$id'", seenIds.add(id))
        assertTrue(
          "Unknown tier '$tier' in vector '${file.name}'; known tiers: $KNOWN_TIERS",
          tier in KNOWN_TIERS
        )
        if (tier in KOTLIN_TIERS) {
          selected.add(arrayOf(id, file))
        }
      }
      assertTrue("Expected at least one Kotlin-tier vector to execute", selected.isNotEmpty())
      return selected
    }

    private fun resolveContractDir(): File {
      val prop = System.getProperty("outpost.driveOfflineContractDir")?.trim()
      if (!prop.isNullOrEmpty()) {
        val configured = File(prop).canonicalFile
        assertTrue(
          "Configured outpost.driveOfflineContractDir does not exist: ${configured.absolutePath}",
          configured.isDirectory
        )
        return configured
      }
      var cursor: File? = File(System.getProperty("user.dir") ?: ".").canonicalFile
      while (cursor != null) {
        val candidate = File(cursor, "testdata/drive-offline-contract")
        if (File(candidate, "vectors").isDirectory) {
          return candidate
        }
        cursor = cursor.parentFile
      }
      fail(
        "Could not locate testdata/drive-offline-contract via system property " +
          "'outpost.driveOfflineContractDir' or upward walk from ${System.getProperty("user.dir")}"
      )
      throw IllegalStateException("Unreachable")
    }
  }

  @Test
  fun executeContractVector() {
    val root = JSONObject(vectorFile.readText(Charsets.UTF_8))
    val tempDir = Files.createTempDirectory("outpost-kotlin-contract-$vectorId-").toFile()
    try {
      ContractVectorRunner(vectorId, root, tempDir).run()
    } finally {
      tempDir.deleteRecursively()
    }
  }

  // MARK: - Runner

  private class ContractVectorRunner(
    private val vectorId: String,
    private val root: JSONObject,
    private val tempDir: File
  ) {
    private val metadata = root.getJSONObject("metadata")
    private val initialState = root.getJSONObject("initial_state")
    private val scriptedServerJson = root.getJSONObject("scripted_server")
    private val expectedRoot = root.getJSONObject("expected")

    private val bindings: Map<String, String> = parseStringMap(scriptedServerJson.optJSONObject("bindings"))
    private val nowIso = metadata.optString("now", "").takeIf { it.isNotBlank() } ?: DEFAULT_NOW_RFC3339
    private val clockMs = AtomicLong(
      OutpostAuthStoreCore.parseIso8601UtcMillis(nowIso)
        ?: error("Invalid metadata.now '$nowIso' in $vectorId")
    )

    private val logicalToNativeId = linkedMapOf<String, String>()
    private val nativeToLogicalId = linkedMapOf<String, String>()
    private val changeTrackers = linkedMapOf<String, TrackedChange>()
    private val cancelledMutationIds = mutableSetOf<String>()
    private val confirmedShareHoldItemIds = mutableSetOf<String>()
    private val cancelledShareHoldItemIds = mutableSetOf<String>()
    private var totalDrainCompleted: Int = 0
    private var instanceReachable: Boolean = true

    private lateinit var authStore: OutpostAuthStoreCore
    private lateinit var stateStore: DocumentsProviderStateStore
    private lateinit var handoffStore: DocumentsConflictHandoffStore
    private lateinit var server: ScriptedContractServer
    private lateinit var service: DocumentsProviderService

    fun run() {
      val initialCaps = if (metadata.has("capabilities") && !metadata.isNull("capabilities")) {
        jsonStringList(metadata.getJSONArray("capabilities"))
      } else {
        DEFAULT_CAPABILITIES
      }
      val uploadLimits = metadata.optJSONObject("upload_limits")
      val simpleUploadMaxBytes = uploadLimits?.optLong("simple_upload_max_bytes", -1L)
        ?.takeIf { it > 0L }
        ?: DocumentsProviderConstants.SIMPLE_UPLOAD_THRESHOLD_BYTES
      val deviceName = metadata.optString("device_name", "").takeIf { it.isNotBlank() } ?: "Android Pixel"

      authStore = buildAuthStore(initialCaps)
      stateStore = DocumentsProviderStateStore(File(tempDir, "provider-state"))
      handoffStore = DocumentsConflictHandoffStore(File(tempDir, "conflict-handoff"))
      server = ScriptedContractServer(
        vectorId = vectorId,
        scriptedServerJson = scriptedServerJson,
        initialStateJson = initialState,
        bindings = bindings
      )

      var idCounter = 0L
      service = DocumentsProviderService(
        authStore = authStore,
        httpClient = server,
        stateStore = stateStore,
        changeNotifier = NoopChangeNotifier(),
        writeScheduler = NoopWriteScheduler(),
        tusUploader = server.tusUploader,
        authBridge = DocumentsAuthBridge(authStore, clock = { clockMs.get() }),
        conflictHandoffStore = handoffStore,
        localDeviceName = { deviceName },
        simpleUploadThresholdBytes = simpleUploadMaxBytes,
        jobPollMaxDurationMs = 20_000L,
        jobPollScheduleMs = longArrayOf(250L, 500L, 1_000L),
        clock = { clockMs.get() },
        sleep = { ms -> clockMs.addAndGet(ms) },
        generateId = {
          idCounter += 1L
          UUID.nameUUIDFromBytes("$vectorId-gen-$idCounter".toByteArray(Charsets.UTF_8)).toString().lowercase()
        }
      )

      seedInitialState()

      val actionsArray = root.optJSONArray("actions")
      if (actionsArray == null || actionsArray.length() == 0) {
        drainUntilQuiescent(DEFAULT_MAX_DRAIN_PASSES)
      } else {
        for (i in 0 until actionsArray.length()) {
          val action = actionsArray.getJSONObject(i)
          executeAction(action)
        }
      }

      server.assertJobMinLookups()
      assertExpectedOutcome(expectedRoot, phaseLabel = "final")
    }

    private fun buildAuthStore(capabilities: List<String>): OutpostAuthStoreCore {
      val authRoot = File(tempDir, "auth-store")
      val authDir = File(authRoot, "outpost-auth")
      val metaDir = File(authRoot, FileSharedMetadataStorage.DIRECTORY_NAME)
      var refreshSeq = 0
      // Separate token-refresh AuthHttpClient simulates a healthy non-revoked refresh
      // without issuing unstubbed HTTP requests against the scripted Drive server (V13).
      val refreshClient = object : AuthHttpClient {
        override fun postForm(
          url: String,
          headers: Map<String, String>,
          formFields: List<Pair<String, String>>
        ): AuthHttpResponse {
          refreshSeq += 1
          return AuthHttpResponse(
            statusCode = 200,
            body = """{"access_token":"at_contract_refreshed_$refreshSeq","refresh_token":"rt_contract_$refreshSeq","expires_in":3600}"""
          )
        }
      }
      val store = OutpostAuthStoreCore(
        credentialStorage = InMemoryCredStorage(),
        signInMarkerStorage = FileSignInMarkerStorage(authDir),
        installMarkerStorage = FileInstallMarkerStorage(authDir),
        sharedMetadataStorage = FileSharedMetadataStorage(storageDir = metaDir),
        httpClient = refreshClient,
        clock = { clockMs.get() }
      )
      store.saveCredentials(
        AuthCredentialRecord(
          instanceUrl = CONTRACT_INSTANCE_URL,
          clientId = "outpost-mobile",
          familyId = "oaf_contract",
          refreshToken = "rt_contract_initial",
          accessToken = "at_contract_initial",
          accessExpiresAt = "2027-12-01T12:00:00.000Z"
        ),
        userId = CONTRACT_USER_ID
      )
      setCapabilities(store, capabilities)
      return store
    }

    private fun setCapabilities(store: OutpostAuthStoreCore, capabilities: List<String>) {
      store.setSharedCapabilities(
        SharedCapabilitiesMetadata(
          instanceUrl = CONTRACT_INSTANCE_URL,
          capabilities = capabilities,
          serverVersion = "1.1.0",
          updatedAt = nowIso
        )
      )
    }

    private fun seedInitialState() {
      val remoteItemsById = linkedMapOf<String, DriveDocumentItem>()
      val remoteArr = initialState.optJSONArray("remote_items")
      if (remoteArr != null) {
        for (i in 0 until remoteArr.length()) {
          val obj = remoteArr.getJSONObject(i)
          val item = DriveDocumentItem.fromJson(obj)
            ?: error("Failed to parse initial remote_item #$i in $vectorId")
          remoteItemsById[item.id] = item
          stateStore.upsertItem(item)
          if (!item.writeETag.isNullOrBlank()) {
            stateStore.saveWriteETag(item.id, item.writeETag)
          }
        }
      }

      val stagedFiles = linkedMapOf<String, StagedFileData>()
      val stagedArr = initialState.optJSONArray("staged_files")
      if (stagedArr != null) {
        for (i in 0 until stagedArr.length()) {
          val obj = stagedArr.getJSONObject(i)
          val ref = obj.getString("ref")
          val bytes = when {
            obj.has("content_utf8") && !obj.isNull("content_utf8") ->
              obj.getString("content_utf8").toByteArray(Charsets.UTF_8)
            obj.has("content_base64") && !obj.isNull("content_base64") ->
              Base64.getDecoder().decode(obj.getString("content_base64"))
            else -> error("staged_file '$ref' missing content_utf8/content_base64 in $vectorId")
          }
          val mime = obj.optString("mime_type", "").takeIf { it.isNotBlank() && it != "null" }
          stagedFiles[ref] = StagedFileData(bytes = bytes, mimeType = mime)
        }
      }

      val pendingArr = initialState.getJSONArray("pending_changes")
      // First pass: assign native pending IDs for any tmp_* creators so folder vs file prefixes match.
      val folderLogicalIds = mutableSetOf<String>()
      for (i in 0 until pendingArr.length()) {
        val obj = pendingArr.getJSONObject(i)
        val op = obj.getString("op")
        val itemId = obj.getString("item_id")
        if (op == "create_folder" && itemId.startsWith("tmp_")) {
          folderLogicalIds.add(itemId)
          registerLogicalId(itemId, isFolder = true)
        } else if (itemId.startsWith("tmp_")) {
          registerLogicalId(itemId, isFolder = false)
        }
      }

      for (i in 0 until pendingArr.length()) {
        val obj = pendingArr.getJSONObject(i)
        val changeId = obj.getString("id")
        val op = obj.getString("op")
        val logicalItemId = obj.getString("item_id")
        val logicalParentId = obj.optNullableString("parent_id")
        val logicalDestParentId = obj.optNullableString("destination_parent_id")
        val nativeItemId = toNativeId(logicalItemId)
        val nativeParentId = logicalParentId?.let { toNativeId(it) }
        val nativeDestParentId = logicalDestParentId?.let { toNativeId(it) }

        val kind = when (op) {
          "create_folder" -> DocumentMutationKind.FOLDER_CREATE
          "create_file" -> DocumentMutationKind.FILE_CREATE
          "edit_file" -> DocumentMutationKind.FILE_EDIT
          "rename" -> DocumentMutationKind.ITEM_RENAME
          "move" -> DocumentMutationKind.ITEM_MOVE
          "trash" -> DocumentMutationKind.ITEM_TRASH
          else -> error("Unsupported pending_change op '$op' in $vectorId")
        }

        val remoteItem = remoteItemsById[logicalItemId]
        val isFolder = op == "create_folder" ||
          logicalItemId in folderLogicalIds ||
          remoteItem?.isFolder == true
        val itemKind = if (isFolder) "folder" else "file"

        val stagedRef = obj.optNullableString("staged_file_ref")
        val stagedData = stagedRef?.let {
          stagedFiles[it] ?: error("Missing staged_file_ref '$it' in $vectorId")
        }

        val mutationId = changeId
        var byteSize = 0L
        var sha256Hex = ""
        if (stagedData != null) {
          val payloadFile = stateStore.stagedWritePayloadFile(mutationId)
          payloadFile.parentFile?.mkdirs()
          payloadFile.writeBytes(stagedData.bytes)
          byteSize = stagedData.bytes.size.toLong()
          sha256Hex = DocumentsByteComparator.sha256Hex(payloadFile)
        }

        val fileName = obj.optNullableString("name")
          ?: remoteItem?.name
          ?: logicalItemId
        val previousName = obj.optNullableString("previous_name")
          ?: remoteItem?.name
        val baseWriteETag = DocumentMetadataHelper.normalizedStrongETag(
          obj.optNullableString("base_write_etag") ?: remoteItem?.writeETag
        )
        val baseContentSha256 = (obj.optNullableString("base_content_sha256") ?: remoteItem?.contentSha256)
          ?.trim()?.lowercase()
        val idempotencyKey = obj.optNullableString("idempotency_key")
          ?: UUID.nameUUIDFromBytes("$vectorId-init-idem-$changeId".toByteArray(Charsets.UTF_8)).toString().lowercase()
        val shareLinkConfirmed = obj.optBoolean("share_link_confirmed", false)
        val existingJobId = obj.optNullableString("existing_job_id")

        val mutation = PendingDocumentMutation(
          mutationId = mutationId,
          sequence = (i + 1).toLong(),
          kind = kind,
          status = PendingMutationStatus.PENDING,
          documentId = nativeItemId,
          itemKind = itemKind,
          parentId = nativeParentId,
          sourceParentId = if (kind == DocumentMutationKind.ITEM_MOVE) nativeParentId else null,
          targetParentId = if (kind == DocumentMutationKind.ITEM_MOVE) nativeDestParentId else null,
          fileName = fileName,
          previousName = previousName,
          mimeType = stagedData?.mimeType ?: remoteItem?.mimeType,
          baseWriteETag = baseWriteETag,
          baseContentSha256 = baseContentSha256,
          byteSize = byteSize,
          sha256Hex = sha256Hex,
          idempotencyKey = idempotencyKey,
          instanceUrl = CONTRACT_INSTANCE_URL,
          userId = CONTRACT_USER_ID,
          createdAtMs = clockMs.get() + i,
          confirmedActiveShareCount = if (shareLinkConfirmed) Int.MAX_VALUE else 0,
          pendingJobId = existingJobId
        )
        stateStore.savePendingMutation(mutation)

        changeTrackers[changeId] = TrackedChange(
          changeId = changeId,
          mutationId = mutationId,
          op = op,
          logicalItemId = logicalItemId,
          nativeItemId = nativeItemId,
          logicalParentId = logicalParentId,
          logicalDestParentId = logicalDestParentId,
          initialIdempotencyKey = idempotencyKey
        )
      }
    }

    private fun registerLogicalId(logicalId: String, isFolder: Boolean): String {
      logicalToNativeId[logicalId]?.let { return it }
      val nativeId = if (isFolder) {
        "${DocumentsProviderConstants.PENDING_FOLDER_PREFIX}$logicalId"
      } else {
        "${DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX}$logicalId"
      }
      logicalToNativeId[logicalId] = nativeId
      nativeToLogicalId[nativeId] = logicalId
      return nativeId
    }

    private fun toNativeId(id: String): String {
      if (!id.startsWith("tmp_")) return id
      return logicalToNativeId[id] ?: registerLogicalId(id, isFolder = false)
    }

    private fun executeAction(action: JSONObject) {
      when (val type = action.getString("type")) {
        "drain_until_quiescent" -> {
          val maxPasses = action.optInt("max_passes", DEFAULT_MAX_DRAIN_PASSES).coerceAtLeast(1)
          drainUntilQuiescent(maxPasses)
          action.optJSONObject("expect")?.let { intermediate ->
            assertExpectedOutcome(intermediate, phaseLabel = "intermediate drain")
          }
        }
        "confirm_share_link_hold" -> {
          val logicalId = action.getString("item_id")
          val nativeId = toNativeId(logicalId)
          val hold = service.listHeldTrashShareHolds().firstOrNull {
            it.documentId == nativeId || stateStore.resolveIdOrOriginal(it.documentId) == nativeId
          } ?: error("[$vectorId] No held share link found for item '$logicalId'")
          assertTrue(
            "[$vectorId] Failed to confirm share link hold for '$logicalId'",
            service.confirmPendingTrashShareHold(hold.mutationId)
          )
          confirmedShareHoldItemIds.add(logicalId)
        }
        "cancel_share_link_hold" -> {
          val logicalId = action.getString("item_id")
          val nativeId = toNativeId(logicalId)
          val hold = service.listHeldTrashShareHolds().firstOrNull {
            it.documentId == nativeId || stateStore.resolveIdOrOriginal(it.documentId) == nativeId
          } ?: error("[$vectorId] No held share link found for item '$logicalId'")
          assertTrue(
            "[$vectorId] Failed to cancel share link hold for '$logicalId'",
            service.cancelPendingTrashShareHold(hold.mutationId)
          )
          cancelledMutationIds.add(hold.mutationId)
          cancelledShareHoldItemIds.add(logicalId)
        }
        "upgrade_capabilities" -> {
          val caps = jsonStringList(action.getJSONArray("capabilities"))
          setCapabilities(authStore, caps)
        }
        else -> error("[$vectorId] Unsupported action type '$type' in Kotlin tier")
      }
    }

    private fun drainUntilQuiescent(maxPasses: Int) {
      val terminalForDrain = mutableSetOf<String>()
      var pass = 0
      var reachedStop = false
      while (pass < maxPasses) {
        pass += 1
        val reqBefore = server.recordedRequests.size
        val sigBefore = observableSignature()
        val drain = service.processPendingQueue(skipMutationIds = terminalForDrain)
        terminalForDrain.addAll(drain.terminalSkippedMutationIds)

        assertEquals(
          "[$vectorId] Unexpected silent discard during drain pass #$pass",
          0,
          drain.discarded
        )
        assertFalse(
          "[$vectorId] Unexpected terminal unauthenticated wipe during drain pass #$pass",
          drain.unauthenticated
        )
        totalDrainCompleted += drain.succeeded + drain.matchedRemote

        if (drain.retryOffline > 0) {
          instanceReachable = false
          reachedStop = true
          break
        }

        val reqAfter = server.recordedRequests.size
        val sigAfter = observableSignature()
        val changed = reqAfter > reqBefore || sigAfter != sigBefore
        val shouldContinue = drain.hasImmediateRetrySkipped ||
          drain.s3JobsRunning > 0 ||
          (changed && (drain.succeeded > 0 || drain.matchedRemote > 0))
        if (!shouldContinue) {
          reachedStop = true
          break
        }
      }
      assertTrue(
        "[$vectorId] drain_until_quiescent exceeded max_passes=$maxPasses without reaching quiescence",
        reachedStop
      )
    }

    private fun observableSignature(): String {
      val pendingSig = stateStore.listPendingMutations().joinToString("|") {
        "${it.mutationId}:${it.status}:${it.pendingJobId}:${it.jobMissingRetries}:${it.idempotencyKey}"
      }
      val conflictSig = handoffStore.listConflictFiles().joinToString("|") { it.name }
      return "$pendingSig##$conflictSig"
    }

    // MARK: - Assertions

    private fun assertExpectedOutcome(expected: JSONObject, phaseLabel: String) {
      val ctx = "[$vectorId / $phaseLabel]"
      val conflictsById = loadConflictEnvelopes()

      // 1. request_order
      expected.optJSONArray("request_order")?.let { arr ->
        for (i in 0 until arr.length()) {
          val edge = arr.getJSONObject(i)
          val beforeId = edge.getString("before")
          val beforeOcc = edge.optInt("before_occurrence", 1)
          val afterId = edge.getString("after")
          val afterOcc = edge.optInt("after_occurrence", 1)
          val beforeReq = server.findRecordedForStub(beforeId, beforeOcc)
            ?: fail("$ctx request_order missing before stub '$beforeId' occurrence #$beforeOcc").let { throw AssertionError() }
          val afterReq = server.findRecordedForStub(afterId, afterOcc)
            ?: fail("$ctx request_order missing after stub '$afterId' occurrence #$afterOcc").let { throw AssertionError() }
          assertTrue(
            "$ctx expected '$beforeId'#$beforeOcc (idx=${beforeReq.orderIdx}) before '$afterId'#$afterOcc (idx=${afterReq.orderIdx})",
            beforeReq.orderIdx < afterReq.orderIdx
          )
        }
      }

      // 2. must_call
      expected.optJSONArray("must_call")?.let { arr ->
        for (i in 0 until arr.length()) {
          val exp = arr.getJSONObject(i)
          val stubId = exp.getString("stub_id")
          val actual = server.matchCount(stubId)
          if (exp.has("calls") && !exp.isNull("calls")) {
            assertEquals("$ctx must_call exact count for '$stubId'", exp.getInt("calls"), actual)
          }
          if (exp.has("min_calls") && !exp.isNull("min_calls")) {
            val min = exp.getInt("min_calls")
            assertTrue("$ctx must_call min_calls for '$stubId': expected >= $min, got $actual", actual >= min)
          }
          if (exp.has("max_calls") && !exp.isNull("max_calls")) {
            val max = exp.getInt("max_calls")
            assertTrue("$ctx must_call max_calls for '$stubId': expected <= $max, got $actual", actual <= max)
          }
        }
      }

      // 3. must_not_call
      expected.optJSONArray("must_not_call")?.let { arr ->
        for (i in 0 until arr.length()) {
          val forbidden = arr.getJSONObject(i)
          val method = forbidden.getString("method").uppercase()
          val path = expandTemplate(forbidden.getString("path"), bindings)
          val hit = server.recordedRequests.firstOrNull {
            it.method.equals(method, ignoreCase = true) && it.path == path
          }
          assertNull("$ctx must_not_call violated: $method $path was called (idx=${hit?.orderIdx})", hit)
        }
      }

      // 4. header_invariants
      expected.optJSONArray("header_invariants")?.let { arr ->
        for (i in 0 until arr.length()) {
          val inv = arr.getJSONObject(i)
          when (val kind = inv.getString("kind")) {
            "header_equals" -> {
              val req = requireStubOccurrence(ctx, inv.getString("stub_id"), inv.optInt("occurrence", 1))
              val header = inv.getString("header")
              val expectedVal = expandTemplate(inv.getString("value"), bindings)
              assertEquals(
                "$ctx header_equals '$header' on '${inv.getString("stub_id")}'",
                expectedVal,
                req.headerValue(header)
              )
            }
            "header_present" -> {
              val req = requireStubOccurrence(ctx, inv.getString("stub_id"), inv.optInt("occurrence", 1))
              val header = inv.getString("header")
              assertFalse(
                "$ctx header_present '$header' missing on '${inv.getString("stub_id")}'",
                req.headerValue(header).isNullOrBlank()
              )
            }
            "header_absent" -> {
              val req = requireStubOccurrence(ctx, inv.getString("stub_id"), inv.optInt("occurrence", 1))
              val header = inv.getString("header")
              assertNull(
                "$ctx header_absent '$header' unexpectedly present on '${inv.getString("stub_id")}'",
                req.headerValue(header)
              )
            }
            "json_field_equals" -> {
              val req = requireStubOccurrence(ctx, inv.getString("stub_id"), inv.optInt("occurrence", 1))
              val jsonBody = JSONObject(req.body.toString(Charsets.UTF_8))
              val fieldPath = expandTemplate(inv.getString("path"), bindings)
              val actualVal = resolveJsonPath(jsonBody, fieldPath)
              val expectedVal = expandTemplateValue(inv.get("value"), bindings)
              assertTrue(
                "$ctx json_field_equals '$fieldPath' on '${inv.getString("stub_id")}': expected $expectedVal, got $actualVal",
                jsonValuesEqual(expectedVal, actualVal)
              )
            }
            "idempotency_key_reused" -> {
              val firstReq = requireStubOccurrence(ctx, inv.getString("first_stub_id"), inv.optInt("first_occurrence", 1))
              val secondReq = requireStubOccurrence(ctx, inv.getString("second_stub_id"), inv.optInt("second_occurrence", 1))
              val k1 = firstReq.headerValue("Idempotency-Key")
              val k2 = secondReq.headerValue("Idempotency-Key")
              assertFalse("$ctx idempotency_key_reused: first request missing Idempotency-Key", k1.isNullOrBlank())
              assertEquals("$ctx idempotency_key_reused mismatch", k1, k2)
            }
            "idempotency_key_rotated" -> {
              val firstReq = requireStubOccurrence(ctx, inv.getString("first_stub_id"), inv.optInt("first_occurrence", 1))
              val secondReq = requireStubOccurrence(ctx, inv.getString("second_stub_id"), inv.optInt("second_occurrence", 1))
              val k1 = firstReq.headerValue("Idempotency-Key")
              val k2 = secondReq.headerValue("Idempotency-Key")
              assertFalse("$ctx idempotency_key_rotated: first request missing Idempotency-Key", k1.isNullOrBlank())
              assertFalse("$ctx idempotency_key_rotated: second request missing Idempotency-Key", k2.isNullOrBlank())
              assertNotEquals("$ctx idempotency_key_rotated: expected different Idempotency-Key", k1, k2)
            }
            else -> fail("$ctx unknown header_invariant kind '$kind'")
          }
        }
      }

      // 5. instance_reachable
      if (expected.has("instance_reachable") && !expected.isNull("instance_reachable")) {
        assertEquals(
          "$ctx instance_reachable",
          expected.getBoolean("instance_reachable"),
          instanceReachable
        )
      }

      // 6. change_outcomes (and verify observed completed changes match real drain completions)
      val observedCompleted = changeTrackers.values.count {
        computeChangeOutcomeStatus(it, conflictsById) == "completed"
      }
      assertEquals(
        "$ctx observed completed changes must match actual drain succeeded+matchedRemote count (no silent drops)",
        totalDrainCompleted,
        observedCompleted
      )
      expected.optJSONArray("change_outcomes")?.let { arr ->
        for (i in 0 until arr.length()) {
          val co = arr.getJSONObject(i)
          val changeId = co.getString("change_id")
          val tracker = changeTrackers[changeId]
            ?: error("$ctx unknown change_id '$changeId' in expected.change_outcomes")
          val expectedStatus = if (co.has("status") && !co.isNull("status")) {
            co.getString("status")
          } else {
            co.getJSONObject("engine_class_outcome").getString("headless_extension")
          }
          val actualStatus = computeChangeOutcomeStatus(tracker, conflictsById)
          assertEquals(
            "$ctx change_outcome status for '$changeId'",
            expectedStatus,
            actualStatus
          )

          if (co.has("job_id_cleared") && !co.isNull("job_id_cleared")) {
            val expectCleared = co.getBoolean("job_id_cleared")
            val pending = stateStore.getPendingMutation(tracker.mutationId)
            val isCleared = pending == null || pending.pendingJobId.isNullOrBlank()
            assertEquals("$ctx job_id_cleared for '$changeId'", expectCleared, isCleared)
          }
          if (co.has("idempotency_key_rotated") && !co.isNull("idempotency_key_rotated")) {
            val expectRotated = co.getBoolean("idempotency_key_rotated")
            val pending = stateStore.getPendingMutation(tracker.mutationId)
            val currentKey = pending?.idempotencyKey
              ?: conflictsById["android_cnf_${tracker.mutationId}"]?.optString("idempotencyKey", "")?.takeIf { it.isNotEmpty() }
            assertNotNull("$ctx cannot inspect idempotencyKey for '$changeId'", currentKey)
            val rotated = currentKey != tracker.initialIdempotencyKey
            assertEquals("$ctx idempotency_key_rotated for '$changeId'", expectRotated, rotated)
          }
        }
      }

      // 7. expect_no_conflicts / conflicts
      if (expected.optBoolean("expect_no_conflicts", false)) {
        assertTrue(
          "$ctx expected zero conflicts, found ${conflictsById.keys}",
          conflictsById.isEmpty()
        )
      }
      expected.optJSONArray("conflicts")?.let { arr ->
        val allEnvelopes = conflictsById.values.toList()
        for (i in 0 until arr.length()) {
          val exp = arr.getJSONObject(i)
          val logicalItemId = exp.getString("item_id")
          val nativeItemId = toNativeId(logicalItemId)
          val kind = exp.getString("kind")
          val state = exp.optString("state", "staged").ifBlank { "staged" }
          val matching = allEnvelopes.firstOrNull { env ->
            env.optString("itemId") == nativeItemId && env.optString("conflictKind") == kind
          }
          when (state) {
            "absent" -> assertNull(
              "$ctx expected conflict ($logicalItemId, $kind) to be absent, found $matching",
              matching
            )
            "staged" -> {
              assertNotNull(
                "$ctx expected staged conflict ($logicalItemId, $kind); actual envelopes=$allEnvelopes",
                matching
              )
              val env = matching!!
              val serverVer = env.optJSONObject("serverVersion")
              exp.optNullableString("remote_write_etag")?.let { expectedETag ->
                assertEquals(
                  "$ctx conflict remote_write_etag for $logicalItemId",
                  expectedETag,
                  serverVer?.optNullableString("writeEtag")
                )
              }
              exp.optNullableString("last_modified_device_name")?.let { expectedDev ->
                assertEquals(
                  "$ctx conflict last_modified_device_name for $logicalItemId",
                  expectedDev,
                  serverVer?.optNullableString("lastModifiedDeviceName")
                )
              }
              exp.optNullableString("last_modified_source")?.let { expectedSrc ->
                assertEquals(
                  "$ctx conflict last_modified_source for $logicalItemId",
                  expectedSrc,
                  serverVer?.optNullableString("lastModifiedSource")
                )
              }
              exp.optJSONArray("stranded_children")?.let { strandedArr ->
                for (j in 0 until strandedArr.length()) {
                  val childLogical = strandedArr.getString(j)
                  val childNative = toNativeId(childLogical)
                  val childCascaded = allEnvelopes.any { it.optString("itemId") == childNative }
                  val childPending = stateStore.listPendingMutations().any { it.documentId == childNative }
                  assertTrue(
                    "$ctx expected stranded child '$childLogical' to be cascaded or blocked, not lost/synced",
                    childCascaded || childPending
                  )
                  assertNull(
                    "$ctx stranded child '$childLogical' must not have been mapped to a server ID",
                    stateStore.resolveServerId(childNative)
                  )
                }
              }
            }
            else -> fail("$ctx unexpected conflict state '$state' in Kotlin tier")
          }
        }
      }

      // 8. share_link_holds
      expected.optJSONArray("share_link_holds")?.let { arr ->
        val activeHolds = service.listHeldTrashShareHolds()
        for (i in 0 until arr.length()) {
          val exp = arr.getJSONObject(i)
          val logicalId = exp.getString("item_id")
          val nativeId = toNativeId(logicalId)
          val state = exp.getString("state")
          val hold = activeHolds.firstOrNull {
            it.documentId == nativeId || stateStore.resolveIdOrOriginal(it.documentId) == nativeId
          }
          when (state) {
            "held" -> {
              assertNotNull("$ctx expected active share link hold for '$logicalId'", hold)
              if (exp.has("active_share_count") && !exp.isNull("active_share_count")) {
                assertEquals(
                  "$ctx active_share_count for '$logicalId'",
                  exp.getInt("active_share_count"),
                  hold!!.observedActiveShareCount
                )
              }
            }
            "confirmed_revoked" -> {
              assertNull("$ctx expected hold for '$logicalId' to be resolved after confirm", hold)
              assertTrue("$ctx expected '$logicalId' to have been confirmed", logicalId in confirmedShareHoldItemIds)
            }
            "cancelled_kept" -> {
              assertNull("$ctx expected hold for '$logicalId' to be removed after cancel", hold)
              assertTrue("$ctx expected '$logicalId' to have been cancelled", logicalId in cancelledShareHoldItemIds)
            }
            "absent" -> assertNull("$ctx expected no hold for '$logicalId'", hold)
            else -> fail("$ctx unknown share_link_hold state '$state'")
          }
        }
      }

      // 9. final_items
      expected.optJSONArray("final_items")?.let { arr ->
        for (i in 0 until arr.length()) {
          val exp = arr.getJSONObject(i)
          val logicalId = exp.optNullableString("logical_id")
          val expectedServerId = exp.optNullableString("server_id")
          val resolvedServerId = if (logicalId != null) {
            val nativeLocal = toNativeId(logicalId)
            val mapped = stateStore.resolveServerId(nativeLocal)
            if (expectedServerId != null) {
              assertEquals("$ctx logical_id '$logicalId' server binding", expectedServerId, mapped)
            }
            mapped ?: expectedServerId ?: error("$ctx logical_id '$logicalId' not mapped")
          } else {
            expectedServerId ?: error("$ctx final_item missing logical_id and server_id")
          }

          val cachedItem = stateStore.getCachedItem(resolvedServerId)
          if (exp.has("trashed") && !exp.isNull("trashed")) {
            val expectTrashed = exp.getBoolean("trashed")
            if (expectTrashed) {
              assertNull("$ctx expected item '$resolvedServerId' to be trashed (removed from cache)", cachedItem)
            } else {
              assertNotNull("$ctx expected item '$resolvedServerId' NOT to be trashed", cachedItem)
            }
          }
          if (exp.has("parent_id")) {
            val expectedParent = if (exp.isNull("parent_id")) null else exp.getString("parent_id")
            assertNotNull("$ctx expected cached item '$resolvedServerId' for parent_id check", cachedItem)
            assertEquals("$ctx parent_id for '$resolvedServerId'", expectedParent, cachedItem!!.parentId)
          }
          exp.optNullableString("name")?.let { expectedName ->
            assertNotNull("$ctx expected cached item '$resolvedServerId' for name check", cachedItem)
            assertEquals("$ctx name for '$resolvedServerId'", expectedName, cachedItem!!.name)
          }
          exp.optNullableString("kind")?.let { expectedKind ->
            assertNotNull("$ctx expected cached item '$resolvedServerId' for kind check", cachedItem)
            assertEquals("$ctx kind for '$resolvedServerId'", expectedKind, cachedItem!!.kind)
          }
          exp.optNullableString("write_etag")?.let { expectedETag ->
            val actualETag = stateStore.getWriteETag(resolvedServerId) ?: cachedItem?.writeETag
            assertEquals("$ctx write_etag for '$resolvedServerId'", expectedETag, actualETag)
          }
          exp.optNullableString("content_sha256")?.let { expectedSha ->
            val uploadedBytes = server.uploadedBytesByServerId[resolvedServerId]
            val actualSha = uploadedBytes?.let(::sha256Hex) ?: cachedItem?.contentSha256
            assertEquals("$ctx content_sha256 for '$resolvedServerId'", expectedSha.lowercase(), actualSha?.lowercase())
          }
          exp.optNullableString("content_utf8")?.let { expectedUtf8 ->
            val uploadedBytes = server.uploadedBytesByServerId[resolvedServerId]
              ?: fail("$ctx expected captured uploaded bytes for '$resolvedServerId'").let { throw AssertionError() }
            assertEquals("$ctx content_utf8 for '$resolvedServerId'", expectedUtf8, uploadedBytes.toString(Charsets.UTF_8))
          }
        }
      }
    }

    private fun computeChangeOutcomeStatus(
      tracker: TrackedChange,
      conflictsById: Map<String, JSONObject>
    ): String {
      if (tracker.mutationId in cancelledMutationIds) {
        return "discarded"
      }
      val pending = stateStore.getPendingMutation(tracker.mutationId)
      if (pending != null) {
        return when (pending.status) {
          PendingMutationStatus.HELD_SHARE_LINK -> "held_share_link"
          PendingMutationStatus.HELD_CAPABILITY -> "held_capability"
          PendingMutationStatus.PENDING -> {
            val conflictedItemIds = handoffStore.listConflictedItemIds()
            val resolvedDocId = stateStore.resolveIdOrOriginal(pending.documentId) ?: pending.documentId
            val resolvedParentId = pending.parentId?.let { stateStore.resolveIdOrOriginal(it) ?: it }
            val resolvedTargetId = pending.targetParentId?.let { stateStore.resolveIdOrOriginal(it) ?: it }
            val blockedByConflict = pending.documentId in conflictedItemIds ||
              resolvedDocId in conflictedItemIds ||
              (pending.parentId != null && pending.parentId in conflictedItemIds) ||
              (resolvedParentId != null && resolvedParentId in conflictedItemIds) ||
              (pending.targetParentId != null && pending.targetParentId in conflictedItemIds) ||
              (resolvedTargetId != null && resolvedTargetId in conflictedItemIds)
            if (blockedByConflict) {
              "blocked_by_conflict"
            } else {
              "retained_retryable"
            }
          }
        }
      }
      val conflictEnvelope = conflictsById["android_cnf_${tracker.mutationId}"]
      if (conflictEnvelope != null) {
        // Distinguish direct conflict from cascaded stranded descendant (V17): if an ancestor
        // in initial_state.pending_changes also has a conflict envelope, this child was
        // stranded/blocked by the ancestor's conflict.
        if (hasConflictedPendingAncestor(tracker, conflictsById)) {
          return "blocked_by_conflict"
        }
        return "conflict"
      }
      return "completed"
    }

    private fun hasConflictedPendingAncestor(
      tracker: TrackedChange,
      conflictsById: Map<String, JSONObject>
    ): Boolean {
      val conflictedNativeIds = conflictsById.values.mapNotNull { it.optNullableString("itemId") }.toSet()
      var parentLogical = tracker.logicalParentId
      val visited = mutableSetOf<String>()
      while (parentLogical != null && visited.add(parentLogical)) {
        val parentNative = toNativeId(parentLogical)
        if (parentNative in conflictedNativeIds) return true
        val parentCreator = changeTrackers.values.firstOrNull {
          it.logicalItemId == parentLogical && (it.op == "create_folder" || it.op == "create_file")
        }
        parentLogical = parentCreator?.logicalParentId
      }
      return false
    }

    private fun loadConflictEnvelopes(): Map<String, JSONObject> {
      val result = linkedMapOf<String, JSONObject>()
      for (file in handoffStore.listConflictFiles()) {
        val json = JSONObject(file.readText(Charsets.UTF_8))
        result[json.getString("conflictId")] = json
      }
      return result
    }

    private fun requireStubOccurrence(ctx: String, stubId: String, occurrence: Int): RecordedHttpRequest =
      server.findRecordedForStub(stubId, occurrence)
        ?: fail("$ctx missing recorded request for stub '$stubId' occurrence #$occurrence").let { throw AssertionError() }
  }

  // MARK: - Scripted HTTP & tus Server

  private class ScriptedContractServer(
    private val vectorId: String,
    scriptedServerJson: JSONObject,
    initialStateJson: JSONObject,
    private val bindings: Map<String, String>
  ) : DocumentsProviderHttpClient {

    private val stubs: List<ScriptedStub>
    private val stubMatchCounts = linkedMapOf<String, Int>()
    private val jobStates = linkedMapOf<String, JobRuntimeState>()
    private val observationalDriveJobs = mutableListOf<JSONObject>()
    private val observationalItems = linkedMapOf<String, JSONObject>()
    private val remoteItemBytes = linkedMapOf<String, ByteArray>()
    private val strictUnmatchedMutations: Boolean
    private val tusBuffers = linkedMapOf<String, ByteArrayOutputStream>()

    val recordedRequests = mutableListOf<RecordedHttpRequest>()
    val uploadedBytesByServerId = linkedMapOf<String, ByteArray>()

    init {
      val stubsArr = scriptedServerJson.getJSONArray("stubs")
      stubs = (0 until stubsArr.length()).map { i ->
        parseStub(stubsArr.getJSONObject(i), bindings)
      }

      scriptedServerJson.optJSONArray("job_transitions")?.let { arr ->
        for (i in 0 until arr.length()) {
          val jt = arr.getJSONObject(i)
          val jobId = jt.getString("job_id")
          val stepsArr = jt.getJSONArray("steps")
          val steps = (0 until stepsArr.length()).map { s -> stepsArr.getJSONObject(s) }
          jobStates[jobId] = JobRuntimeState(
            jobId = jobId,
            kind = jt.getString("kind"),
            minLookups = if (jt.has("min_job_lookups") && !jt.isNull("min_job_lookups")) jt.getInt("min_job_lookups") else null,
            steps = steps
          )
        }
      }

      initialStateJson.optJSONArray("remote_items")?.let { arr ->
        for (i in 0 until arr.length()) {
          val item = arr.getJSONObject(i)
          val id = item.getString("id")
          observationalItems[id] = JSONObject(item.toString())
          when {
            item.has("content_utf8") && !item.isNull("content_utf8") ->
              remoteItemBytes[id] = item.getString("content_utf8").toByteArray(Charsets.UTF_8)
            item.has("content_base64") && !item.isNull("content_base64") ->
              remoteItemBytes[id] = Base64.getDecoder().decode(item.getString("content_base64"))
          }
        }
      }

      val obs = scriptedServerJson.optJSONObject("observational_defaults")
      obs?.optJSONArray("items")?.let { arr ->
        for (i in 0 until arr.length()) {
          val item = expandTemplateValue(arr.getJSONObject(i), bindings) as JSONObject
          val id = item.optString("id", "")
          if (id.isNotEmpty()) observationalItems[id] = item
        }
      }
      obs?.optJSONArray("drive_jobs")?.let { arr ->
        for (i in 0 until arr.length()) {
          observationalDriveJobs.add(expandTemplateValue(arr.getJSONObject(i), bindings) as JSONObject)
        }
      }
      strictUnmatchedMutations = obs?.optBoolean("strict_unmatched_mutations", true) ?: true
    }

    val tusUploader: DocumentsTusUploader = object : DocumentsTusUploader {
      override fun uploadViaTus(request: DocumentsTusUploadRequest): DocumentsTusUploadOutcome {
        val meta = linkedMapOf("filename" to request.fileName).apply {
          if (!request.parentId.isNullOrBlank()) put("parent_id", request.parentId)
          if (!request.collision.isNullOrBlank()) put("collision", request.collision)
        }
        val uploadMetadata = TransferHttp.uploadMetadataHeader(meta) { bytes ->
          Base64.getEncoder().encodeToString(bytes)
        }
        val createHeaders = linkedMapOf(
          "Tus-Resumable" to "1.0.0",
          "Upload-Length" to request.byteSize.toString(),
          "Upload-Metadata" to uploadMetadata,
          "Idempotency-Key" to request.idempotencyKey
        )
        if (!request.ifMatch.isNullOrBlank()) {
          createHeaders["If-Match"] = request.ifMatch
        }
        val createUrl = DocumentsInstanceUrlResolver.resolve(request.instanceUrl, "/api/v1/uploads")!!
        val createResp = try {
          dispatchRequest(
            DocumentsHttpRequest(
              method = "POST",
              url = createUrl,
              headers = createHeaders,
              body = null
            )
          )
        } catch (e: Throwable) {
          return DocumentsTusUploadOutcome.Offline(e.message ?: "Network error during tus create.")
        }
        if (createResp.statusCode !in 200..299) {
          return when (TransferHttp.classifyUploadFailure(createResp.statusCode, TransferHttp.UploadPhase.CREATE)) {
            TransferHttp.UploadFailureAction.RETRY_LATER ->
              DocumentsTusUploadOutcome.Offline("Transient HTTP ${createResp.statusCode} during tus create.")
            else -> DocumentsTusOutcomeMapper.fromHttpError(
              statusCode = createResp.statusCode,
              body = createResp.body,
              headers = createResp.headers
            )
          }
        }
        val location = createResp.headerValue("Location")
          ?: return DocumentsTusUploadOutcome.Failed("tus 201 missing Location header")
        val patchUrl = if (location.startsWith("http://") || location.startsWith("https://")) {
          location
        } else {
          DocumentsInstanceUrlResolver.resolve(request.instanceUrl, location)!!
        }
        val payloadBytes = request.sourceFile.readBytes()
        val patchResp = try {
          dispatchRequest(
            DocumentsHttpRequest(
              method = "PATCH",
              url = patchUrl,
              headers = mapOf(
                "Tus-Resumable" to "1.0.0",
                "Upload-Offset" to "0",
                "Content-Type" to "application/offset+octet-stream"
              ),
              body = payloadBytes
            )
          )
        } catch (e: Throwable) {
          return DocumentsTusUploadOutcome.Offline(e.message ?: "Network error during tus patch.")
        }
        if (patchResp.statusCode !in 200..299) {
          // Mirror OutpostTransferManager: tus-java-client drops the PATCH response body on error,
          // so TransferHttp.errorInfo(status, null, UPLOAD_FAILED) -> DocumentsTusOutcomeMapper.fromStatusAndCode.
          return when (TransferHttp.classifyUploadFailure(patchResp.statusCode, TransferHttp.UploadPhase.PATCH)) {
            TransferHttp.UploadFailureAction.RETRY_LATER ->
              DocumentsTusUploadOutcome.Offline("Transient HTTP ${patchResp.statusCode} during tus patch.")
            else -> {
              val info = TransferHttp.errorInfo(
                status = patchResp.statusCode,
                body = null,
                fallbackCode = TransferHttp.UPLOAD_FAILED,
                etagHeader = patchResp.headerValue("ETag")
              )
              DocumentsTusOutcomeMapper.fromErrorInfo(info)
            }
          }
        }
        val itemId = patchResp.headerValue("X-Outpost-Item-Id")
        val etag = DocumentMetadataHelper.normalizedStrongETag(patchResp.headerValue("ETag"))
        return DocumentsTusUploadOutcome.Completed(itemId = itemId, writeETag = etag)
      }
    }

    override fun send(request: DocumentsHttpRequest): DocumentsHttpResponse =
      dispatchRequest(request)

    override fun downloadToFile(request: DocumentsHttpRequest, destination: File): DocumentsDownloadResponse {
      val resp = dispatchRequest(request)
      if (resp.statusCode !in 200..299) {
        return DocumentsDownloadResponse(
          statusCode = resp.statusCode,
          headers = resp.headers,
          file = null,
          errorBody = resp.body
        )
      }
      destination.parentFile?.mkdirs()
      destination.writeBytes(resp.body)
      return DocumentsDownloadResponse(
        statusCode = resp.statusCode,
        headers = resp.headers,
        file = destination
      )
    }

    override fun uploadFile(request: DocumentsHttpRequest, sourceFile: File): DocumentsHttpResponse {
      val bytes = sourceFile.readBytes()
      return dispatchRequest(request.copy(body = bytes))
    }

    fun matchCount(stubId: String): Int = stubMatchCounts[stubId] ?: 0

    fun findRecordedForStub(stubId: String, occurrence: Int): RecordedHttpRequest? {
      var seen = 0
      for (req in recordedRequests) {
        if (req.stubId == stubId) {
          seen += 1
          if (seen == occurrence) return req
        }
      }
      return null
    }

    fun assertJobMinLookups() {
      for (js in jobStates.values) {
        if (js.minLookups != null) {
          assertTrue(
            "[$vectorId] job '${js.jobId}' expected at least ${js.minLookups} lookups, got ${js.lookups}",
            js.lookups >= js.minLookups
          )
        }
      }
    }

    private fun dispatchRequest(request: DocumentsHttpRequest): DocumentsHttpResponse {
      val uri = URI(request.url)
      val method = request.method.uppercase()
      val path = uri.rawPath
      val query = parseQuery(uri.rawQuery)
      val bodyBytes = request.body ?: ByteArray(0)

      // 1. Check job transitions first for GET /api/v1/jobs/{jobId}
      if (method == "GET" && path.startsWith("/api/v1/jobs/")) {
        val jobId = path.removePrefix("/api/v1/jobs/")
        jobStates[jobId]?.let { js ->
          val resp = js.nextResponse()
          recordedRequests.add(
            RecordedHttpRequest(
              orderIdx = recordedRequests.size,
              stubId = null,
              method = method,
              path = path,
              query = query,
              headers = request.headers,
              body = bodyBytes
            )
          )
          return resp
        }
      }

      // 2. Evaluate explicit stubs in array order
      val matchedStub = stubs.firstOrNull { stub -> isStubEligible(stub) && matchesStub(stub, method, path, query, request.headers, bodyBytes) }
      if (matchedStub != null) {
        stubMatchCounts[matchedStub.id] = (stubMatchCounts[matchedStub.id] ?: 0) + 1
        recordedRequests.add(
          RecordedHttpRequest(
            orderIdx = recordedRequests.size,
            stubId = matchedStub.id,
            method = method,
            path = path,
            query = query,
            headers = request.headers,
            body = bodyBytes
          )
        )
        matchedStub.networkError?.let { errKind ->
          throw when (errKind) {
            "timeout" -> SocketTimeoutException("Simulated $errKind")
            "dns_failure", "offline" -> UnknownHostException("Simulated $errKind")
            else -> SocketException("Simulated $errKind")
          }
        }
        val resp = matchedStub.respond!!
        captureUploadedBytes(method, path, bodyBytes, resp)
        return resp
      }

      // 3. Record unmatched request (so must_not_call still catches it!)
      recordedRequests.add(
        RecordedHttpRequest(
          orderIdx = recordedRequests.size,
          stubId = null,
          method = method,
          path = path,
          query = query,
          headers = request.headers,
          body = bodyBytes
        )
      )

      // 4. Observational defaults for legitimate auxiliary GETs
      if (method == "GET") {
        if (path == "/api/v1/drive/jobs") {
          val arr = JSONArray()
          observationalDriveJobs.forEach { arr.put(it) }
          return DocumentsHttpResponse(
            statusCode = 200,
            headers = mapOf("Content-Type" to "application/json"),
            body = JSONObject().put("jobs", arr).toString().toByteArray(Charsets.UTF_8)
          )
        }
        if (path == "/api/v1/drive/items") {
          val filterParent = query["parent_id"]
          val arr = JSONArray()
          for (item in observationalItems.values) {
            val itemParent = item.optNullableString("parent_id")
            if (filterParent == null || itemParent == filterParent) {
              arr.put(item)
            }
          }
          val body = JSONObject()
            .put("items", arr)
            .put("breadcrumbs", JSONArray())
            .put("next_cursor", "")
            .put("has_more", false)
          return DocumentsHttpResponse(
            statusCode = 200,
            headers = mapOf("Content-Type" to "application/json"),
            body = body.toString().toByteArray(Charsets.UTF_8)
          )
        }
        if (path.startsWith("/api/v1/drive/items/") && path.endsWith("/download")) {
          val id = path.removePrefix("/api/v1/drive/items/").removeSuffix("/download")
          val bytes = remoteItemBytes[id]
          if (bytes != null) {
            val etag = observationalItems[id]?.optNullableString("write_etag")
            val headers = linkedMapOf("Content-Type" to "application/octet-stream")
            if (etag != null) {
              headers["ETag"] = etag
              headers["X-Outpost-Write-ETag"] = etag
            }
            return DocumentsHttpResponse(statusCode = 200, headers = headers, body = bytes)
          }
          return DocumentsHttpResponse(
            statusCode = 404,
            headers = mapOf("Content-Type" to "application/problem+json"),
            body = """{"code":"not_found","status":404,"title":"Not Found"}""".toByteArray(Charsets.UTF_8)
          )
        }
        if (path.startsWith("/api/v1/drive/items/")) {
          val id = path.removePrefix("/api/v1/drive/items/")
          val item = observationalItems[id]
          if (item != null) {
            return DocumentsHttpResponse(
              statusCode = 200,
              headers = mapOf("Content-Type" to "application/json"),
              body = item.toString().toByteArray(Charsets.UTF_8)
            )
          }
          return DocumentsHttpResponse(
            statusCode = 404,
            headers = mapOf("Content-Type" to "application/problem+json"),
            body = """{"code":"not_found","status":404,"title":"Not Found"}""".toByteArray(Charsets.UTF_8)
          )
        }
      }

      val isMutating = method in setOf("POST", "PUT", "PATCH", "DELETE")
      if (isMutating && strictUnmatchedMutations) {
        fail(
          "[$vectorId] Unmatched mutating request: $method $path query=$query " +
            "headers=${request.headers.filterKeys { !it.equals("Authorization", ignoreCase = true) }} " +
            "body=${bodyBytes.toString(Charsets.UTF_8).take(300)}"
        )
      }
      return DocumentsHttpResponse(
        statusCode = 404,
        headers = mapOf("Content-Type" to "application/problem+json"),
        body = """{"code":"not_found","status":404,"title":"Not Found"}""".toByteArray(Charsets.UTF_8)
      )
    }

    private fun captureUploadedBytes(
      method: String,
      path: String,
      bodyBytes: ByteArray,
      resp: DocumentsHttpResponse
    ) {
      if (method == "POST" && path == "/api/v1/drive/items/upload" && resp.statusCode in 200..299) {
        val id = runCatching { JSONObject(resp.body.toString(Charsets.UTF_8)).optString("id", "") }.getOrNull()
        if (!id.isNullOrEmpty()) {
          uploadedBytesByServerId[id] = bodyBytes.copyOf()
        }
      } else if (method == "POST" && path == "/api/v1/uploads" && resp.statusCode == 201) {
        val loc = resp.headerValue("Location") ?: return
        val locPath = runCatching { URI(loc).rawPath }.getOrDefault(loc)
        tusBuffers[locPath] = ByteArrayOutputStream()
      } else if (method == "PATCH" && path.startsWith("/api/v1/uploads/") && resp.statusCode in 200..299) {
        val buf = tusBuffers.getOrPut(path) { ByteArrayOutputStream() }
        buf.write(bodyBytes)
        val itemId = resp.headerValue("X-Outpost-Item-Id")
        if (!itemId.isNullOrBlank()) {
          uploadedBytesByServerId[itemId] = buf.toByteArray()
        }
      }
    }

    private fun parseStub(raw: JSONObject, bindings: Map<String, String>): ScriptedStub {
      val id = raw.getString("id")
      val afterStub = raw.optNullableString("after_stub")
      val whenObj = raw.getJSONObject("when")
      val whenMatch = StubMatchSpec(
        method = whenObj.getString("method").uppercase(),
        path = expandTemplate(whenObj.getString("path"), bindings),
        query = parseStringMap(whenObj.optJSONObject("query")).map { (k, v) ->
          expandTemplate(k, bindings) to expandTemplate(v, bindings)
        }.toMap(),
        headers = parseStringMap(whenObj.optJSONObject("headers")).mapValues { (_, v) ->
          expandTemplate(v, bindings)
        },
        bodyJson = whenObj.optJSONObject("body_json")?.let { expandTemplateValue(it, bindings) as JSONObject },
        tusMetadata = parseStringMap(whenObj.optJSONObject("tus_metadata")).mapValues { (_, v) ->
          expandTemplate(v, bindings)
        },
        uploadLength = if (whenObj.has("upload_length") && !whenObj.isNull("upload_length")) whenObj.getLong("upload_length") else null,
        uploadOffset = if (whenObj.has("upload_offset") && !whenObj.isNull("upload_offset")) whenObj.getLong("upload_offset") else null
      )
      val repeat = raw.optBoolean("repeat", false)
      val times = raw.optInt("times", 1).coerceAtLeast(1)
      val networkError = raw.optNullableString("network_error")
      val respond = raw.optJSONObject("respond")?.let { r ->
        val status = r.getInt("status")
        val headers = parseStringMap(r.optJSONObject("headers")).mapValues { (_, v) ->
          expandTemplate(v, bindings)
        }
        val bodyBytes = when {
          r.has("body_json") && !r.isNull("body_json") ->
            expandTemplateValue(r.get("body_json"), bindings).toString().toByteArray(Charsets.UTF_8)
          r.has("body_raw") && !r.isNull("body_raw") ->
            expandTemplate(r.getString("body_raw"), bindings).toByteArray(Charsets.UTF_8)
          r.has("body_base64") && !r.isNull("body_base64") ->
            Base64.getDecoder().decode(r.getString("body_base64"))
          else -> ByteArray(0)
        }
        DocumentsHttpResponse(statusCode = status, headers = headers, body = bodyBytes)
      }
      return ScriptedStub(
        id = id,
        afterStub = afterStub,
        whenMatch = whenMatch,
        times = times,
        repeat = repeat,
        networkError = networkError,
        respond = respond
      )
    }

    private fun isStubEligible(stub: ScriptedStub): Boolean {
      if (stub.afterStub != null && (stubMatchCounts[stub.afterStub] ?: 0) == 0) {
        return false
      }
      if (stub.repeat) return true
      return (stubMatchCounts[stub.id] ?: 0) < stub.times
    }

    private fun matchesStub(
      stub: ScriptedStub,
      method: String,
      path: String,
      query: Map<String, String>,
      headers: Map<String, String>,
      bodyBytes: ByteArray
    ): Boolean {
      val w = stub.whenMatch
      if (!w.method.equals(method, ignoreCase = true)) return false
      if (w.path != path) return false

      // Subset query matching, with create_only collision guard on /drive/items/upload.
      for ((k, expectedVal) in w.query) {
        if (query[k] != expectedVal) return false
      }
      if (method == "POST" && path == "/api/v1/drive/items/upload" && "collision" !in w.query) {
        val actualCollision = query["collision"]?.lowercase()
        if (actualCollision == "replace" || actualCollision == "keep_both") return false
      }

      // Header matching (case-insensitive header names)
      for ((k, expectedVal) in w.headers) {
        val actualVal = headers.entries.firstOrNull { it.key.equals(k, ignoreCase = true) }?.value
        if (actualVal != expectedVal) return false
      }

      // Upload-Length / Upload-Offset
      if (w.uploadLength != null) {
        val actual = headers.entries.firstOrNull { it.key.equals("Upload-Length", ignoreCase = true) }?.value?.toLongOrNull()
        if (actual != w.uploadLength) return false
      }
      if (w.uploadOffset != null) {
        val actual = headers.entries.firstOrNull { it.key.equals("Upload-Offset", ignoreCase = true) }?.value?.toLongOrNull()
        if (actual != w.uploadOffset) return false
      }

      // tus_metadata matching (with create_only collision guard when collision is omitted)
      if (w.tusMetadata.isNotEmpty() || (method == "POST" && path == "/api/v1/uploads")) {
        val rawMeta = headers.entries.firstOrNull { it.key.equals("Upload-Metadata", ignoreCase = true) }?.value
        val decodedMeta = decodeTusMetadata(rawMeta)
        for ((k, expectedVal) in w.tusMetadata) {
          if (decodedMeta[k] != expectedVal) return false
        }
        if (method == "POST" && path == "/api/v1/uploads" && "collision" !in w.tusMetadata) {
          val actualCollision = decodedMeta["collision"]?.lowercase()
          if (actualCollision == "replace" || actualCollision == "keep_both") return false
        }
      }

      // Recursive subset body_json matching
      if (w.bodyJson != null) {
        val actualJson = runCatching { JSONObject(bodyBytes.toString(Charsets.UTF_8)) }.getOrNull() ?: return false
        if (!jsonSubsetMatches(w.bodyJson, actualJson)) return false
      }

      return true
    }
  }

  // MARK: - Data & Helpers

  private data class StagedFileData(
    val bytes: ByteArray,
    val mimeType: String?
  )

  private data class TrackedChange(
    val changeId: String,
    val mutationId: String,
    val op: String,
    val logicalItemId: String,
    val nativeItemId: String,
    val logicalParentId: String?,
    val logicalDestParentId: String?,
    val initialIdempotencyKey: String
  )

  private data class RecordedHttpRequest(
    val orderIdx: Int,
    val stubId: String?,
    val method: String,
    val path: String,
    val query: Map<String, String>,
    val headers: Map<String, String>,
    val body: ByteArray
  ) {
    fun headerValue(name: String): String? =
      headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
  }

  private data class StubMatchSpec(
    val method: String,
    val path: String,
    val query: Map<String, String>,
    val headers: Map<String, String>,
    val bodyJson: JSONObject?,
    val tusMetadata: Map<String, String>,
    val uploadLength: Long?,
    val uploadOffset: Long?
  )

  private data class ScriptedStub(
    val id: String,
    val afterStub: String?,
    val whenMatch: StubMatchSpec,
    val times: Int,
    val repeat: Boolean,
    val networkError: String?,
    val respond: DocumentsHttpResponse?
  )

  private class JobRuntimeState(
    val jobId: String,
    val kind: String,
    val minLookups: Int?,
    val steps: List<JSONObject>
  ) {
    var stepIdx: Int = 0
    var lookups: Int = 0

    fun nextResponse(): DocumentsHttpResponse {
      lookups += 1
      val step = steps[minOf(stepIdx, steps.lastIndex)]
      if (!step.optBoolean("repeat", false) && stepIdx + 1 < steps.size) {
        stepIdx += 1
      }
      if (step.has("http_status") && !step.isNull("http_status")) {
        val status = step.getInt("http_status")
        val code = step.optString("error_code", "").ifBlank { "error" }
        val body = JSONObject()
          .put("status", status)
          .put("code", code)
          .put("title", "Error")
          .put("detail", step.optString("last_error", code))
        return DocumentsHttpResponse(
          statusCode = status,
          headers = mapOf("Content-Type" to "application/problem+json"),
          body = body.toString().toByteArray(Charsets.UTF_8)
        )
      }
      val body = JSONObject()
        .put("id", jobId)
        .put("kind", kind)
        .put("status", step.optString("status", "running"))
      if (step.has("attempts") && !step.isNull("attempts")) body.put("attempts", step.getInt("attempts"))
      if (step.has("max_attempts") && !step.isNull("max_attempts")) body.put("max_attempts", step.getInt("max_attempts"))
      step.optNullableString("last_error")?.let { body.put("last_error", it) }
      step.optJSONObject("progress")?.let { body.put("progress", it) }
      return DocumentsHttpResponse(
        statusCode = 200,
        headers = mapOf("Content-Type" to "application/json"),
        body = body.toString().toByteArray(Charsets.UTF_8)
      )
    }
  }

  private class NoopChangeNotifier : DocumentsChangeNotifier {
    override fun notifyRootsChanged() {}
    override fun notifyChildDocumentsChanged(parentDocumentId: String) {}
  }

  private class NoopWriteScheduler : DocumentsWriteScheduler {
    override fun enqueueUpload(writeId: String) {}
    override fun cancelAll() {}
  }

  private class InMemoryCredStorage : CredentialStorage {
    private var stored: AuthCredentialRecord? = null
    override fun read(): CredentialReadResult =
      stored?.let { CredentialReadResult.Ok(it) } ?: CredentialReadResult.Empty
    override fun save(record: AuthCredentialRecord) {
      stored = record
    }
    override fun clear() {
      stored = null
    }
  }
}

private fun JSONObject.optNullableString(key: String): String? {
  if (!has(key) || isNull(key)) return null
  return optString(key, "").takeIf { it.isNotEmpty() }
}

private fun parseStringMap(obj: JSONObject?): Map<String, String> {
  if (obj == null) return emptyMap()
  val map = linkedMapOf<String, String>()
  val keys = obj.keys()
  while (keys.hasNext()) {
    val k = keys.next()
    map[k] = obj.getString(k)
  }
  return map
}

private fun jsonStringList(arr: JSONArray): List<String> =
  (0 until arr.length()).map { arr.getString(it) }

private fun expandTemplate(input: String, bindings: Map<String, String>): String {
  if (!input.contains("{{")) return input
  val out = StringBuilder(input.length)
  var idx = 0
  while (idx < input.length) {
    val start = input.indexOf("{{", idx)
    if (start < 0) {
      out.append(input, idx, input.length)
      break
    }
    out.append(input, idx, start)
    val end = input.indexOf("}}", start + 2)
    if (end < 0) {
      out.append(input, start, input.length)
      break
    }
    val key = input.substring(start + 2, end)
    val replacement = bindings[key]
      ?: error("Unresolved template placeholder '{{$key}}' in scripted_server")
    out.append(replacement)
    idx = end + 2
  }
  return out.toString()
}

private fun expandTemplateValue(value: Any?, bindings: Map<String, String>): Any? = when (value) {
  is String -> expandTemplate(value, bindings)
  is JSONArray -> JSONArray().apply {
    for (i in 0 until value.length()) {
      put(expandTemplateValue(value.get(i), bindings))
    }
  }
  is JSONObject -> JSONObject().apply {
    val keys = value.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      put(expandTemplate(k, bindings), expandTemplateValue(value.get(k), bindings))
    }
  }
  else -> value
}

private fun parseQuery(rawQuery: String?): Map<String, String> {
  if (rawQuery.isNullOrBlank()) return emptyMap()
  val map = linkedMapOf<String, String>()
  for (pair in rawQuery.split('&')) {
    if (pair.isEmpty()) continue
    val eq = pair.indexOf('=')
    if (eq < 0) {
      map[URLDecoder.decode(pair, "UTF-8")] = ""
    } else {
      val k = URLDecoder.decode(pair.substring(0, eq), "UTF-8")
      val v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
      map[k] = v
    }
  }
  return map
}

private fun decodeTusMetadata(rawHeader: String?): Map<String, String> {
  if (rawHeader.isNullOrBlank()) return emptyMap()
  val result = linkedMapOf<String, String>()
  for (entry in rawHeader.split(',')) {
    val trimmed = entry.trim()
    if (trimmed.isEmpty()) continue
    val spaceIdx = trimmed.indexOf(' ')
    if (spaceIdx < 0) {
      result[trimmed] = ""
    } else {
      val key = trimmed.substring(0, spaceIdx).trim()
      val b64 = trimmed.substring(spaceIdx + 1).trim()
      val decoded = runCatching { Base64.getDecoder().decode(b64).toString(Charsets.UTF_8) }.getOrDefault("")
      result[key] = decoded
    }
  }
  return result
}

private fun jsonSubsetMatches(expected: Any?, actual: Any?): Boolean = when {
  expected == null || expected === JSONObject.NULL -> actual == null || actual === JSONObject.NULL
  expected is JSONObject -> {
    if (actual !is JSONObject) {
      false
    } else {
      var allMatch = true
      val keys = expected.keys()
      while (keys.hasNext()) {
        val k = keys.next()
        if (!actual.has(k) || !jsonSubsetMatches(expected.get(k), actual.get(k))) {
          allMatch = false
          break
        }
      }
      allMatch
    }
  }
  expected is JSONArray -> {
    if (actual !is JSONArray || expected.length() != actual.length()) {
      false
    } else {
      (0 until expected.length()).all { i -> jsonSubsetMatches(expected.get(i), actual.get(i)) }
    }
  }
  else -> jsonValuesEqual(expected, actual)
}

private fun jsonValuesEqual(a: Any?, b: Any?): Boolean {
  if (a == null || a === JSONObject.NULL) return b == null || b === JSONObject.NULL
  if (b == null || b === JSONObject.NULL) return false
  if (a is Number && b is Number) {
    return a.toDouble() == b.toDouble()
  }
  if (a is JSONObject && b is JSONObject) {
    if (a.length() != b.length()) return false
    val keys = a.keys()
    while (keys.hasNext()) {
      val k = keys.next()
      if (!b.has(k) || !jsonValuesEqual(a.get(k), b.get(k))) return false
    }
    return true
  }
  if (a is JSONArray && b is JSONArray) {
    if (a.length() != b.length()) return false
    return (0 until a.length()).all { i -> jsonValuesEqual(a.get(i), b.get(i)) }
  }
  return a == b
}

private fun resolveJsonPath(root: JSONObject, dotPath: String): Any? {
  var current: Any? = root
  for (segment in dotPath.split('.')) {
    current = when (current) {
      is JSONObject -> if (current.has(segment)) current.get(segment) else return null
      is JSONArray -> {
        val idx = segment.toIntOrNull() ?: return null
        if (idx in 0 until current.length()) current.get(idx) else return null
      }
      else -> return null
    }
  }
  return current
}

private fun sha256Hex(bytes: ByteArray): String {
  val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
  return digest.joinToString("") { "%02x".format(it) }
}
