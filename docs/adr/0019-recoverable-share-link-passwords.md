---
status: accepted
---

# Owners can recover Share Link passwords

A User can reveal or copy their saved Share Link password to send it to a recipient later. Require Step-up Re-authentication for a separate owner-only reveal request on a current Share Link. The Archive provides lifecycle history. Encrypt newly set passwords using the owner's Data Encryption Key and continue to verify recipient unlocks with the existing one-way password hash.

An existing hash-only password becomes revealable after its owner sets a new password. Discard the encrypted copy when the password is cleared or the link is permanently revoked. This extends the password behavior in [ADR-0009](0009-share-links-security-permissions-and-lifecycle.md).
