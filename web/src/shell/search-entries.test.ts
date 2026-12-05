import { describe, expect, it } from 'vitest';
import {
  activePillarForPath,
  orderPillarGroups,
  parseSearchQuery,
  type SearchPillar,
} from './search-entries';

describe('search-entries', () => {
  describe('activePillarForPath', () => {
    it('maps pillar paths and subpaths to their SearchPillar', () => {
      expect(activePillarForPath('/mail')).toBe('mail');
      expect(activePillarForPath('/mail/thread/1')).toBe('mail');
      expect(activePillarForPath('/drive')).toBe('drive');
      expect(activePillarForPath('/notes/itm_123')).toBe('notes');
      expect(activePillarForPath('/calendar')).toBe('calendar');
      expect(activePillarForPath('/contacts')).toBe('contacts');
    });

    it('returns undefined outside the five pillars', () => {
      expect(activePillarForPath('/settings')).toBeUndefined();
      expect(activePillarForPath('/settings/calendar')).toBeUndefined();
      expect(activePillarForPath('/admin')).toBeUndefined();
    });
  });

  describe('parseSearchQuery', () => {
    const allPillars: SearchPillar[] = ['mail', 'drive', 'notes', 'calendar', 'contacts'];

    it('parses unscoped queries cleanly', () => {
      expect(parseSearchQuery('  ridgeline ', allPillars)).toEqual({
        term: 'ridgeline ',
        commandsOnly: false,
        typedPillar: undefined,
        effectiveScope: undefined,
        q: 'ridgeline',
      });
    });

    it('detects > command mode and ignores scope while in command mode', () => {
      expect(parseSearchQuery(' > today ', allPillars, 'mail')).toEqual({
        term: '> today ',
        commandsOnly: true,
        typedPillar: undefined,
        effectiveScope: undefined,
        q: 'today',
      });
    });

    it('detects typed pillar prefixes case-insensitively and only when enabled', () => {
      expect(parseSearchQuery('Drive: file contents', allPillars)).toEqual({
        term: 'Drive: file contents',
        commandsOnly: false,
        typedPillar: 'drive',
        effectiveScope: 'drive',
        q: 'file contents',
      });
      expect(parseSearchQuery('mail:permit', ['drive', 'notes'])).toEqual({
        term: 'mail:permit',
        commandsOnly: false,
        typedPillar: undefined,
        effectiveScope: undefined,
        q: 'mail:permit',
      });
    });

    it('prefers typed pillar prefix over chip scope', () => {
      expect(parseSearchQuery('notes: roadmap', allPillars, 'mail')).toEqual({
        term: 'notes: roadmap',
        commandsOnly: false,
        typedPillar: 'notes',
        effectiveScope: 'notes',
        q: 'roadmap',
      });
    });
  });

  describe('orderPillarGroups', () => {
    const groups: { pillar: SearchPillar; title: string }[] = [
      { pillar: 'mail', title: 'Email' },
      { pillar: 'notes', title: 'Notes' },
      { pillar: 'drive', title: 'Drive' },
      { pillar: 'contacts', title: 'Contacts' },
      { pillar: 'calendar', title: 'Calendar' },
    ];

    it('pins the active pillar first while preserving relative order of the rest', () => {
      expect(orderPillarGroups(groups, 'drive').map((g) => g.pillar)).toEqual([
        'drive', 'mail', 'notes', 'contacts', 'calendar',
      ]);
      expect(orderPillarGroups(groups, 'calendar').map((g) => g.pillar)).toEqual([
        'calendar', 'mail', 'notes', 'drive', 'contacts',
      ]);
      expect(orderPillarGroups(groups, 'contacts').map((g) => g.pillar)).toEqual([
        'contacts', 'mail', 'notes', 'drive', 'calendar',
      ]);
    });

    it('keeps default order when there is no active pillar', () => {
      expect(orderPillarGroups(groups, undefined).map((g) => g.pillar)).toEqual([
        'mail', 'notes', 'drive', 'contacts', 'calendar',
      ]);
    });
  });
});
