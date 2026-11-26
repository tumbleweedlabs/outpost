# Outpost

Self-hostable personal workspace and productivity suite unifying Email, Drive, Notes, Calendar, and Contacts.

## Language

**Instance**:
A single self-hosted Outpost deployment serving one or more Users.
_Avoid_: Server, tenant, installation

**User**:
A person with an account on an Instance who owns a private Workspace.
_Avoid_: Member, account

**Workspace**:
A User's private area on an Instance containing their Drive, Notes, Mail Accounts, Calendars, and Contacts.
_Avoid_: Space, home, profile

**Share Link**:
A URL granting access to a specific Drive item or Note to someone outside the owner's Workspace.
_Avoid_: Public link, guest share

**Mail Account**:
An external IMAP, POP, and/or SMTP mailbox configuration connected to a User's Workspace.
_Avoid_: Inbox, email profile, account

**Storage Backend**:
The underlying plain-file storage location (local filesystem or S3-compatible bucket) backing Drive and Notes for an Instance or Workspace.
_Avoid_: Vault, blob store, filesystem driver
