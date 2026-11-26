---
status: accepted
---

# Web UI Shell, Unified Navigation, Design System, and Frontend State Conventions

Outpost's Chromium-targeted React + TypeScript + Vite SPA ([ADR-0003](0003-core-tech-stack-and-packaging.md)) will use a **calm, high-craft minimalist workspace** aesthetic with **Tailwind CSS v4**, **`@base-ui/react`** headless primitives wrapped in owned in-repo components (shadcn/ui pattern), **`lucide-react`** icons, **self-hosted bundled `Inter` and `JetBrains Mono` fonts**, and **Light/Dark/System + a curated prepackaged bundle of 6–8 paired Light/Dark CSS-token color themes**. All five pillars share a **persistent expandable/collapsible left rail** (icons-only ↔ icons-with-text-labels), a **collapsible pillar sidebar**, a **unified `Cmd/Ctrl+K` Search & Command Palette** with **per-`User` customizable keyboard shortcuts**, **TanStack Router** for type-safe deep-linked routing, and **TanStack Query + generated `openapi-fetch` + SSE cache invalidation/patching + minimal Zustand UI stores**.

## Summary of Architecture

- **Visual direction, density & theming**:
  - **Calm, high-craft minimalist workspace (Linear / Raycast / Apple-inspired)**: layered neutral surfaces, crisp 1px hairlines, restrained accent usage, and WCAG AA contrast with clear keyboard focus indicators.
  - **Single tuned density in MVP**: balanced to keep dense operational views (Email lists, Drive tables, Calendar grids, Address Books) scannable while giving Notes a clean, breathable writing canvas. Per-`User` density toggles (`Compact` / `Comfortable`) are deferred post-MVP.
  - **Light / Dark / System + prepackaged color theme bundle**: semantic CSS custom properties (`data-theme` + color scheme) power both mode switching and a curated built-in bundle of **6–8 paired Light/Dark palettes** (VS Code / T3 Terminal style, e.g., Outpost Neutral, Nord, Catppuccin, Solarized, Rosé Pine, Gruvbox) with zero JavaScript re-renders on switch. Preferences persist per `User` on the backend with a pre-mount `localStorage` cache read before React hydrates to prevent flash-of-wrong-theme. User-uploaded custom CSS themes are deferred post-MVP.
- **Styling, component primitives, icons & typography**:
  - **Tailwind CSS v4 (MIT)** + **`@base-ui/react` (MIT)** headless accessible primitives wrapped in owned in-repo components (shadcn/ui pattern) + **`lucide-react` (ISC)** icons — keeping all frontend dependencies permissive ([ADR-0001](0001-open-source-license.md)), tree-shaken into a small static bundle, and free of third-party styling lock-in.
  - **Self-hosted bundled fonts**: `Inter` (UI and prose) and `JetBrains Mono` (code, raw Markdown, and monospace metadata) bundled as compressed `woff2` subsets inside the Vite build (`embed.FS`), guaranteeing consistent cross-OS Chromium rendering (especially on Linux) with **zero external CDN or Google Fonts requests** at runtime.
  - Frontend packages remain standard repo dependencies (`package.json` + lockfile) updated through normal dev/CI workflows and rebuilt into the embedded Go release artifacts.
- **Unified shell chrome & five-pillar navigation**:
  - **Persistent left rail (expandable/collapsible)**: toggles cleanly between a slim icons-only rail (~52–56px) and an expanded icons-with-text-labels rail (~160–180px), hosting the five pillars (Email, Drive, Notes, Calendar, Contacts with unread/sync badges), the global search trigger, and bottom-anchored `User` Settings, `Admin` (rendered only when `User` is an `Admin`), and `User` profile/sign-out menu.
  - **Collapsible pillar sidebar (~220–260px) + main working pane**: each pillar supplies its own collapsible navigation sidebar (`Mail Account`s/folders, Drive folders & `.trash/`, `Note Folder`s, `Calendar`s, `Address Book`s) beside the main working surface (plus pillar-specific reader/inspector panes).
  - **Unauthenticated & special surfaces**: `/login`, `/setup` (First-Run Setup Wizard), and `/s/<token>` (public `Share Link` viewer) render in a dedicated minimal standalone shell with zero `Workspace` navigation chrome. Persistent dismissible shell notices surface `Admin` alerts (such as the auto-generated Master Key backup warning from [ADR-0002](0002-multi-user-auth-and-credential-encryption.md)) and soft storage quota notifications ([ADR-0007](0007-instance-administration-tls-observability-and-backup.md)).
- **Viewport & responsive behavior**:
  - **Chromium desktop & tiled-window first (≥768px first-class)**: Chrome, Brave, Edge, Arc, Vivaldi, and Chromium from wide monitors down to half-screen tiled windows with graceful sidebar collapse.
  - **Clean stacked narrow/phone fallback (<768px)**: left rail adapts to a compact bottom bar or slide-over drawer and multi-pane views stack into single-pane list → detail flows for reading and quick triage without committing MVP to full mobile-PWA touch gestures. Login, Setup, and public `Share Link` pages are fully mobile-friendly.
- **Global search (`Cmd/Ctrl+K`) & customizable keyboard shortcuts**:
  - **Unified `Cmd/Ctrl+K` Search + Command Palette**: queries Go's SQLite FTS5 cross-pillar index ([ADR-0003](0003-core-tech-stack-and-packaging.md)) with pillar-grouped results alongside quick navigation and actions ("New Note", "Compose Email", "Switch Theme", etc.), supporting optional pillar prefixes (`mail:`, `notes:`, `drive:`, `calendar:`, `contacts:`) and `>` for commands-only mode.
  - **Keyboard-first defaults with conflict-safe chords**: two-key "Go to" chords (`G` then `E`/`D`/`N`/`C`/`K` for Email/Drive/Notes/Calendar/Contacts), `/` to focus in-pillar search/filter, `[` to toggle sidebar, and `?` for the shortcut cheat sheet — avoiding collisions with Chromium `Cmd/Ctrl+1–5` tab switching and OS/WM `Alt+1–5` bindings. Single-key/chord shortcuts pause automatically when focus is inside text inputs, the Email composer, or CodeMirror 6.
  - **Per-`User` customizable shortcuts in User Settings**: `User`s can remap keyboard shortcuts in Settings with conflict detection and a one-click reset-to-defaults, persisted in per-`User` preferences.
- **Client-side routing & URL conventions**:
  - **TanStack Router (MIT)** with compile-time typed route params and typed URL search params across `/mail/...`, `/drive/...`, `/notes/...`, `/calendar/...`, `/contacts/...`, `/settings/...`, `/admin/...`, plus `/login`, `/setup`, and `/s/<token>`.
  - Per-pillar lazy code-splitting isolates heavy pillar bundles (CodeMirror 6, PDF.js, ProseMirror/Tiptap email composer). Every selected item/view is bookmarkable and multi-tab safe, and unauthenticated redirects preserve a validated same-origin relative `?next=` path.
- **Server data fetching, realtime SSE & client state**:
  - **TanStack Query (MIT)** backed by the OpenAPI 3.1-generated `openapi-fetch` / `openapi-typescript` client ([ADR-0003](0003-core-tech-stack-and-packaging.md)) owns all server state, delivering warm-cache pillar switching and safe optimistic triage updates.
  - **Single per-tab SSE (`/api/v1/events`) connection** with exponential-backoff reconnect drives targeted query cache invalidation and lightweight counter patches (unread badges, sync progress); on reconnect, active queries refetch to catch missed events, paired with a non-intrusive disconnect/reconnecting indicator.
  - **Minimal Zustand (MIT) stores** hold strictly client-only UI shell state (rail expanded/collapsed, sidebar open/widths, command palette state, local drafts/UI toggles), never mirroring backend records.
- **Visual validation before pillar UI specs**:
  - A dedicated throwaway `wayfinder:prototype` ticket starts with **6 generated visual concept images across 3 contrasting views (dense Email 3-pane, calm Notes editor, and Settings)** to establish shared visual ground, then validates the unified 5-pillar chrome in a static clickable Vite + React prototype before locking pillar UI specs.

## Considered Options

- **Pre-styled component libraries (Astryx `@astryxdesign/core`, Mantine, MUI)**: Accelerate initial scaffolding, but lock styling into external visual opinions or custom CSS runtimes (e.g., StyleX) and add override friction across bespoke productivity surfaces (mail lists, calendar grids, Drive tables, CodeMirror 6).
- **Plain CSS Modules without Tailwind**: Eliminates utility-class syntax, but increases stylesheet boilerplate and maintenance across five pillars.
- **Radix UI or React Aria Components instead of Base UI**: Radix has slower upstream momentum than Base UI; React Aria excels at complex grids/i18n but adds steeper styling boilerplate for standard shell controls.
- **OS system font stack or Google Fonts CDN**: System fonts vary heavily on Linux desktops; Google Fonts violates self-hosted privacy and breaks offline/LAN deployments.
- **Custom user-uploaded CSS themes or `Compact`/`Comfortable` density toggle in MVP**: Custom CSS opens XSS/breakage surfaces before CSS tokens stabilize; dual densities double layout QA across all five pillars pre-v1.
- **Top horizontal nav bar or single unified sidebar**: A top bar sacrifices permanent vertical rows across lists and calendar grids; a single unified sidebar hides pillar switching behind a menu or collapses pillars out of sight when hiding the sidebar.
- **Separate search vs. command shortcuts or `Ctrl/Alt+1–5` pillar shortcuts**: Splitting shortcuts fractures muscle memory; modifier-number bindings collide with Chromium tabs and Linux/macOS window managers.
- **React Router v7 (SPA mode)**: Familiar, but lacks TanStack Router's compile-time typed URL search parameters heavily used by Calendar, Mail, and Drive views.
- **Local-first IndexedDB sync engine (Replicache/Electric-style)**: Enables full offline editing across all pillars, but introduces major sync and conflict-resolution complexity disproportionate to MVP.

## Consequences

- **CSS token contract from day one**: All in-repo components and pillar views (including CodeMirror 6 themes and the sandboxed Email HTML viewer chrome) must consume semantic CSS custom properties rather than hardcoded colors so all 6–8 built-in Light/Dark themes work seamlessly everywhere.
- **Zero external runtime dependencies**: Bundling `woff2` fonts and icons into Vite's static output ensures air-gapped and privacy-conscious self-hosted `Instance`s make zero third-party network calls.
- **Shortcut registry discipline**: Because shortcuts are user-customizable, all shell and pillar keybindings must register through a single central shortcut registry (action ID, default key/chord, scope, description) rather than scattered ad-hoc `keydown` listeners.
- **Clean parallel path for backend vs. UI wayfinding**: The follow-up visual concept + clickable shell prototype gates pillar UI feature-boundary specs while leaving backend architecture tickets unblocked.
