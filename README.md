# Outpost

A self-hosted personal cloud for individuals, families, and small teams. Outpost brings **Mail**, **Calendar**, **Contacts**, **Tasks**, **Drive**, and **Notes** together in one private workspace you run on your own hardware.

**[User Guide (GitHub Wiki)](https://github.com/tumbleweedlabs/outpost/wiki)** · **[Install](docs/install.md)** · **[Changelog](CHANGELOG.md)** · **[Discussions](https://github.com/tumbleweedlabs/outpost/discussions)**

> **Latest release:** [v1.0.0-rc.5](https://github.com/tumbleweedlabs/outpost/releases/tag/v1.0.0-rc.5) — adds **Tasks** as Outpost's sixth app (Kanban board, List view, subtasks, scheduling, recurrence, blockers, reminders, floating Task List, and cross-app links). See the [v1.0.0-rc.5 release notes](docs/releases/v1.0.0-rc.5.md) for what's new and upgrade steps.

![Outpost workspace showing Notes alongside Mail, Calendar, Contacts, Tasks, and Drive](docs/images/outpost-workspace.png)

## Why Outpost

- **You own your data — in plain files, with no lock-in.** Drive files and Notes are stored as ordinary files and Obsidian-compatible Markdown on your local disk or S3-compatible bucket, not locked inside a proprietary database blob. You can browse them directly, back them up with standard tools, or sync them alongside tools like Syncthing.
- **Built for daily productivity, obsessed with usability.** Outpost is designed to feel quick and calm during real work: unified cross-app search and command palette, shared multi-selection and right-click menus, customizable keyboard shortcuts across every app, a Kanban Tasks board and floating Task List linked across every app, background desktop notifications via Web Push, live Styled and Raw Markdown editing, native file previews, and unsaved drafts preserved as you switch between apps.
- **Works alongside the apps you already use.** Outpost speaks open standards — CalDAV, CardDAV, IMAP, POP3, and SMTP — and syncs with Google, iCloud, Fastmail, and Microsoft 365. Your phone and desktop apps keep working right next to the web workspace.
- **Private and self-contained by default.** Outpost ships as a single Go binary (or one Docker container) backed by SQLite. All fonts, icons, and scripts are served by your Instance with zero external tracking, remote images in email are blocked until you choose to load them, and each User gets an isolated Workspace with no Admin UI, API, or log access to browse or read another User's content.

## Inside Outpost

| [Mail](https://github.com/tumbleweedlabs/outpost/wiki/Mail) | [Calendar](https://github.com/tumbleweedlabs/outpost/wiki/Calendar) |
| :---: | :---: |
| ![Outpost Mail showing Comfortable rows, Contacts avatars, Pin, linked tasks, and attachments](docs/images/outpost-mail.png) | ![Outpost Calendar showing a multi-calendar Week view with Birthdays and Tasks overlays](docs/images/outpost-calendar.png) |
| **[Contacts](https://github.com/tumbleweedlabs/outpost/wiki/Contacts)** | **[Tasks](https://github.com/tumbleweedlabs/outpost/wiki/Tasks)** |
| ![Outpost Contacts showing Address Books, Contact Groups, and linked tasks](docs/images/outpost-contacts.png) | ![Outpost Tasks showing Kanban Board columns, subtasks, tags, Waiting On blockers, and links](docs/images/outpost-tasks.png) |
| **[Drive](https://github.com/tumbleweedlabs/outpost/wiki/Drive)** | **[Floating Task List](https://github.com/tumbleweedlabs/outpost/wiki/Tasks#floating-task-list)** |
| ![Outpost Drive showing folder navigation, file list, and Details inspector](docs/images/outpost-drive.png) | ![Floating Task List docked alongside Mail for quick capture across any app](docs/images/outpost-tasks-float.png) |

## Documentation

### User Guide & Administration (GitHub Wiki)

For day-to-day usage and server administration guides, see the **[Outpost Wiki](https://github.com/tumbleweedlabs/outpost/wiki)**:

- [Getting Started & Workspace Tour](https://github.com/tumbleweedlabs/outpost/wiki/Getting-Started), [Search & Command Palette](https://github.com/tumbleweedlabs/outpost/wiki/Search-and-Command-Palette), and [Keyboard Shortcuts](https://github.com/tumbleweedlabs/outpost/wiki/Keyboard-Shortcuts)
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
