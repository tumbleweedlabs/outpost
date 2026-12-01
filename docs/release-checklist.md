# Release checklist

Checks a person runs before tagging a release, and before landing a major
protocol change
([ADR-0017](adr/0017-phased-mvp-build-sequence-and-testing-strategy.md)).
Automated CI cannot drive these apps. Record each run in the results table at
the end of its section, and link the table from the release notes in
`docs/releases/`.

## Docker image

Day-to-day work and review run from source with `make dev`, so nothing before
the release builds the image. Build and smoke-test it once, on the commit
being tagged: run the **Docker smoke** GitHub Actions workflow, or
`bash scripts/test-docker.sh` locally (README, "Docker").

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
