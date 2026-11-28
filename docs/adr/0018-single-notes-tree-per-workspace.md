---
status: accepted
---

# One Notes tree per Workspace

Each Workspace has one Note Folder at `Notes/` on its active Storage Backend. Notes shows that directory tree, including its subfolders. Drive shows the same folder and lets Users manage its contents. Outpost protects the folder itself from being renamed, moved, or deleted. A bulk request that would mutate the Note Folder is rejected before any item changes.

One fixed path lets Users and Admins find the same Notes location after a Workspace storage change. New Workspaces seed only `Notes/`. Existing media and file folders remain ordinary Drive folders.

When a Storage Backend assignment changes, Outpost uses an existing `Notes/` folder with Read permission and creates it if missing when Write is available. If the path is occupied or creation is unavailable, Notes reports the attempted location and reason.

On upgrade, leave previously registered folders outside `Notes/` in place in Drive. Explain to affected Users that they can move those folders under `Notes/` to include them in the Notes tree.

This supersedes the additional Note Folder registrations in [ADR-0006](0006-drive-notes-storage-backend-and-indexing.md) and [ADR-0016](0016-drive-and-notes-web-ui-mvp-boundaries.md), and the five starter folders in [ADR-0007](0007-instance-administration-tls-observability-and-backup.md) and [ADR-0017](0017-phased-mvp-build-sequence-and-testing-strategy.md).
