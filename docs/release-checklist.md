# Release checklist

Checks a person runs before tagging a release, and before landing a major
protocol change
([ADR-0017](adr/0017-phased-mvp-build-sequence-and-testing-strategy.md)).
Automated CI cannot drive these apps. Record each run in the results table at
the end of its section, and link the table from the release notes in
`docs/releases/`.

## Docker image and upgrade, on x86-64

Releases are built on an arm64 Mac, and most Instances run on x86-64. Once
per release, on the commit being tagged, run the **Release checks** GitHub
Actions workflow. It runs on GitHub's x86-64 Linux machine and never on a PR
or a push:

```sh
gh workflow run release-checks.yml --ref release-branch \
  -f previous=v0.3.0-beta -f version=0.4.0
```

`--ref` is the branch or tag that holds the commit being tagged, `previous`
is the last release's tag or commit, and `version` is the new version with
no `v`. GitHub only offers a workflow started by hand once its file is on
`master`.

- **Docker image** builds the image and runs `bash scripts/test-docker.sh`
  on it (README, "Docker").
- **Upgrade from the last release** builds the last release from `previous`,
  builds the candidate the way the published binary is built, and runs
  `scripts/test-release-upgrade.py` with `--expect-mail`: upgrade, roll back
  to the pre-migration snapshot, upgrade again.
  A release with no new migrations takes no snapshot, so the last release
  then runs on the same data instead.

Day-to-day work and review run from source with `make dev`, so nothing
before the release builds the image. Both scripts also run locally, but a
run on this Mac does not exercise the x86-64 build.

## Publish to the VPS

One Instance on the VPS always runs the newest release. It is a beta
environment that real devices can reach, and it keeps its data from one
release to the next, so each release upgrades data that earlier releases
wrote. Day-to-day review stays on the Mac's live Instance.

Publishing the GitHub Release starts the **Publish release** workflow
(`.github/workflows/publish-release.yml`). It needs the Release to carry
`outpost-<tag>-linux-amd64.docker.tar.gz`, holding the image tagged
`outpost:<tag>`, and a `SHA256SUMS` that lists it. The workflow:

1. Pushes that image to `ghcr.io/tumbleweedlabs/outpost` as `<tag>` and as
   `release`. It rebuilds nothing. It then asks GHCR what both tags point
   at and fails unless both are the image it pushed.
2. Checks every setting below, then stops the Instance on the VPS and
   archives its data volume to
   `~/outpost-backups/<volume>/outpost-<UTC time>-before-<tag>.tar.gz`
   (`scripts/vps-backup`). The newest three archives are kept. A failed backup
   starts the Instance again and ends the run. A volume name that does not
   exist ends the run before anything is stopped.
3. Calls Coolify's deploy webhook, which pulls `release` and starts it on the
   same volume. Outpost saves its own copy of the database before it applies
   a new migration (README, "Upgrading").
4. Waits until `/api/v1/meta` at the Instance's address reports the released
   version. When it does not within 15 minutes, the run fails and the old
   container is started again, unless a container is already running on the
   data. When Coolify has already removed the old container, that step fails
   too and says nothing is running: start the Instance in Coolify.

After each release:

- [ ] The **Publish release** run for the tag is green.
- [ ] The Instance opens and you can sign in with the account you already
      had. Data from before the release is still there.

To publish a release that already exists, or to put an older one back, start
the run by hand. GitHub only offers that once the workflow file is on
`master`:

```sh
gh workflow run publish-release.yml -f tag=v0.3.0-beta
```

Putting an older release back loads its image on the current data. Outpost
does not undo migrations, so restore the backup taken before the newer
release first.

### One-time setup

Menu names move between Coolify versions; follow the closest match.

In Coolify:

1. Add a registry login for `ghcr.io` on the server, with a GitHub token
   that has the `read:packages` scope. The image is private.
2. Create an application from a Docker image, `ghcr.io/tumbleweedlabs/outpost`
   with the tag `release`, listening on port 8080.
3. Give it the Instance's domain with `https://`, so Coolify's proxy gets the
   certificate.
4. Add one persistent volume mounted at `/var/lib/outpost`. It holds the
   database, the Master Key and the Drive files. Never remove it or mount a
   new one in its place: that is a fresh Instance.
5. Set `OUTPOST_PUBLIC_URL` to the same `https://` address. Set
   `OUTPOST_TRUSTED_PROXIES` to the proxy's address as the container sees it
   (README, "Docker").
6. Turn off any option that starts the new container before the old one
   stops. Outpost locks its data folder, so a second container on the same
   volume fails to start.
7. Create an API token with the `deploy` permission only, and copy the
   application's deploy webhook address.
8. Deploy the application once by hand. The workflow backs up a volume that
   exists, so the first install is not its job.

On the VPS, as a user that may run `docker`: add an SSH key made for this
workflow to `~/.ssh/authorized_keys`, and find the volume's real name with
`docker volume ls` once the application has been deployed the first time.
Coolify adds its own prefix to the name you gave.

In the GitHub repository, under **Settings → Secrets and variables →
Actions**:

| Kind     | Name                  | Value                                                         |
| -------- | --------------------- | ------------------------------------------------------------- |
| Variable | `VPS_OUTPOST_URL`     | The Instance's address, such as `https://cloud.example.com`   |
| Variable | `VPS_DATA_VOLUME`     | The Docker volume's name on the VPS                           |
| Variable | `VPS_SSH_HOST`        | The VPS's host name or IP address                             |
| Variable | `VPS_SSH_USER`        | The user to connect as                                        |
| Variable | `VPS_SSH_PORT`        | The SSH port, when it is not 22                               |
| Secret   | `VPS_SSH_KEY`         | The private half of the workflow's SSH key                    |
| Secret   | `VPS_SSH_KNOWN_HOSTS` | The VPS's host key lines (see below)                          |
| Secret   | `COOLIFY_DEPLOY_URL`  | The application's deploy webhook address, `https://` only     |
| Secret   | `COOLIFY_TOKEN`       | The Coolify API token                                         |

For `VPS_SSH_KNOWN_HOSTS`, use the key your own machine already trusts for
the VPS: `ssh-keygen -F <host>` prints its lines (`ssh-keygen -F
'[<host>]:<port>'` for a port other than 22). A key fetched fresh with
`ssh-keyscan` proves nothing until its fingerprint matches the one
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` prints on the VPS itself.

Set `VPS_OUTPOST_URL` last. Until it is set, the workflow pushes the image
and skips the VPS. Once it is set, every other setting must be there, and a
run that finds one missing fails before it touches the VPS.

### Restore a backup

On the VPS, with the Instance's container stopped in Coolify:

```sh
docker run --rm --user 0:0 --entrypoint sh \
  -v <volume>:/data -v ~/outpost-backups/<volume>:/backup:ro \
  ghcr.io/tumbleweedlabs/outpost:<tag the backup was taken before> \
  -c 'tar -tzf /backup/<archive> >/dev/null && find /data -mindepth 1 -delete && tar -xzf /backup/<archive> -C /data'
```

The command reads the whole archive before it deletes anything, so a wrong
name or a damaged archive leaves the volume as it was.

Then set the application's image tag in Coolify to the release that wrote
that data and deploy it. The archive holds everything in the volume except
`cache/previews`, which Outpost rebuilds. The backups sit on the VPS's own
disk: they undo a bad upgrade, and they do not survive losing the VPS.

## Calendar and contacts apps (CalDAV and CardDAV)

`make test-interop` (README, "DAV interop") already runs Radicale and
vdirsyncer. This section covers the apps people use every day: Apple Calendar
and Contacts on macOS and iOS, DAVx⁵ on Android, and Thunderbird.

### Before you start

1. Run the release candidate with an HTTPS `OUTPOST_PUBLIC_URL` that the
   devices can reach. iOS and macOS refuse plain HTTP accounts unless you
   override them, so test the setup people will really use.
2. Sign in as a test User. In Calendar, create a Calendar called `Interop`
   with one all-day event and one weekly event. In Contacts, create an Address
   Book called `Interop` with two Contacts, one of them with a photo, and a
   Contact Group holding one of them.
3. In **Settings → Security → App Passwords**, create one App Password per
   app. Copy the server URL and username shown there.
4. Note the app and OS versions. They go in the results table.

### Apple Calendar and Contacts (macOS and iOS)

Add the account as a CalDAV account and again as a CardDAV account. On macOS
use **System Settings → Internet Accounts → Add Other Account**. On iOS use
**Settings → Apps → Calendar (or Contacts) → Accounts → Add Account → Other**.
Use **Advanced** or **Manual** setup with the server URL, username and App
Password. Menu names move between OS versions; follow the closest match.

- [ ] Setup finds the account from the server URL alone, without a full
      collection path.
- [ ] The `Interop` Calendar appears with its Outpost color. The weekly event
      repeats.
- [ ] An event created in Apple Calendar appears in Outpost. Edits to its
      time and title, and its deletion, show in Outpost after a refresh.
- [ ] An event created or edited in Outpost appears in Apple Calendar after it
      refreshes.
- [ ] Editing one occurrence of the weekly event in Apple Calendar changes
      only that occurrence in Outpost.
- [ ] Renaming or recoloring the Calendar in Apple Calendar shows in
      Outpost, and the other way round.
- [ ] Both Contacts appear in Apple Contacts with the photo. The Group shows
      as a group with its member.
- [ ] A Contact created, edited or deleted in Apple Contacts shows in
      Outpost, and the other way round.
- [ ] Adding a Contact to the Group in Apple Contacts adds the membership in
      Outpost.
- [ ] Edit the same event in Outpost and, before it refreshes, in Apple
      Calendar. Outpost refuses Apple's stale save, and Apple reloads the
      event instead of overwriting the Outpost edit.
- [ ] Revoking the App Password in Outpost makes Apple ask for a new
      password.

### DAVx⁵ (Android)

Choose **Login with URL and user name** with the server URL, username and App
Password. Sync to the phone's calendar and contacts apps.

- [ ] DAVx⁵ finds both the `Interop` Calendar and the `Interop` Address Book
      from the server URL.
- [ ] Events, the weekly series and Contacts with the photo show in the
      phone's apps.
- [ ] Creating, editing and deleting an event and a Contact on the phone
      shows in Outpost after a DAVx⁵ sync.
- [ ] Changes made in Outpost reach the phone on the next DAVx⁵ sync.
- [ ] With the Address Book's group setting on **Groups are separate
      vCards**, the Group and its member appear. A membership change on the
      phone shows in Outpost.
- [ ] A second sync with no changes reports nothing to do. Check the DAVx⁵
      sync log or debug info.
- [ ] Revoking the App Password makes DAVx⁵ report an authentication error.

### Thunderbird

Add a calendar with **New Calendar → On the Network** and an address book with
**New Address Book → Add CardDAV Address Book**. Enter the server URL and
username, then the App Password when asked.

- [ ] Thunderbird finds the `Interop` Calendar and Address Book from the
      server URL.
- [ ] Events, the weekly series and Contacts show. Thunderbird may leave out
      the photo, but the photo must survive an edit made in Thunderbird.
- [ ] Creating, editing and deleting an event and a Contact in Thunderbird
      shows in Outpost, and the other way round.
- [ ] Fields Thunderbird does not show (the photo, custom labels) are still in
      Outpost after a Thunderbird edit.

### Results

| Date | Release | App and version | OS and version | Tester | Result | Notes |
| ---- | ------- | --------------- | -------------- | ------ | ------ | ----- |
| | | Apple Calendar | macOS | | | |
| | | Apple Contacts | macOS | | | |
| | | Apple Calendar | iOS | | | |
| | | Apple Contacts | iOS | | | |
| | | DAVx⁵ | Android | | | |
| | | Thunderbird | | | | |

Write a failure up as a GitHub issue labeled `needs-triage` and link it in
**Notes**.

## Provider accounts (Sync Connections)

`make test-interop` syncs with a local Radicale server, and the Go suite
fakes Google. This section runs the same flows against real accounts. Use
test accounts with nothing you'd miss, because the checks edit and delete on
the provider.

### Before you start

1. Use the same HTTPS release candidate as above. For instant Google
   updates, its `OUTPOST_PUBLIC_URL` must be on a public host name.
2. In Google Cloud, create an OAuth client for a web application. Add
   `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback` as a redirect URI,
   and turn on the Google Calendar API and the People API. As an Admin in
   **Settings → Sync & DAV**, add a Google OAuth application with its client
   ID and secret.
3. On a Google test account, create a Calendar called `Interop` with one
   event and a weekly event that has a Meet link and a guest. From a second
   Google account, invite the test account to an event so it has an
   invitation to answer. Create a contact label (Contact Group) with two
   contacts, one of them with a photo.
4. On a second provider (iCloud with an app-specific password, Fastmail, or
   another CalDAV/CardDAV server), create a Calendar and an Address Book
   called `Interop` with one event, one weekly event, and two Contacts in a
   group.
5. Note the provider and the account type. They go in the results table.

### Google Calendar and Contacts

- [ ] **Connect an account** with Google signs in, lists the Calendars and Google Contacts,
      and follows the ones you pick. They arrive with their Google names and
      colors.
- [ ] The weekly event repeats, and its Meet link and guests show.
- [ ] An event created, edited or deleted in Outpost shows in Google
      Calendar, and the other way round after **Sync now**.
- [ ] Answering an invitation in Outpost shows your reply in Google.
- [ ] With instant updates on (Admin, **Settings → Sync & DAV**), an edit in
      Google Calendar shows in Outpost within a minute without **Sync now**.
- [ ] A contact created, edited or deleted in Outpost shows in Google
      Contacts, and the other way round. Fields Outpost doesn't show are still
      on Google after an Outpost edit.
- [ ] The Google label shows as a Contact Group. Creating, renaming and
      deleting a group, and adding or removing a member, in Outpost shows in
      Google, and the other way round. Deleting the group keeps its contacts.
- [ ] Adding or changing the photo of a Google contact, in Outpost or from
      a native app over CardDAV, is refused, and the contact keeps its Google
      photo.
- [ ] Turning on the read-only switch for the account stops Outpost edits
      from reaching Google, and Outpost says why.
- [ ] Revoking Outpost's access in the Google account makes the connection
      ask to reauthorize. **Reauthorize** brings it back without duplicates.

### CalDAV and CardDAV account

- [ ] **Connect an account** with the provider finds the account from the provider's
      server URL and lists both the Calendar and the Address Book.
- [ ] Events, the weekly series, Contacts and the group arrive.
- [ ] An event and a Contact created, edited or deleted in Outpost show in
      the provider's own app, and the other way round after **Sync now**.
- [ ] Adding a Contact to the group in Outpost shows in the provider's app.
- [ ] Turning on the read-only switch for the Address Book stops Outpost
      edits from reaching the provider.

### Sync Conflicts

Use either account. Edit an item on the provider, then edit the same item in
Outpost before Outpost syncs again. Outpost checks about every 3 minutes
while it is open, so be quick, or turn off instant Google updates first.

- [ ] The conflict count appears and opens the conflict drawer. It shows
      the changed fields side by side.
- [ ] **Keep remote** keeps the provider's version in Outpost.
- [ ] **Overwrite remote with my edit** sends the Outpost version to the
      provider.
- [ ] **Duplicate as a separate item** keeps both.
- [ ] With the account set to let the remote (or the local) copy win, the
      next conflict settles itself the chosen way.

### Native apps on synced collections

- [ ] A followed Google or CalDAV Calendar doesn't show in a native app until
      you turn on DAV access for it in **Settings → Sync & DAV**. Then it does.
- [ ] An edit made in the native app reaches the provider.

### Disconnect

- [ ] **Disconnect** on each account counts the events and Contacts it
      affects. Keeping local copies leaves them as ordinary Calendars and
      Address Books. Nothing is deleted on the provider.

### Results

| Date | Release | Provider and account type | Area | Tester | Result | Notes |
| ---- | ------- | ------------------------- | ---- | ------ | ------ | ----- |
| | | Google | Calendar | | | |
| | | Google | Contacts and Contact Groups | | | |
| | | | CalDAV and CardDAV | | | |
| | | | Sync Conflicts | | | |
| | | | Native apps and Disconnect | | | |
| 2026-11-30 | v0.2.0-alpha (`fixes/v0.2` at `7e9ac00`) | iCloud, app-specific password | CalDAV and CardDAV | Andrew | PASS | Connecting failed until [#300](https://github.com/tumbleweedlabs/outpost/issues/300). Connected, and events and Contacts created, edited and deleted on each side reached the other. Group membership and the read-only switch not checked. |
| 2026-11-30 | v0.2.0-alpha (`fixes/v0.2` at `7e9ac00`) | iCloud, app-specific password | Sync Conflicts | Andrew | PASS | Keep remote, Overwrite remote and Duplicate. The automatic remote-wins and local-wins settings not checked. |
| 2026-11-30 | v0.2.0-alpha (`fixes/v0.2` at `7e9ac00`) | iCloud, app-specific password | Native apps and Disconnect | Andrew | Disconnect PASS | Disconnect counted the affected items and kept local copies. DAV access to a followed collection from a native app not checked. |

Write a failure up as a GitHub issue labeled `needs-triage` and link it in
**Notes**.

## Mail accounts

`make test-interop` (README, "Protocol interop") already tests Outpost's mail
client against Dovecot and Mailpit, and the Chromium suite drives a local fake
mail server. This section runs Mail against real providers and checks that
other mail apps see what Outpost does. The checks send, move and delete real
mail, so use test mailboxes or a folder of mail you don't need, and send only
to addresses you own.

Never paste a mail password, app password or OAuth secret into chat, an issue,
a test or the repository. Type it into **Settings → Mail** on the Instance
being tested. If an agent is running the Instance for you, it asks for the
password through a private secret prompt, not in chat.

### Before you start

1. Use the same HTTPS release candidate as above, with a public host name if
   you want to test Gmail sign-in from a phone.
2. **Gmail sign-in.** In Google Cloud, use the OAuth client from "Provider
   accounts", or create one for a web application with
   `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback` as a redirect URI. On the
   OAuth consent screen, add the `https://mail.google.com/` scope and add the
   test Gmail account as a test user. As an Admin, add the Google OAuth
   application in **Settings → Sync & DAV → Provider sign-in (OAuth)** if it
   isn't there yet. One Google application serves Calendar, Contacts and Mail.
3. **Microsoft 365 sign-in (optional).** In the Microsoft Entra admin center,
   register an application for "Accounts in any organizational directory
   and personal Microsoft accounts" with a web redirect URI of
   `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback`, give it the delegated
   permissions `IMAP.AccessAsUser.All`, `SMTP.Send` and `offline_access`, and
   create a client secret. SMTP AUTH must be allowed for the test mailbox. Add
   it as a Microsoft 365 application in **Provider sign-in (OAuth)**.
4. **App passwords.** Create an app-specific password for the Fastmail
   account (Settings → Privacy & Security → App passwords, with IMAP and SMTP
   access) and for the iCloud account (account.apple.com → Sign-In and
   Security → App-Specific Passwords).
5. In each mailbox, have at least: one unread message, one conversation with
   a reply, one message with a PDF attachment, one calendar invitation from
   another account you own, and one HTML message from another account you
   own that shows an image from a web address (for example a newsletter you
   forward to yourself). In one IMAP mailbox, also keep a message older than
   the local copy window (90 days by default) that holds a word no newer
   message has, and note that word.
6. Sign in to the same mailboxes in Thunderbird on a computer and in a phone's
   mail app (Apple Mail on iOS, or Gmail or another IMAP app on Android).
   These are the "other apps" below.
7. Note each provider, sign-in method and app version for the results table.

### Connect each account

In **Settings → Mail → Add a Mail Account**, pick the preset and enter the
address. For a password or app password, use **Test connection** before
**Add account**. Gmail and Microsoft 365 with OAuth have no Test connection
button: **Continue to Google sign-in** or **Continue to Microsoft sign-in**
checks the account while adding it.

- [ ] **Gmail with OAuth.** Choose Gmail and **Continue to Google sign-in**. Google
      asks for mail access, returns to Outpost, and the account is added with
      no password typed into Outpost. Pass: the Inbox lists the same newest
      messages Gmail's own web app shows.
- [ ] **Fastmail with an app password.** Choose Fastmail; the server
      settings fill in. Pass: the connection test passes and the Inbox
      matches Fastmail's web app.
- [ ] **iCloud with an app-specific password.** Choose iCloud. Pass: the
      connection test passes and the Inbox matches iCloud Mail on the web.
- [ ] **Your own IMAP account (Generic IMAP/SMTP).** Enter the incoming and
      outgoing servers, ports and security from your provider's help page.
      Pass: the connection test passes, the folder tree matches your provider
      (Sent, Drafts, Trash, Spam and Archive show with their roles; if one
      is wrong, fix it under the account's folder roles), and the Inbox
      matches.
- [ ] **POP3.** Choose POP3/SMTP on an account that allows POP3 (Gmail,
      for example, once POP is on in Gmail's settings). Leave **Mail left on
      the server** on **Leave it on the server**. Pass: messages download
      into the local Inbox, and after **Sync now** on the account nothing is
      duplicated and the messages are still on the server (look in the
      provider's web app).
- [ ] **Microsoft 365 with OAuth (optional).** Choose Microsoft 365 and
      **Continue to Microsoft sign-in**. Pass: the account is added with no password and the Inbox matches
      Outlook on the web.
- [ ] A wrong password is refused by **Test connection** with a message that
      names the sign-in as the problem, and nothing is saved.

### Read, triage and send

Run these on at least one OAuth account and one app-password account.

- [ ] Opening an unread message marks it read after a short pause. Pass:
      it shows as read in Thunderbird and on the phone within a few minutes.
- [ ] Open the prepared HTML message. Pass: it shows with its layout, its
      web image stays blocked, and choosing **Load images** shows it.
- [ ] Flag a message, archive one, move one to a folder with `V`, and delete
      one. Pass: each change shows in Thunderbird and on the phone, and in the
      provider's web app.
- [ ] Do the same four actions in Thunderbird or on the phone. Pass: Outpost
      shows each one within a few minutes, or at once while the Inbox is open
      on an account that supports `IDLE`.
- [ ] A new message sent to the account from another address appears in
      Outpost without a reload, and the unread count on the rail goes up.
- [ ] Write a message to an address you own and send it. Undo it within the
      Undo delay, then send it again. Pass: the recipient gets exactly one
      copy, and the sent message is in the provider's Sent folder once (look
      in Thunderbird or the web app).
- [ ] Reply and Reply all. Pass: the recipient's mail app threads the reply
      under the original.
- [ ] Start a message and leave it without sending. Pass: it appears in the
      provider's Drafts folder in Thunderbird, and disappears from there once
      sent from Outpost.
- [ ] Schedule a send a few minutes ahead, and snooze a conversation until a
      few minutes ahead. Pass: the message goes out at that time, and the
      conversation comes back to the Inbox as unread.
- [ ] Search finds a message by sender, subject and a word in its body, and
      **Search older mail on server** finds the older prepared message: a
      search for its noted word finds nothing locally, and the button then
      lists it.
- [ ] **Command Palette.** Typing a sender's name in the Command Palette
      lists the message under Email, and choosing it opens it.

### Drive, Contacts and Calendar

- [ ] **Save to Drive** on the PDF attachment puts it in the Drive folder you
      pick, where it previews.
- [ ] Attach a Drive file to a new message and send it. Pass: the recipient
      gets the file intact.
- [ ] Adding a sender to Contacts creates the Contact. Typing their name in
      To suggests them first.
- [ ] Open the invitation. **Accept** on its card adds the event to the
      Calendar you chose. Pass: the organizer's account receives an
      "Accepted" reply.
- [ ] On a local Outpost Calendar, create an event with your other address
      as a guest and send the invitation. Pass: it arrives there as an
      invitation that mail app can answer. Cancelling the event sends a
      cancellation that removes it from that app's calendar.

### POP3 retention

- [ ] Change the POP3 account to **Delete it from the server after** one
      day and check the next day, or to **Delete it from the server once
      downloaded**. Pass:
      the messages stay in Outpost and are gone from the server (the
      provider's web app or Thunderbird over POP3 no longer sees new copies).
- [ ] With either delete setting on, **Remove account** on the POP3
      account warns that its mail is only in Outpost before it deletes
      anything.

### Reconnect and remove

- [ ] Revoke Outpost's access in the Google account (or change the app
      password on another provider). Pass: Outpost pauses the account, shows
      **Reconnect** in every open tab, and sync resumes after you sign in
      again, with no duplicate messages.
- [ ] **Remove account** on an IMAP account. Pass: its mail leaves Outpost, and the mailbox
      in Thunderbird and on the phone is unchanged.

### Results

| Date | Release | Provider and sign-in | Area | Tester | Result | Notes |
| ---- | ------- | -------------------- | ---- | ------ | ------ | ----- |
| | | Gmail, OAuth | Connect | | | |
| | | Fastmail, app password | Connect | | | |
| | | iCloud, app-specific password | Connect | | | |
| | | Own IMAP account | Connect | | | |
| | | POP3 | Connect and retention | | | |
| | | Microsoft 365, OAuth (optional) | Connect | | | |
| | | | Read, triage and send | | | |
| | | Thunderbird | Sees Outpost's changes | | | |
| | | Phone mail app | Sees Outpost's changes | | | |
| | | | Drive, Contacts and Calendar | | | |
| | | | Reconnect and remove | | | |

Write a failure up as a GitHub issue labeled `needs-triage` and link it in
**Notes**.
