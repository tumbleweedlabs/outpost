import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isoWeekNumber, MiniMonth } from './mini-month';

const calendarDir = dirname(fileURLToPath(import.meta.url));

describe('isoWeekNumber', () => {
  it('computes ISO-8601 week numbers across year boundaries', () => {
    // 2025-12-29 is Monday of ISO week 1 of 2026.
    expect(isoWeekNumber('2025-12-29')).toBe(1);
    expect(isoWeekNumber('2026-01-01')).toBe(1);
    // 2026 has 53 ISO weeks (starts on Thursday).
    expect(isoWeekNumber('2026-12-31')).toBe(53);
    expect(isoWeekNumber('2027-01-03')).toBe(53);
    expect(isoWeekNumber('2027-01-04')).toBe(1);
  });
});

describe('MiniMonth', () => {
  it('assigns unique heading IDs via useId when two MiniMonths mount simultaneously', () => {
    const html = renderToStaticMarkup(
      <div>
        <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" onDate={() => {}} />
        <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="monday" onDate={() => {}} />
      </div>,
    );

    const headingIds = [...html.matchAll(/<strong id="([^"]+)"/g)].map((m) => m[1]);
    const labelledBy = [...html.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1]);

    expect(headingIds).toHaveLength(2);
    expect(labelledBy).toEqual(headingIds);
    expect(headingIds[0]).not.toBe(headingIds[1]);
    expect(headingIds).not.toContain('calendar-mini-heading');
  });

  it('omits the ISO week-number column by default', () => {
    const html = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" onDate={() => {}} />,
    );

    expect(html).not.toContain('calendar-mini-week');
    expect(html).not.toContain('data-week-numbers');
    expect(html).toContain('data-date="2026-12-07"');
    expect(html).toContain('aria-current="date"');
  });

  it('renders ISO week numbers and week-number attribute when showWeekNumbers is enabled', () => {
    const sundayHtml = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" showWeekNumbers onDate={() => {}} />,
    );
    expect(sundayHtml).toContain('data-week-numbers="true"');
    expect(sundayHtml).toContain('<th scope="col" class="calendar-mini-week-head" aria-label="Week">W</th>');
    // Dec 2026 spans ISO weeks 49, 50, 51, 52, 53.
    const sundayWeeks = [...sundayHtml.matchAll(/<th scope="row" class="calendar-mini-week" aria-label="Week (\d+)">\1<\/th>/g)].map((m) => Number(m[1]));
    expect(sundayWeeks).toEqual([49, 50, 51, 52, 53]);

    const mondayHtml = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="monday" showWeekNumbers onDate={() => {}} />,
    );
    const mondayWeeks = [...mondayHtml.matchAll(/<th scope="row" class="calendar-mini-week" aria-label="Week (\d+)">\1<\/th>/g)].map((m) => Number(m[1]));
    expect(mondayWeeks).toEqual([49, 50, 51, 52, 53]);
  });

  it('uses standalone mini-month.css without requiring full calendar.css in task date pickers', () => {
    const miniCss = readFileSync(resolve(calendarDir, 'mini-month.css'), 'utf8');
    expect(miniCss).toContain('@reference "../styles.css";');
    expect(miniCss).toContain('@layer components.calendar');
    expect(miniCss).toContain('.calendar-mini-heading');

    const calendarCss = readFileSync(resolve(calendarDir, 'calendar.css'), 'utf8');
    expect(calendarCss).not.toContain('.calendar-mini-heading');

    const snooze = readFileSync(resolve(calendarDir, '../tasks/snooze-menu.tsx'), 'utf8');
    expect(snooze).toContain("import '../calendar/mini-month.css';");
    expect(snooze).not.toContain("calendar/calendar.css");

    const fields = readFileSync(resolve(calendarDir, '../tasks/dialog/fields.tsx'), 'utf8');
    expect(fields).toContain("import '../../calendar/mini-month.css';");
    expect(fields).not.toContain("calendar/calendar.css");
  });
});
