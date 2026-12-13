# Calendar Event Time Picker — Visual & Interaction Audit

**Ticket:** [#825](https://github.com/tumbleweedlabs/outpost/issues/825) (Parent map: [#824](https://github.com/tumbleweedlabs/outpost/issues/824))
**Method:** Source inspection + live Playwright audit in Chromium (`en-US`, desktop `1280x850`, narrow desktop `660x800`, phone `390x844`; Light & Dark modes; `inset`, `hybrid`, and `flat` Surfaces) against isolated throwaway Outpost instances.
**Scope:** Strictly frontend-only findings and fix options across:
- `QuickCreate` / `QuickEventForm` (`web/src/calendar/quick-create.tsx`, `web/src/calendar/quick-time.ts`)
- Full `EventDialog` (`web/src/calendar/event-dialog.tsx`, `web/src/calendar/event-timing.ts`, `web/src/calendar/time-zone-field.tsx`, `web/src/calendar/agenda.tsx`)
- Calendar styles (`web/src/calendar/calendar.css`, `web/src/components/ui/popover.css`, `web/src/appearance/palettes.css`)

---

## Executive Summary

Outpost currently uses **two unrelated time-picking widgets** across three event entry surfaces:
1. **`QuickEventForm` (`TimeField` + native `<datalist>`)** — used in the grid `QuickCreate` popover, the phone `QuickCreate` bottom sheet, and single-day `quickEdit`.
2. **`EventDialog` (native `<input type="datetime-local">` / `<input type="date">`)** — used in direct desktop create (`+ New event` / `c` shortcut, `mode === 'quick'`) and the full event editor (`More options`, multi-day, and recurring events).

Both implementations have concrete usability, layout, and data-integrity defects confirmed in Playwright:
- In **`QuickEventForm`**, Chromium filters `<datalist>` against the pre-filled value so all other times vanish unless the user clears the field first; every keystroke mutates the draft live (jumping the event block on partial digits and even hitting nonexistent DST hours); invalid inputs have zero visual styling and pressing `Enter` silently submits stale times; `Escape` drops the entire draft; and moving Start near midnight permanently shrinks the event's duration and pushes the popover's action buttons off the bottom of the screen.
- In **`EventDialog`**, native `datetime-local` ignores Outpost's saved `12h`/`24h` and `date_format` preferences, opens a bright-white OS popup over Outpost's Dark mode, triggers a spurious seconds slot (`--:--:--`) when `End` is empty, omits `End` and squeezes `Start` into a half-width `185px` column on desktop `+ New event` / `c`, lacks client-side Start/End validation (showing raw server errors in unstyled black text), and can invert `End` to the day before `Start` when toggling `All day` off.

---

## Part 1 — Confirmed Bugs in `QuickCreate` / `QuickEventForm`

### Q1. Pre-filled `<datalist>` hides every other time in Chromium
- **Root cause:** [`web/src/calendar/quick-create.tsx:31-50`](../../web/src/calendar/quick-create.tsx#L31-L50), [`web/src/calendar/quick-time.ts:33-45`](../../web/src/calendar/quick-time.ts#L33-L45)
- **What happens:** `TimeField` binds `<input value={text ?? shown} list={list} />` to a `<datalist>` of 48 half-hour start slots or 16 quarter-hour end slots (with duration labels like `1 hr`). Because the input is already filled with a complete time (`10:00 AM` / `11:00 AM`), Chromium substring-filters `<datalist>` against that value.
- **Repro & Playwright observations:**
  1. Click the `10:00 AM` slot on the Week grid to open `QuickCreate`.
  2. Click `Start` (`10:00 AM`) or `End` (`11:00 AM`) and click the native dropdown arrow or press `ArrowDown` twice + `Enter`.
  3. **Observed:**
     - Only **1 of 48** Start options matches `"10:00 AM"`; only **1 of 16** End options matches `"11:00 AM"` (`1 hr`).
     - If Start is on a non-half-hour (e.g. `10:15 AM`), **0 of 48** options match.
     - Pressing `ArrowDown` + `ArrowDown` + `Enter` leaves Start stuck on `10:00 AM` and End stuck on `11:00 AM`. Once a title is entered, pressing `ArrowDown` + `Enter` submits the form immediately (`submittedOnFirstEnter: true`).
     - Unfocused inputs show no dropdown affordance at all; focusing reveals Chromium's filled `▼` triangle, which visually clashes with the `⌄` chevron on the `Calendar` `<select>` right below it.

![QuickCreate desktop Light inset with Start focused showing native datalist triangle](./calendar-time-picker-audit/quick-create-desktop-light-inset.png)

### Q2. Every keystroke mutates the draft live (jumping times and DST traps)
- **Root cause:** [`web/src/calendar/quick-create.tsx:40-45`](../../web/src/calendar/quick-create.tsx#L40-L45), [`web/src/calendar/quick-time.ts:7-22`](../../web/src/calendar/quick-time.ts#L7-L22)
- **What happens:** `TimeField`'s `onChange` parses and commits on every keystroke instead of waiting for `blur`, option selection, or `Enter`. Because `parseClockTime` accepts bare 1–2 digit hours (`"2"` -> `02:00`), typing `"2:30 PM"` jumps the draft immediately on the first digit.
- **Repro & Playwright observations:**
  1. Open `QuickCreate` at `10:00 AM – 11:00 AM`. Clear `Start` and type `"2"`.
  2. **Observed:** `End` immediately jumps to `3:00 AM` and the grid draft jumps to `2:00 AM – 3:00 AM`.
  3. Continue typing `":3"` -> `aria-invalid="true"` turns on mid-entry while the user is still typing.
  4. On a DST spring-forward date (`2027-03-14`, `America/New_York`), typing `"2"` moves the draft into the nonexistent `02:00` hour; submitting then fails with `422`.

### Q3. Invalid times have zero visual styling, and `Enter` silently saves stale times
- **Root cause:** [`web/src/calendar/quick-create.tsx:39`](../../web/src/calendar/quick-create.tsx#L39), [`web/src/calendar/quick-create.tsx:84-93`](../../web/src/calendar/quick-create.tsx#L84-L93), [`web/src/calendar/calendar.css:588-592`](../../web/src/calendar/calendar.css#L588-L592)
- **What happens:**
  1. `TimeField` sets `aria-invalid="true"` when `parseClockTime(text) === undefined`, but neither `calendar.css` nor `styles.css` defines an error border/style for `.calendar-event-fields input[aria-invalid="true"]`. Computed `borderColor` stays `rgba(15, 23, 42, 0.086)` — identical to a valid field.
  2. `QuickEventForm.submit` (`quick-create.tsx:90-93`) never checks whether either `TimeField` holds unparsed or out-of-order text.
  3. When the user types a valid clock time in `End` that is **at or before `Start`** (e.g. `9:00 AM` when Start is `10:00 AM`), `parseClockTime("9:00 AM")` succeeds (`540`), so `aria-invalid` is not even set (`null`), while `setEnd` (`quick-create.tsx:87`) silently ignores the update.
- **Repro & Playwright observations:**
  - **Garbage text + Enter:** Fill title `"Invalid Start Saved"`, type `"abc"` into `Start` (`aria-invalid="true"`, blue focus ring, no red border or message), press `Enter`. **Observed:** `POST /api/v1/calendar/events` returns `201` and silently saves the old `02:00–03:00` time.
  - **End before Start + Enter:** With Start `10:00 AM` and End `11:00 AM`, fill title `"Silent End Ignore"`, type `"9:00 AM"` into `End` (`aria-invalid` is `null`), press `Enter`. **Observed:** `POST /api/v1/calendar/events` returns `201` and silently saves `10:00–11:00`.

![QuickCreate showing "abc" typed into Start with aria-invalid="true" and zero visual error styling](./calendar-time-picker-audit/quick-create-invalid-no-visual-cue.png)

### Q4. `Escape` while editing a time field discards the entire draft
- **Root cause:** [`web/src/calendar/quick-create.tsx:38-46`](../../web/src/calendar/quick-create.tsx#L38-L46), [`web/src/calendar/quick-create.tsx:168-175`](../../web/src/calendar/quick-create.tsx#L168-L175), [`web/src/calendar/quick-create.tsx:192-197`](../../web/src/calendar/quick-create.tsx#L192-L197)
- **What happens:** Unlike `TimeZoneField` (`time-zone-field.tsx:127-134`), `TimeField` does not intercept `Escape` to cancel an in-progress time edit. Base UI's `Popover` (and the phone sheet's `onKeyDown`) treats `Escape` as `reason === 'escape-key'` and calls `onCancel()`.
- **Repro & Playwright observations:** Type `"Lost On Escape"` into Event title, focus `Start`, type `"3:3"`, press `Escape`. **Observed:** The entire popover closes and the titled draft is discarded (`openAfterEscape: 0`, `savedAfterEscape: 0`).

### Q5. 12-hour afternoon shorthand without AM/PM is silently rejected in `End`
- **Root cause:** [`web/src/calendar/quick-time.ts:7-22`](../../web/src/calendar/quick-time.ts#L7-L22), [`web/src/calendar/quick-create.tsx:84-88`](../../web/src/calendar/quick-create.tsx#L84-L88)
- **What happens:** `parseClockTime` has no awareness of the user's `12h` preference or the current `Start` time. Typing `"4:30"` without `pm` always parses as `04:30` (`270` min = 4:30 AM).
- **Repro & Playwright observations:** In `12h` mode with Start `2:00 PM` and End `3:00 PM`, type `"4:30"` into `End` and press `Tab`. **Observed:** `aria-invalid` stays `null`, `setEnd(270)` silently drops it (`270 <= 840`), and `End` snaps back to `3:00 PM` on blur with no explanation.

### Q6. Late-night times permanently shrink duration, hide next-day midnight, and clip the popover off-screen
- **Root cause:** [`web/src/calendar/quick-create.tsx:32`](../../web/src/calendar/quick-create.tsx#L32), [`web/src/calendar/quick-create.tsx:77-88`](../../web/src/calendar/quick-create.tsx#L77-L88), [`web/src/calendar/quick-create.tsx:209-213`](../../web/src/calendar/quick-create.tsx#L209-L213), [`web/src/calendar/quick-time.ts:18`](../../web/src/calendar/quick-time.ts#L18)
- **Four compounding defects verified in Playwright:**
  1. **Permanent duration shrinkage:** `setStart` derives `length = draft.end - draft.start` from the clamped draft. Moving a 1-hour event (`10:00 PM–11:00 PM`) to `11:30 PM` clamps End to `12:00 AM` (30 min); moving to `11:45 PM` clamps it to 15 min; moving back to `8:00 PM` leaves it permanently stuck at **15 minutes** (`8:00 PM–8:15 PM`).
  2. **Silent `24:00` clamp:** `parseClockTime("24:00")` returns `1440`, which `setStart` clamps to `1425` (`11:45 PM`). While focused, the input shows `"24:00"` while the grid shows `11:45 PM – 12:00 AM`; on blur the input jumps to `11:45 PM`.
  3. **Ambiguous midnight End & silent overnight rejection:** `formatMinutes(1440 % 1440, format)` renders `12:00 AM` (`00:00`) with no next-day label (`+1 day` / `next day`). Typing `12:30 AM` in `End` (crossing midnight from `11:30 PM`) has `aria-invalid: null` and silently reverts to `12:00 AM` on blur.
  4. **Popover clips off the bottom of the viewport:** `QuickCreate` anchors to `.calendar-draft` (`quick-create.tsx:209`). Changing Start from `2:00 PM` to `11:30 PM` moves `.calendar-draft` below the visible scroll fold of `.calendar-time-scroll`; the popover follows it down and cuts off **More options** and **Save** past the bottom edge of the 850px viewport.

![QuickCreate popover pushed off the bottom of the viewport at 11:30 PM - 12:00 AM, clipping More options and Save](./calendar-time-picker-audit/quick-create-late-night-midnight.png)

### Q7. `quickEdit` popover width capped at `22rem` and phone `Date` field lacks visual affordance
- **Root cause:** [`web/src/calendar/calendar.css:393`](../../web/src/calendar/calendar.css#L393) vs [`web/src/components/ui/popover.css:20`](../../web/src/components/ui/popover.css#L20); [`web/src/calendar/quick-create.tsx:104-109`](../../web/src/calendar/quick-create.tsx#L104-L109), [`web/src/calendar/calendar.css:421-431`](../../web/src/calendar/calendar.css#L421-L431)
- **What happens:**
  - `.calendar-event-popover` declares `inline-size: min(24rem, calc(100vw - 1rem))` (`384px`), but `.popover` keeps `max-inline-size: min(22rem, calc(100vw - 1rem))` (`352px`), silently capping `quickEdit` at `352px`.
  - On phones (`390x844`), `.calendar-quick-date > span` renders `"Sun, Mar 14"` with no calendar icon or chevron; it looks like a static text box until tapped or keyboard-focused (when `opacity: 1` reveals the raw native `<input type="date">`).
- **Surface & viewport matrix check (Pass):** `QuickCreate` stayed free of horizontal overflow across Light/Dark modes, `inset`/`hybrid`/`flat` Surfaces, and `390x844` phone sheets (`152px` inputs on desktop, `167px` on phone).

| Dark `inset` | Light `flat` | Dark `hybrid` |
| --- | --- | --- |
| ![QuickCreate desktop Dark inset](./calendar-time-picker-audit/quick-create-desktop-dark-inset.png) | ![QuickCreate desktop Light flat](./calendar-time-picker-audit/quick-create-desktop-flat-light.png) | ![QuickCreate desktop Dark hybrid](./calendar-time-picker-audit/quick-create-desktop-hybrid-dark.png) |

| Phone Light (`390x844`) | Phone Dark (`390x844`) |
| --- | --- |
| ![QuickCreate phone Light](./calendar-time-picker-audit/quick-create-phone-light.png) | ![QuickCreate phone Dark](./calendar-time-picker-audit/quick-create-phone-dark.png) |

---

## Part 2 — Confirmed Bugs in Full `EventDialog`

### E1. `EventDialog` ignores Outpost's `12h`/`24h` and `date_format` preferences
- **Root cause:** [`web/src/calendar/event-dialog.tsx:974`](../../web/src/calendar/event-dialog.tsx#L974), [`web/src/calendar/event-dialog.tsx:1340-1346`](../../web/src/calendar/event-dialog.tsx#L1340-L1346)
- **What happens:** Native `<input type="datetime-local">` and `<input type="date">` always render using the browser/OS locale and clock format, ignoring Outpost's `calendar_time_format` (`12h` vs `24h`) and `date_format` (`mdy` / `dmy` / `ymd`) settings.
- **Repro & Playwright observations:**
  - With Outpost set to `12h` (`QuickCreate` shows `10:00 AM – 11:00 AM`), `EventDialog` renders `03/15/2027, 09:00` (24h from the macOS host clock).
  - With Outpost set to `24h` + `ymd` (`QuickCreate` shows `14:00 – 15:00`), clicking **More options** opens `EventDialog` showing `03/17/2027, 14:00` (`MM/DD/YYYY` instead of `2027-03-17`). On a 12h US system, it similarly forces `02:00 PM` even when Outpost is set to `24h`.

![EventDialog ignoring Outpost ymd date format preference after More options](./calendar-time-picker-audit/event-dialog-ignores-24h-preference.png)

### E2. Native `datetime-local` popup renders blinding white in Outpost Dark mode (with 60-minute scroll list)
- **Root cause:** [`web/src/calendar/event-dialog.tsx:1341-1345`](../../web/src/calendar/event-dialog.tsx#L1341-L1345), [`web/src/appearance/palettes.css:6-7`](../../web/src/appearance/palettes.css#L6-L7)
- **What happens:** When a user chooses Outpost's in-app **Dark** mode while their OS/browser uses a Light color scheme (`prefers-color-scheme: light`), `:root[data-mode="dark"] { color-scheme: dark; }` turns the `<input type="datetime-local">` icon white, but Chromium's native calendar/time popup still paints **bright white** (`#ffffff`) over the dark dialog.
- **Additional UX friction:** Chromium's native time column lists all 60 individual minutes (`00`–`59`) with no 15-minute increments and no event-duration labels.

### E3. Empty `End` field turns on seconds (`step=1`), displaying `mm/dd/yyyy, --:--:--`
- **Root cause:** [`web/src/calendar/event-dialog.tsx:107-109`](../../web/src/calendar/event-dialog.tsx#L107-L109), [`web/src/calendar/event-dialog.tsx:1343`](../../web/src/calendar/event-dialog.tsx#L1343)
- **What happens:**
  ```ts
  function secondsStep(allDay: boolean, value: string) {
    return allDay || /T\d\d:\d\d(:00)?$/.test(value) ? undefined : 1;
  }
  ```
  When `value` is empty (`""`, which happens every time you open `+ New event` or press `c` and click **More options**, or edit a point event with no end), the regex fails and returns `1`, adding an unwanted seconds column to `End` (`mm/dd/yyyy, --:--:--`) right next to a minute-only `Start` (`03/15/2027, 09:00`).

![Dark mode EventDialog showing bright white native datetime-local popup AND empty End showing --:--:-- seconds](./calendar-time-picker-audit/event-dialog-native-picker-dark.png)

### E4. Desktop `+ New event` / `c` omits `End`, hardcodes `09:00`, and squeezes `Start` into a `185px` half-column
- **Root cause:** [`web/src/calendar/agenda.tsx:947`](../../web/src/calendar/agenda.tsx#L947), [`web/src/calendar/agenda.tsx:988`](../../web/src/calendar/agenda.tsx#L988), [`web/src/calendar/event-dialog.tsx:1340-1346`](../../web/src/calendar/event-dialog.tsx#L1340-L1346), [`web/src/calendar/calendar.css:564`](../../web/src/calendar/calendar.css#L564), [`web/src/calendar/calendar.css:624`](../../web/src/calendar/calendar.css#L624)
- **What happens:**
  1. Clicking `+ New event` or pressing `c` on desktop calls `openEvent('new')` with no `createTime`. `EventDialog` opens in `mode === 'quick'` (`27rem` = `432px`), defaults `Start` to hardcoded `09:00` (unlike phone's `nextWholeHourRange`), and **hides `End`** because `(full || createTime?.end)` is `false`. Submitting creates a 0-minute point event unless the user clicks **More options**.
  2. `.calendar-event-times` unconditionally uses `sm:grid-cols-2`, squeezing the lone `Start` input into a `185px` left column with an empty right half.
  3. When `mode === 'quick'` *is* seeded with both Start and End (e.g. via command palette `create:event <title>`), both `datetime-local` inputs sit side-by-side at `185px` each. Even 24h `03/15/2027, 11:00` leaves very little room before the calendar icon; on 12h OS locales (`03/15/2027, 11:00 AM`, ~24px wider) or with seconds (`step=1`), the native segments clip against the icon.
  4. In the `36rem` (`576px`) full dialog, each column is `257px` (fitting 24h seconds `03/15/2027, 10:15:30` tightly, and crowded on 12h locales with `AM`/`PM` + seconds).

| `c` / `+ New event` (no End, half-width `185px`) | Seeded quick dialog (both fields `185px`) | Editing event with seconds (`step=1`, `257px`) |
| --- | --- | --- |
| ![EventDialog c shortcut halfwidth Start](./calendar-time-picker-audit/event-dialog-c-shortcut-halfwidth.png) | ![EventDialog quick mode both fields at 185px](./calendar-time-picker-audit/event-dialog-quick-both-fields-desktop.png) | ![EventDialog editing seconds event](./calendar-time-picker-audit/event-dialog-seconds-clipping.png) |

### E5. No client-side Start/End validation, and server errors render in plain black text
- **Root cause:** [`web/src/calendar/event-dialog.tsx:853-892`](../../web/src/calendar/event-dialog.tsx#L853-L892), [`web/src/calendar/event-dialog.tsx:1299`](../../web/src/calendar/event-dialog.tsx#L1299), [`web/src/calendar/event-dialog.tsx:1343`](../../web/src/calendar/event-dialog.tsx#L1343)
- **What happens:**
  - `End` sets no `min` constraint, no `aria-invalid`, and no client-side ordering check (in contrast to `CounterProposalForm` in `counter-proposal-form.tsx:125-137`).
  - Submitting with `End < Start` or `End === Start` (both timed and all-day) sends a network request that fails with `422` and prints `"end must follow start using compatible date and time values"` at the top of the dialog.
  - Because `<p role="alert" tabIndex={-1} ref={errorMessage}>{error}</p>` (`event-dialog.tsx:1299`) has no error class and `calendar.css` has no `[role="alert"]` color rule, the error renders in **plain black body text** (`var(--text-primary)`) rather than `var(--status-err)`.

![EventDialog showing unstyled black server error text when End precedes Start](./calendar-time-picker-audit/event-dialog-end-before-start-error.png)

### E6. Toggling `All day` off can invert `End` to the day before `Start` and wipes prior times
- **Root cause:** [`web/src/calendar/event-dialog.tsx:594-609`](../../web/src/calendar/event-dialog.tsx#L594-L609)
- **What happens:**
  ```ts
  if (endDay && allDay) {
    end = current.end.endsWith('T00:00:00') && endDay > startDay ? endDay : addDays(endDay, 1);
  } else if (endDay) {
    end = addDays(endDay, -1) + 'T10:00:00';
  }
  ```
  - **Inverted End bug:** If an all-day event has `End === Start` (e.g. `2027-03-17` and `2027-03-17` — easy to enter when users assume inclusive dates), unchecking **All day** subtracts a day unconditionally and sets **`Start = 2027-03-17T09:00`** and **`End = 2027-03-16T10:00`** (End is now the day *before* Start).
  - **Time loss:** Toggling **All day** on then back off on a `14:00–15:30` event discards the user's times and resets to `09:00–10:00`.
  - **Exclusive-end confusion:** All-day events expose raw iCalendar exclusive end dates (`2027-03-16` to `2027-03-17` for a single-day event), relying on a tiny footnote (`"The end date is the first day after the event."`).

| Inverted End after unchecking All day | Exclusive All-day End date UI |
| --- | --- |
| ![EventDialog inverted End after toggling All day off](./calendar-time-picker-audit/event-dialog-allday-toggle-inverted-end.png) | ![EventDialog All day exclusive end date](./calendar-time-picker-audit/event-dialog-allday-exclusive-end.png) |

### E7. `Event time zone` omits `popoverList` inside scrolling `EventDialog` and shows no list on click
- **Root cause:** [`web/src/calendar/event-dialog.tsx:1348-1349`](../../web/src/calendar/event-dialog.tsx#L1348-L1349), [`web/src/calendar/time-zone-field.tsx:26, 55`](../../web/src/calendar/time-zone-field.tsx#L26)
- **What happens:**
  - `TimeZoneField` supports `popoverList` (rendering suggestions in a top-layer `popover="manual"` so overflow containers never clip them), yet `EventDialog` omits `popoverList`. Its list uses `position: absolute; z-index: 3` inside the `overflow-y: auto` dialog, floating over fields below and clipping against the dialog scroll box on short screens.
  - Because `matches = text === undefined ? [] : ...` (`time-zone-field.tsx:55`), clicking `Event time zone` only selects the text and shows no options until the user types or clears the field.

| Desktop `TimeZoneField` dropdown | Phone `TimeZoneField` dropdown (`390x844`) |
| --- | --- |
| ![EventDialog TimeZone dropdown on desktop](./calendar-time-picker-audit/event-dialog-timezone-dropdown-desktop.png) | ![EventDialog TimeZone dropdown on phone](./calendar-time-picker-audit/event-dialog-timezone-dropdown-phone.png) |

### Layout Checks on Narrow Desktop & Phone (`EventDialog`)
- **Duration preservation (Pass):** Changing `Start` on a valid timed or all-day event preserves duration cleanly via `shiftEndForStartChange` (`event-timing.ts:83-120`).
- **Recurring event edit (Pass):** `editScope` -> `Edit series` (`257px` inputs) and `timingLocked` disabled state render cleanly.
- **Narrow desktop (`660x800`) & Phone (`390x844`) (Pass on overflow):** No horizontal overflow (`overflowX: false`); on phones `Start` and `End` stack full-width (`356px`) above the sticky `Cancel` / `Save event` footer in both Light and Dark modes. (On `660x800`, `<768px` switches to the phone sheet layout while `sm:grid-cols-2` (`>=640px`) stays 2 columns at `299px` each.)

| Narrow desktop (`660x800`) | Phone Light (`390x844`) | Phone Dark (`390x844`) |
| --- | --- | --- |
| ![EventDialog narrow desktop 660px](./calendar-time-picker-audit/event-dialog-full-narrow-desktop.png) | ![EventDialog phone Light](./calendar-time-picker-audit/event-dialog-phone-light.png) | ![EventDialog phone Dark](./calendar-time-picker-audit/event-dialog-phone-dark.png) |

---

## Part 3 — `modern-web-guidance` & Recommended Fix Options

Consulted `modern-web-guidance` (`forms`, `validate-input-after-interaction`, `accessible-error-announcement`, `browser-ui-theming`, `branded-select-styling`, `viewport-aware-dropdowns`):

- **Why native `<datalist>` and `datetime-local` fall short here (`browser-ui-theming`):** The guide advises keeping native browser controls *only* when they meet functional and theming needs. Here, `<datalist>` fails functionally (filters out 47/48 options when pre-filled and cannot scroll to the active time), while `<input type="datetime-local">` cannot obey Outpost's `12h`/`24h` or `date_format` settings and paints a bright-white popup over Dark mode.
- **Why `appearance: base-select` (`branded-select-styling`) is not enough for time inputs:** `base-select` works well for non-editable option lists in Chrome 135+, but a calendar time field needs **both** fast freeform typing (`1:30pm`, `14:00`, `930`) and a scrollable, duration-labeled preset list.
- **Validation timing (`forms`, `validate-input-after-interaction`, `accessible-error-announcement`):** Never validate or mutate live on every partial keystroke; clear existing errors on `input`, validate/commit on `blur` or option pick, block invalid payloads on `submit` (focusing the first invalid field), and pair `aria-invalid="true"` with visible error styling (`var(--status-err)`) and `aria-describedby` error text.
- **Top-layer positioning (`viewport-aware-dropdowns`):** Floating suggestion lists inside scrollable popovers/dialogs should render in the top layer (Base UI `Combobox.Portal` + `Combobox.Positioner` or native `popover`) with viewport flip fallbacks so they are never clipped.

### Frontend-Only Fix Options

#### For `QuickEventForm` (`Start` / `End` time picker)

| Option | Approach | Trade-offs |
| --- | --- | --- |
| **Option A (Recommended): Shared `TimeCombobox` built on `@base-ui/react/combobox`** | Replace `<input list>` + `<datalist>` with a reusable `TimeCombobox` using Base UI `Combobox` (already shipped in `@base-ui/react@1.9.0` and used by `TimeZoneField`, `AttendeeField`, and `HeaderSearch`). | **Pros:** Full 15/30-min list always visible on click/focus even when pre-filled (auto-scrolled to current value); shows duration labels (`1 hr`, `1 hr 30 min`) and `12:00 AM (+1 day)` clearly; respects `12h`/`24h`, Dark mode, and all three Surfaces (`inset`/`hybrid`/`flat`); proper `Escape` (closes popup / reverts edit without closing `QuickCreate`), `ArrowUp/Down`, and `Enter` (selects item or commits typed time). **Cons:** ~150–200 lines of component + CSS code, needs careful portal/focus layering inside `QuickCreate`'s Base UI `Popover`. |
| **Option B: Keep `<input>` + custom `popover="manual"` listbox** | Plain `<input>` with manual ARIA combobox attributes (`aria-activedescendant`, `role="listbox"`) and native `[popover]` + CSS Anchor Positioning. | **Pros:** Zero library glue. **Cons:** Re-implements keyboard navigation, focus handoff, outside-click dismissal, and screen-reader combobox semantics that `@base-ui/react/combobox` already solves cleanly. |
| **Option C: Patch `<datalist>` (not recommended)** | Clear input on focus or hack value on click to force Chromium to show all `<datalist>` options. | **Pros:** Tiny diff. **Cons:** Destroys visible current value on click, breaks on non-half-hour times, still unthemeable in Dark mode, still no `(+1 day)` or keyboard parity. |

**Additional required fixes in `QuickEventForm` / `quick-time.ts` (independent of widget choice):**
1. **Commit on blur / pick / Enter, never on partial keystrokes:** Keep local draft text while editing; clear any error state on `input`; parse and commit only on option select, `blur`, or `Enter` (checking `!event.nativeEvent.isComposing`).
2. **Validate before submit & style errors visibly:** Add `input[aria-invalid="true"]` border styling (`var(--status-err)`) plus a concise inline error linked via `aria-describedby` when text cannot be parsed or `End <= Start`. Block `onSubmit` and keep focus on the invalid time input instead of silently saving stale times.
3. **Context-aware 12h parsing:** Pass `format` and optional `referenceMinutes` (e.g. `draft.start`) into `parseClockTime` so typing `"4:30"` into `End` when Start is `2:00 PM` resolves to `4:30 PM` (`990`), not `4:30 AM`.
4. **Preserve intended duration across late-night edits:** Track a `desiredDurationRef` (updated only when the user edits `End`, not when `setStart` clamps to `1440`) so moving Start to `11:45 PM` and back to `8:00 PM` restores the original 1-hour length. Reject `24:00` as a Start time (or show an inline error instead of silently clamping to `23:45`), and display `12:00 AM (+1 day)` / `00:00 (+1 day)` for `end === 1440`.
5. **Prevent `QuickCreate` popover from sliding off-screen:** When `draft.start` changes from typing in `QuickCreate`, scroll `.calendar-time-scroll` to keep `.calendar-draft` in view (or clamp the popover's virtual anchor rect within the visible scrollport) so **More options** and **Save** never clip below the viewport.
6. **Fix `.calendar-event-popover` width cap & phone `Date` affordance:** Override `max-inline-size` on `.calendar-event-popover` (or align both to `24rem`), and add a subtle `Calendar` icon to `.calendar-quick-date > span`.

#### For Full `EventDialog`

| Option | Approach | Trade-offs |
| --- | --- | --- |
| **Option A (Recommended): Split Date + `TimeCombobox` pair** | Replace each `<input type="datetime-local">` with a paired **Date control** (`<input type="date">` or compact formatted date trigger respecting `date_format`) + the **same `TimeCombobox`** used in `QuickEventForm` (hiding the time input when `All day` is checked; only revealing seconds when an imported event has non-zero seconds). | **Pros:** Single unified, keyboard-fast time picker across `QuickCreate` and `EventDialog`; honors Outpost's `12h`/`24h` preference everywhere; eliminates the blinding-white Dark-mode `datetime-local` time wheel and 60-minute spinner; fits cleanly inside both `27rem` and `36rem` dialogs without clipping; smooth handoff when clicking **More options**. **Cons:** Touches `event-dialog.tsx` + `event-timing.ts` (and optionally `counter-proposal-form.tsx` for parity) and updates E2E selectors that currently fill `datetime-local` strings. |
| **Option B: Keep `<input type="datetime-local">` and patch layout/bugs** | Keep native `datetime-local`, fix `secondsStep`, widen quick dialog, add client-side validation + error styling, fix `toggleAllDay`, and enable `popoverList` on `TimeZoneField`. | **Pros:** Smaller diff, keeps existing E2E `fill('2027-03-17T14:00')` calls working. **Cons:** **Cannot** fix Outpost `12h`/`24h` or `date_format` mismatch (browser limitation), **cannot** fix Chromium's white popup when OS is Light and Outpost is Dark, and keeps the clunky 60-minute native wheel. |

**Additional required fixes in `EventDialog` / `agenda.tsx` (apply under either option):**
1. **Fix `secondsStep` for empty values (`event-dialog.tsx:107-109`):** Return `undefined` when `!value` (`return allDay || !value || /T\d\d:\d\d(:00)?$/.test(value) ? undefined : 1;`).
2. **Seed `End` on desktop `+ New event` / `c` (`agenda.tsx:947, 988`):** Pass `createTime: nextWholeHourRange(new Date(), clock.wallClock)` (matching phone and global `+ New -> Event`) so desktop quick-create includes both `Start` and `End` at the next whole hour instead of a lone half-width `09:00` field. Also make `.calendar-event-times:not(:has(> :nth-child(2)))` span full width as a defensive guard.
3. **Add client-side Start/End validation & style `[role="alert"]` in `var(--status-err)`:** Mirror `CounterProposalForm`'s pre-submit validation (`End` must be after `Start`, with inline error text, `aria-invalid="true"`, and focus routing) and style `.calendar-event-dialog [role="alert"]` and `.calendar-quick-create [role="alert"]` with `color: var(--status-err)`.
4. **Fix `toggleAllDay` (`event-dialog.tsx:594-609`):** Remember the previous timed `start`/`end` clock times in a ref while the dialog is open so toggling `All day` on and back off restores them; when toggling off an all-day event where `endDay <= startDay`, clamp `end` to `startDay + 'T10:00:00'` (never `addDays(startDay, -1)`). Consider presenting **inclusive** all-day End dates in the UI and converting `+1 day` / `-1 day` at the form boundary so single-day all-day events show `Mar 16` – `Mar 16` instead of `Mar 16` – `Mar 17`.
5. **Pass `popoverList` to `<TimeZoneField>` in `EventDialog` (`event-dialog.tsx:1348`):** Prevents clipping inside the scrolling dialog and matches how `TimeZoneField` already handles overflow containers elsewhere; consider showing a curated list (or current + common zones) when the field is opened via click/ArrowDown.

---

## Part 4 — Regression Test Matrix

### Unit Tests (`web/src/calendar/quick-time.test.ts` & `event-timing.test.ts`)
- `parseClockTime` with `12h` context: `"4:30"` after `14:00` resolves to `16:30`; `"12:00"` / `"12:30"` around noon/midnight; rejects `"25:00"`, `"13pm"`, `"abc"`, `""`.
- `secondsStep`: returns `undefined` for `""`, `"2027-03-15T09:00"`, `"2027-03-15T09:00:00"`, and any all-day date; returns `1` only for non-zero seconds (`"2027-03-15T09:00:30"`).
- Late-night duration preservation: moving `22:00–23:00` -> `23:30` (`23:30–24:00`) -> `23:45` (`23:45–24:00`) -> `20:00` restores `20:00–21:00`.
- `toggleAllDay` helper: timed `14:00–15:30` -> all-day -> timed restores `14:00–15:30`; all-day with `end === start` -> timed never produces `end < start`.

### Playwright E2E Tests (`web/e2e/calendar.e2e.ts`)
- **QuickCreate combobox open when pre-filled:** Clicking `Start` (`10:00 AM`) shows all 48 slots and scrolls to `10:00 AM`; clicking `End` (`11:00 AM`) shows duration-labeled options (`15 min`, `30 min`, `1 hr`, …); `ArrowDown` + `Enter` picks `10:30 AM` without submitting the form.
- **QuickCreate validation & keyboard:** Typing `"abc"` or `End <= Start` and pressing `Enter` blocks submission, sets `aria-invalid="true"`, renders visible `var(--status-err)` styling + error text; pressing `Escape` inside an open time combobox closes/reverts only the time edit and preserves the titled draft.
- **QuickCreate late-night & viewport:** Setting Start to `11:30 PM` labels End as next-day midnight, preserves 1-hour duration when moved back to `8:00 PM`, and keeps `More options` / `Save` inside the viewport (`box.y + box.height <= viewport.height`).
- **EventDialog parity & validation:**
  - `+ New event` and `c` on desktop open with both `Start` and `End` populated (no empty `--:--:--` seconds).
  - Respects Outpost `12h` and `24h` preferences across `QuickCreate` -> `More options` handoff.
  - Setting `End <= Start` blocks submit client-side with visible `var(--status-err)` feedback (no 422 round-trip).
  - All-day toggle round-trip preserves times and never sets `End < Start`.
  - Dark mode time picker popup uses dark surface tokens (not bright white) and `Event time zone` popover is never clipped on desktop or `390x844` phone.
