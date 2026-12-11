import { describe, expect, it } from 'vitest';
import { settingsControls, settingsHashes, settingsSearchText, settingsSection } from './sections';

describe('settings search index', () => {
  it('assigns unique ids, unique hashes, and valid sections to every control', () => {
    const ids = new Set<string>();
    const hashes = new Set<string>();
    for (const control of settingsControls) {
      expect(ids.has(control.id), `duplicate control id ${control.id}`).toBe(false);
      expect(hashes.has(control.hash), `duplicate control hash ${control.hash}`).toBe(false);
      expect(settingsSection(control.section), `unknown section ${control.section}`).toBeDefined();
      expect(settingsHashes.has(control.hash)).toBe(true);
      ids.add(control.id);
      hashes.add(control.hash);
    }
  });

  it.each([
    ['calendar-tasks', 'tasks'],
    ['calendar-birthdays-dav', 'birthdays'],
    ['calendar-birthdays-dav', 'caldav'],
    ['calendar-tasks-dav', 'tasks'],
    ['calendar-tasks-dav', 'other devices'],
    ['calendar-auto-apply-trusted-mail-updates', 'auto-apply'],
    ['calendar-auto-apply-trusted-mail-updates', 'invites'],
    ['calendar-import', 'ics'],
    ['webcal-handler', 'webcal'],
  ])('indexes Calendar control #%s for query %j', (hash, query) => {
    const control = settingsControls.find((entry) => entry.hash === hash);
    expect(control).toBeDefined();
    expect(control?.section).toBe('calendar');
    expect(settingsSearchText(control!)).toContain(query);
  });
});
