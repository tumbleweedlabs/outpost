---
status: accepted
---

# Verify Workspace S3 permissions before switching storage

An active S3 Workspace assignment requires Read. An Admin can enable Write for uploads and edits, and can enable Delete only while Write is enabled. Turning Write off clears and disables Delete in the form. Apply the same dependency on the server.

S3 Trash moves depend on making a recovery copy and removing the original. Require both Write and Delete for Trash, and for renames and moves that write to a new location and remove the old one. Check each action against both the Admin's settings and the provider's verified permissions.

An assignment becomes active after the destination verifies Read and the permissions the Admin enabled. A failed check leaves the current assignment active and reports which operation failed. This lets an Admin deliberately choose a narrower assignment and know what will work before Drive and Notes switch to it.
