package com.tumbleweedlabs.outpost.backgroundrefresh

import java.util.concurrent.CopyOnWriteArraySet

data class BackgroundRefreshExpirationEvent(
  val trigger: String,
  val reference: String? = null,
)

object OutpostBackgroundRefreshEventBus {
  private val expirationListeners = CopyOnWriteArraySet<(BackgroundRefreshExpirationEvent) -> Unit>()

  fun addExpirationListener(listener: (BackgroundRefreshExpirationEvent) -> Unit) {
    expirationListeners.add(listener)
  }

  fun removeExpirationListener(listener: (BackgroundRefreshExpirationEvent) -> Unit) {
    expirationListeners.remove(listener)
  }

  fun emitExpired(trigger: String, reference: String? = null) {
    val event = BackgroundRefreshExpirationEvent(
      trigger = trigger,
      reference = reference?.trim()?.takeIf { it.isNotEmpty() },
    )
    for (listener in expirationListeners) {
      runCatching { listener(event) }
    }
  }
}
