# Outpost

*A small, distinctive place of refuge, connected to a much larger landscape of people, ideas, and possibilities.*

A self-hosted personal cloud for individuals, families, and small teams. Outpost brings **Mail**, **Calendar**, **Contacts**, **Tasks**, **Drive**, and **Notes** together in one private workspace you run on your own hardware.

**[User Guide (GitHub Wiki)](https://github.com/tumbleweedlabs/outpost/wiki)** · **[Install](docs/install.md)** · **[Changelog](CHANGELOG.md)** · **[Discussions](https://github.com/tumbleweedlabs/outpost/discussions)**

> **Latest release:** [v1.0.0-rc.6](https://github.com/tumbleweedlabs/outpost/releases/tag/v1.0.0-rc.6) — introduces the right-edge **Workbench** drawer (Mini Calendar, grouped Tasks list, and private on-disk **Scratchpad**), an inline multi-pill Universal Search bar with Spotlight app launching, private **Linked Email** support on Calendar events, and a ~75% cut in frontend entry JS. See the [v1.0.0-rc.6 release notes](docs/releases/v1.0.0-rc.6.md) for what's new and upgrade steps.

![Outpost workspace showing Notes alongside Mail, Calendar, Contacts, Tasks, and Drive](docs/images/outpost-workspace.png)

## The Outpost Ethos

Most of digital life happens on rented land, inside platforms built to capture your attention and turn the record of your days into someone else's business.

An outpost is something else, built out in open country, overlooking a wide landscape. It has a solid roof, a cozy workspace, and the familiar things that belong to you. It is a place to sit down with a warm cup, think clearly, and stay connected on your own terms.

### Small

Staying small is a design choice. Outpost is made for you, your family, or your small team. Software built to satisfy massive organizations eventually buries productivity beneath the very systems designed to enable it.

Owning your own space shouldn't mean devoting your life to maintaining it. Outpost is deliberately lightweight, modest in its hardware requirements, and uncomplicated to tend to.

### Distinctive

Personal software shouldn't feel like a compromise. Too many tools either feel cold and utilitarian or copy the same washed-out corporate template.

Outpost is opinionated about the details you live with every day. It is designed to draw you in and stay out of your way: calm type, generous space, and a sense that everything belongs together. What feels familiar in one place carries through to the next, and conversations stay connected to the plans and work they start.

### A place of refuge

Outpost is home to the quiet scaffolding of your life. The tools you rely on shouldn't double as an ad engine or growth funnel.

Outpost doesn't compete for your attention. It's calm, unhurried, and there when you need it. It runs on hardware you control. Everything you bring remains yours, free to take with you wherever you go.

### Connected to a larger landscape

An outpost is a secure and dependable place of your own. It offers shelter without isolation.

Outpost is built on open standards, fitting naturally into the world you already live and work in. Your choice of tools shouldn't change how you connect with others.

## Inside Outpost

| [Mail](https://github.com/tumbleweedlabs/outpost/wiki/Mail) | [Calendar](https://github.com/tumbleweedlabs/outpost/wiki/Calendar) |
| :--- | :--- |
| ![Outpost Mail showing Comfortable rows, Contacts avatars, Pin, linked tasks, and attachments](docs/images/outpost-mail.png)<br><br>An email client, not a mail server — no SMTP hosting or DNS records required. Connect Gmail, Microsoft 365, Fastmail, iCloud, Proton Mail Bridge, or any IMAP/POP3/SMTP account, with pinning, snoozing, scheduled send, Contacts avatars, and linked tasks. | ![Outpost Calendar showing a multi-calendar Week view with Birthdays and Tasks overlays](docs/images/outpost-calendar.png)<br><br>A native CalDAV server that syncs directly with Apple Calendar, DAVx⁵, and Thunderbird, and syncs two-way with Google, iCloud, Fastmail, and other DAV servers. Includes Day, Week, Month, and Agenda views, Birthdays and Tasks overlays, and private Linked Emails. |
| **[Contacts](https://github.com/tumbleweedlabs/outpost/wiki/Contacts)** | **[Tasks](https://github.com/tumbleweedlabs/outpost/wiki/Tasks)** |
| ![Outpost Contacts showing Address Books, Contact Groups, and linked tasks](docs/images/outpost-contacts.png)<br><br>A native CardDAV server and two-way sync hub for Google, iCloud, Fastmail, and standard CardDAV servers. Organize Address Books and Contact Groups, merge duplicates, import or export vCards, and link contacts directly to tasks. | ![Outpost Tasks showing Kanban Board columns, subtasks, tags, Waiting On blockers, and links](docs/images/outpost-tasks.png)<br><br>A built-in Kanban board and list view with subtasks, due and start dates, recurrence, reminders, and Waiting On blockers. Link tasks across emails, events, contacts, files, and notes, and see due tasks right on your calendar. |
| **[Drive](https://github.com/tumbleweedlabs/outpost/wiki/Drive)** | **[Notes](https://github.com/tumbleweedlabs/outpost/wiki/Notes)** |
| ![Outpost Drive showing folder navigation, file list, and Details inspector](docs/images/outpost-drive.png)<br><br>Plain files and folders on your local disk (including existing folders synced with tools like Syncthing) or in an S3-compatible bucket (Backblaze B2, MinIO, AWS, iDrive e2, etc.), with native previews, full-text search, and read-only Share Links. | ![Outpost Notes showing folders, note list, and Styled Markdown editor](docs/images/outpost-workspace.png)<br><br>A native Markdown editor with Styled and Raw views that saves ordinary `.md` files right inside your Drive storage — compatible with Obsidian and any text editor. Includes wikilinks, `#tags` shared with Tasks, Daily Notes, YAML properties, and a private Scratchpad. |

- **[Workbench](https://github.com/tumbleweedlabs/outpost/wiki/Getting-Started#workbench) & private Scratchpad:** Press `Ctrl+]` from any app on desktop to open a resizable right-edge drawer with a Mini Calendar, grouped Tasks list, and a private on-disk Markdown Scratchpad (also pinned in Notes, with one-click **Save as Note**).
- **Single-binary hosting, native SSO & MFA:** Ships as one Go binary or Docker container backed by SQLite, with built-in two-step verification (MFA), OIDC single sign-on (SSO), zero external tracking, and isolated Workspaces where Admins have no in-app UI, API, or log access to browse or read another User's content.

## Documentation

### User Guide & Administration (GitHub Wiki)

For day-to-day usage and server administration guides, see the **[Outpost Wiki](https://github.com/tumbleweedlabs/outpost/wiki)**:

- [Getting Started & Workspace Tour](https://github.com/tumbleweedlabs/outpost/wiki/Getting-Started) (including [Workbench](https://github.com/tumbleweedlabs/outpost/wiki/Getting-Started#workbench)), [Search & Command Palette](https://github.com/tumbleweedlabs/outpost/wiki/Search-and-Command-Palette), and [Keyboard Shortcuts](https://github.com/tumbleweedlabs/outpost/wiki/Keyboard-Shortcuts)
- Apps: [Mail](https://github.com/tumbleweedlabs/outpost/wiki/Mail), [Calendar](https://github.com/tumbleweedlabs/outpost/wiki/Calendar), [Contacts](https://github.com/tumbleweedlabs/outpost/wiki/Contacts), [Tasks](https://github.com/tumbleweedlabs/outpost/wiki/Tasks), [Drive](https://github.com/tumbleweedlabs/outpost/wiki/Drive), [Share Links](https://github.com/tumbleweedlabs/outpost/wiki/Share-Links), and [Notes](https://github.com/tumbleweedlabs/outpost/wiki/Notes)
- Account & devices: [Sync & Native Apps (CalDAV & CardDAV)](https://github.com/tumbleweedlabs/outpost/wiki/Sync-and-Native-Apps) and [User Settings](https://github.com/tumbleweedlabs/outpost/wiki/User-Settings)
- Administration: [Admin Guide (In-App)](https://github.com/tumbleweedlabs/outpost/wiki/Admin-Guide), [OAuth Providers](https://github.com/tumbleweedlabs/outpost/wiki/OAuth-Providers), [Storage & S3](https://github.com/tumbleweedlabs/outpost/wiki/Storage-and-S3), and [Server Configuration](https://github.com/tumbleweedlabs/outpost/wiki/Server-Configuration)

### Running an Instance

- [Install](docs/install.md) with Docker Compose or on bare metal with systemd, including the reverse proxy and TLS
- [Upgrade](docs/upgrade.md), [release notes](docs/releases/), and the [changelog](CHANGELOG.md)
- [Back up and restore](docs/backup-and-restore.md)
- [Settings reference](docs/configuration.md), every setting with its environment variable and default
- [Metrics and health checks](docs/metrics.md)
- [Outbound SMTP and storage warnings](docs/outbound-smtp.md)
- [Account API and Admin recovery guide](docs/account-api.md)
- [Release checklist](docs/release-checklist.md), for maintainers

## Support and contributions

- **Questions and ideas:** Start a thread in [GitHub Discussions](https://github.com/tumbleweedlabs/outpost/discussions) for setup help, tips, or feature ideas.
- **Bug reports and feature requests:** Open a [GitHub Issue](https://github.com/tumbleweedlabs/outpost/issues) (check existing issues first, and include your Outpost version and deployment setup when reporting a bug).
- **Security issues:** Please do not file public issues for security vulnerabilities. Report them privately through the repository's [Security tab](https://github.com/tumbleweedlabs/outpost/security).
- **Contributing:** We welcome contributions. Pull requests are currently closed to non-contributors, so email [outpost@tumbleweedlabs.com](mailto:outpost@tumbleweedlabs.com) to become a contributor. See the [Development guide](docs/development.md) for building from source, running `make dev` or Docker locally, running tests and protocol interop checks, and updating the OpenAPI contract.

## License

Outpost is licensed under the [Apache License 2.0](LICENSE).

---

Created in [T3 Code](https://t3.codes).
