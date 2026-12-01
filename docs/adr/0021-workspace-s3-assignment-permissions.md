---
status: accepted
---

# Verify Workspace S3 permissions before switching storage

An active S3 Workspace assignment requires Read. An Admin can enable Write for uploads and edits, and can enable Delete only while Write is enabled. Turning Write off clears and disables Delete in the form. Apply the same dependency on the server.

S3 Trash moves depend on making a recovery copy and removing the original. Require both Write and Delete for Trash, and for renames and moves that write to a new location and remove the old one. Check each action against both the Admin's settings and the provider's verified permissions.

An assignment becomes active after the destination verifies Read and the permissions the Admin enabled. A failed check leaves the current assignment active and reports which operation failed. This lets an Admin deliberately choose a narrower assignment and know what will work before Drive and Notes switch to it.

The write check runs one step at a time, and a failure names the step: create, read back, refuse a create over an existing object, refuse a stale replace, replace, refuse a stale delete, or delete. HTTP 401 and 403 mean the credentials lack a permission, so the message names the action to grant. HTTP 501 or `NotImplemented` on a conditional request means the provider doesn't support conditional writes. Outpost then reruns the check with the compare-and-write fallback from ADR-0006 and uses that fallback for the assignment when the check passes. A 501 on a plain request, or a provider that accepts a write it should have refused, still fails the check. The server log records the failing step with the provider's HTTP status and error code.
