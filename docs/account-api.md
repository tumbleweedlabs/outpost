# Phase 0 account API and recovery

Generate the full OpenAPI contract with `outpost openapi dump`. Web session mutations require the same-origin CSRF headers used by the existing session API. Sensitive mutations also require a session verified within the last 15 minutes by sign-in or `POST /api/v1/auth/step-up`.

| Route | Behavior |
| --- | --- |
| `GET /api/v1/me/capabilities` | Discover Workspace limits and available features. Flags for the DAV server, uploads, previews, Share Links and quotas are disabled until those features ship. |
| `GET/PATCH /api/v1/me/preferences` | Read preferences and their ETag or patch appearance fields. PATCH accepts an optional `If-Match`. |
| `PUT /api/v1/me/preferences/shortcuts` | Replace the complete `shortcuts` action-to-binding map. An empty object restores defaults. Use the preferences ETag as `If-Match`. Missing and stale preconditions return 428 and 412, respectively. Successful writes emit a `settings` Workspace change. |
| `GET/POST /api/v1/me/app-passwords` | Page through credentials or generate a DAV App Password. Creation requires step-up and returns the secret with the label and `read_write` (default) or `read_only` access. |
| `PATCH/DELETE /api/v1/me/app-passwords/{id}` | Rename or revoke a User's own App Password. The DAV verifier accepts username or email and records successful use. |
| `GET/POST /api/v1/admin/users` | Page through Users (optionally with `search`) or create a User and Workspace directly. |
| `PATCH/DELETE /api/v1/admin/users/{id}` | Change the Admin role or suspension status, or delete the User, Workspace metadata and wrapped DEK. Audit history follows the Instance retention policy. At least one active Admin is required. Suspension revokes web sessions and App Passwords and disconnects open event streams. |
| `GET/POST /api/v1/admin/invites` | Page through invites or issue a 72-hour link for an email address. `DELETE /api/v1/admin/invites/{id}` revokes a pending invite. |
| `POST /api/v1/admin/users/{id}/reset-links` | Issue a one-hour, single-use `password` or `totp` reset link. Issuing a replacement invalidates the previous link of that kind. |
| `POST /api/v1/auth/register` | Redeem an `invite_token` with a new password and optional username/display name. The invite supplies the email. Registration by email without an invite requires open registration. |
| `POST /api/v1/auth/reset/{kind}` | Redeem a `token` and, for a password reset, supply the new `password`. Successful recovery revokes prior credentials and sessions. |
| `GET/PATCH /api/v1/admin/settings` | Read setting values and their source, lock and restart metadata. Editable settings include the Instance name, registration policy and web session durations. Environment and TOML overrides retain precedence. |
| `GET /api/v1/admin/master-key/backup-notice` | Read the warning for the current auto-generated Master Key. `POST` to the same route with `/confirm` appended records backup confirmation and dismisses the warning. |

Creation of an App Password or invite accepts an optional `Idempotency-Key`. Supply a UUID. An authorized retry with the same key and exact request body replays the original success response for 24 hours, even after the step-up window has expired. Reusing the key with different body bytes returns 422. Retry replies that contain credentials are encrypted at rest. Paginated lists use `limit` and the previous page's `next_cursor`.

Links use the configured public URL and carry tokens in URL fragments. Browser forms are tracked in #35. An API client reads the fragment and sends the token in the JSON request body. Invites and resets require no SMTP configuration.

## Offline Admin recovery

Use the same data directory and configuration as `outpost serve`. Stop the server before running recovery. The commands take an exclusive lock and fail immediately if the data directory is in use.

```sh
outpost admin enable-hybrid
outpost admin reset-password --user admin@example.com < /path/to/protected-password-file
outpost admin disable-totp --user admin@example.com
```

Pass `--config outpost.toml` to the relevant command when using a config file. `enable-hybrid` changes a SQLite-managed OIDC-only setting to hybrid. If the setting is managed by the environment or TOML, update that source to `hybrid`. Password reset and TOTP disablement target an active Admin and revoke existing credentials. Successful recovery writes an audit event with actor `cli`.
