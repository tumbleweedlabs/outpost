---
status: accepted
---

# Share Link expiry is final

An expired Share Link stays unavailable to recipients. The owner sees the expired link and its expiry date in Archive and creates a new Share Link to share the item again.

The owner can edit a link's expiration before it expires. Once it expires, both the UI and API prevent it from becoming active again. This narrows the in-place expiration edits described in [ADR-0009](0009-share-links-security-permissions-and-lifecycle.md) so a link that reached its deadline stays closed.
