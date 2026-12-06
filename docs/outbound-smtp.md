# Outbound SMTP and storage warnings

Outbound SMTP is the mail server the Instance itself sends email through. It is
optional and off until you set it up. Outpost uses it for two things only:

- a test email, to check the settings work;
- storage warning emails, when a Workspace nears or passes its storage
  threshold.

Invites and password-reset links are never emailed. Admins copy them and pass
them on. Outbound SMTP is separate from the Mail Accounts Users connect in
Email: those send through each User's own provider.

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
5. Under **Test delivery**, press **Send test email**. It goes to your own
   Admin address and shows the mail server's reply, so a rejected login or
   sender shows up straight away.

Changes take effect at once, with no restart. The password is stored
encrypted.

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
