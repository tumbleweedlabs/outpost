---
status: accepted
---

# Verify Workspace S3 permissions across assignment, renewal, and redemption

An active S3 Workspace assignment requires Read. An Admin can enable Write for uploads and edits, and can enable Delete only while Write is enabled. Turning Write off clears and disables Delete in the form. Apply the same dependency on the server.

S3 Trash moves depend on making a recovery copy and removing the original. Require both Write and Delete for Trash, and for renames and moves that write to a new location and remove the old one. Check each action against both the Admin's settings and the provider's verified permissions.

Every S3 assignment is verified against the destination before it is saved or activated — always outside the SQLite write transaction:

- **Switching an existing Workspace (`PUT /api/v1/admin/users/{id}/storage`)**: verifies Read and the permissions the Admin enabled before committing. A failed check leaves the current assignment active and reports which operation failed (`502 storage_connection_failed`), so an Admin can choose a narrower assignment and know what works before Drive and Notes switch to it.
- **Direct User creation (`POST /api/v1/admin/users`)**: runs the same overlap check and live S3 permission verification before creating the User and Workspace, refusing broken or overlapping storage before any account row is committed.
- **Invite creation (`POST /api/v1/admin/invites`)**: runs the same overlap check and live S3 verification before saving the invite and encrypting its credentials under the Instance DEK (`invite_storage_assignments`, per [ADR-0002](0002-multi-user-auth-and-credential-encryption.md) and [ADR-0006](0006-drive-notes-storage-backend-and-indexing.md)).
- **Invite renewal (`POST /api/v1/admin/invites/{id}/renew`)**: re-checks overlap on every renewal and re-runs full live S3 verification when renewing an expired invite (or a pending invite within one minute of expiry), returning `409 invite_storage_purged` if the stored credentials were already pruned or lost in key recovery.
- **Invite redemption (`POST /api/v1/auth/register`)**: re-verifies the invite's stored S3 assignment (or local directory) before consuming the invite and creating the User. If credentials were purged, the endpoint is unreachable, permissions were narrowed, or the prefix now overlaps another assignment, Outpost logs the detailed failure on the server and returns a generic **`503 Service Unavailable`** (`storage_unavailable`) to the invited User **without exposing bucket or credential details and without consuming the invite**, so an Admin can fix the storage and the User can retry the same link.

The write check runs one step at a time, and a failure names the step: create, read back, refuse a create over an existing object, refuse a stale replace, replace, refuse a stale delete, or delete. HTTP 401 and 403 mean the credentials lack a permission, so the message names the action to grant. The server log records the failing step with the provider's HTTP status and error code.

A provider can get a conditional request wrong in three ways:

- It answers HTTP 501 or `NotImplemented`. Backblaze B2 does.
- It refuses a replace or a delete with HTTP 412 although the request named the object's current version. iDrive e2 does this to every replace of an object stored in a bucket with default encryption.
- It carries out a create, replace or delete that its condition should have refused. iDrive e2 does this to deletes.

In each case Outpost reruns the whole check with the compare-and-write fallback from [ADR-0006](0006-drive-notes-storage-backend-and-indexing.md), and uses that fallback for the assignment when the rerun passes. The rerun's result is the check's result, so a provider that also fails without conditions is still refused. The server log records the step that showed the problem, which of the three it was, and the provider's HTTP status and error code.

A 412 is the provider's mistake only while the object still has the version the request named. Outpost reads the object again before deciding. When the version changed, another writer got there first, the refusal was right, and the check fails without the rerun. HTTP 409 means the provider saw another operation on the key, which is no mistake either, so it fails the check the same way. A 501 on a plain request also fails the check.

A check that fails has not shown that conditions work. When an earlier check moved the assignment to the fallback, a failed one leaves it there, so a write already under way still compares versions itself.

The write check does not test multipart completion. Outpost tests that before an upload too large for one `PutObject` (5 GiB), against a reserved object under `.outpost/`. A provider that completes a multipart upload its condition should have refused (iDrive e2 does) moves the assignment to the same fallback. That finding is kept in memory beside the write check's result and lasts until Outpost restarts. An upload that starts on the fallback completes on it, whatever a write check finds while its parts are sent.

## Tried and dropped

- **Refusing a provider that carried out a write its condition should have stopped.** The check used to fail there, because such a provider can't be trusted with conditions. The fallback sends none, so it is as safe on that provider as on one that answers 501, and refusing it only kept usable storage out of reach (#458).
