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
