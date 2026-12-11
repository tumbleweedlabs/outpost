# Outbound SMTP and email delivery

Outbound SMTP is the mail server the Instance itself sends email through. It is
optional and off until you set it up. When configured, Outpost uses it for:

- **test emails**, to check the settings work;
- **storage warnings**, when a Workspace nears or passes its storage threshold;
- **invites and invite renewals**, when an Admin creates or renews an invite;
- **Admin password and 2FA (TOTP) reset links**, when an Admin issues one for a User;
- **self-service password resets**, when a signed-out User uses **Forgot password?** on `/login`.

Without outbound SMTP, nothing is emailed and invite and reset links remain
copyable links that Admins hand off directly. Outbound SMTP is separate from the
Mail Accounts Users connect in Email: those send through each User's own
provider.

## Set it up in Admin

1. Open Admin **Email delivery**.
2. Fill in **SMTP host**, **Port**, **From address**, and the username and
   password your mail provider gave you for sending.
3. Choose the **Connection security**:
   - **STARTTLS** (the default) for port 587;
   - **TLS** for port 465;
   - **Local relay**, under **Advanced**, sends without encryption to a mail
     relay on the same machine (`127.0.0.1`, `::1` or `localhost`). Outpost
     refuses any other address in this mode.
4. Save. Outpost asks you to confirm it is you first.
5. Press **Send test**. It goes to your own Admin address and shows the mail
   server's reply, so a rejected login or sender shows up straight away.

Changes take effect at once, with no restart. The password is stored encrypted
under the Instance data encryption key (DEK).

## Set it up with settings

The same values can come from environment variables or `outpost.toml`
([settings reference](configuration.md#outbound-smtp)). A value set this way
is locked in Admin.

| Setting | Default | What it does |
| ------- | ------- | ------------ |
| `OUTPOST_SMTP_HOST` | empty | Mail server name. Empty turns outbound email off |
| `OUTPOST_SMTP_PORT` | `587` | Mail server port |
| `OUTPOST_SMTP_SECURITY` | `starttls` | `tls`, `starttls` or `local_bridge` (the local relay) |
| `OUTPOST_SMTP_USERNAME` | empty | Sign-in name, if the server needs one |
| `OUTPOST_SMTP_PASSWORD` | empty | Sign-in password |
| `OUTPOST_SMTP_FROM_ADDRESS` | empty | The address emails come from |

Both a host and a From address are needed before Outpost sends anything.

## Invites, reset links, and forgot password

Admin invite creation (`POST /api/v1/admin/invites`), invite renewal
(`POST /api/v1/admin/invites/{id}/renew`), and Admin password or 2FA reset links
(`POST /api/v1/admin/users/{id}/reset-links`) always return the copyable
single-use `#token=...` link. When outbound SMTP is configured, `send_email`
defaults to `true` so Outpost also queues a background email job, and every
response reports `email_delivery.status`:

- `queued` — Outpost queued an email job in the same database transaction as the link;
- `skipped` — the Admin passed `send_email: false` (unchecked email delivery);
- `not_configured` — outbound SMTP is not configured.

Account emails run as durable I/O background jobs with up to 3 attempts (failing
immediately on permanent errors such as bad SMTP credentials, blocked
destinations, or 5xx rejections):

| Job kind | Trigger | Audit actions |
| --- | --- | --- |
| `auth.send_invite_email` | Invite created or renewed with email delivery on | `admin.invite_email_sent`, `admin.invite_email_failed` |
| `auth.send_password_reset_email` | Admin password reset link or self-service **Forgot password?** request | `admin.password_reset_email_sent`, `admin.password_reset_email_failed` |
| `auth.send_totp_reset_email` | Admin 2FA (TOTP) reset link | `admin.totp_reset_email_sent`, `admin.totp_reset_email_failed` |

Each job stores the recipient address and single-use `#token=...` URL encrypted
under the Instance DEK (never plaintext in `jobs.payload_json`). Right before
handing the message to SMTP, the worker re-checks that SMTP is still configured,
the invite or reset link is still valid and unexpired (and matches its `source`),
and for resets that the User is still active (and has a local password with
built-in login enabled for self-service requests). Once the job finishes,
no-ops, fails permanently, or is cancelled, Outpost wipes `payload_json` to `{}`.
Because a failed job's encrypted link payload is wiped for safety, fix the SMTP
settings and renew the invite or issue a fresh reset link instead of retrying
the cleared job.

Self-service **Forgot password?** on `/login` (`POST /api/v1/auth/password-reset/request`)
has no separate toggle: `GET /api/v1/meta` reports `forgot_password_enabled: true`
automatically whenever the Instance is initialized, built-in login is active
(`built_in` or `hybrid`, never `oidc_only`), and outbound SMTP is configured.
Turning SMTP off or switching to `oidc_only` disables it at once. Self-service
links carry `source = 'self'` and never overwrite an active Admin-issued reset
link (`source = 'admin'`). See [Account API and Admin recovery](account-api.md)
for full endpoint schemas and rate limits.

## Storage warnings

Each Workspace has a storage threshold: the Instance default from Admin
**Storage**, or a per-User value set in Admin **Users & invites**. With no threshold,
nothing is ever warned about. Details are in
[Drive storage usage and thresholds](account-api.md#drive-storage-usage-and-thresholds).

When a Workspace's files reach 85% of its threshold, and again at 100%:

- the User sees a banner in the app, and Admins see it too;
- if Outbound SMTP is set up, Outpost emails the Workspace's owner and every
  active Admin.

Each crossing sends one email. When usage drops back below the mark, the
warning clears, and crossing it again sends a new one.

Uploads are never blocked, at 100% or above. Files can also arrive from outside
Outpost (Obsidian, Syncthing or direct disk writes), so a threshold is a
warning and not a limit.

If a warning email fails to send, it shows as a failed job on the Admin
**Background jobs** screen. Fix the SMTP settings, then press **Retry** on the job.
