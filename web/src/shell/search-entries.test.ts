import { describe, expect, it } from 'vitest';
import {
  activePillarForPath,
  extractPillarSearchQuery,
  isPillarResultsOpen,
  orderPillarGroups,
  parseSearchQuery,
  resolveSeeAllPillar,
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

  describe('resolveSeeAllPillar', () => {
    const allPillars: SearchPillar[] = ['mail', 'drive', 'notes', 'calendar', 'contacts'];

    it('returns the active pillar when typing an unscoped query inside a pillar', () => {
      const parsed = parseSearchQuery('quarterly', allPillars);
      expect(resolveSeeAllPillar(parsed, 'drive', allPillars)).toBe('drive');
    });

    it('prefers effective scope (chip or typed prefix) over the active pillar', () => {
      const scopedByChip = parseSearchQuery('roadmap', allPillars, 'notes');
      expect(resolveSeeAllPillar(scopedByChip, 'drive', allPillars)).toBe('notes');

      const scopedByPrefix = parseSearchQuery('contacts: ridge', allPillars, 'mail');
      expect(resolveSeeAllPillar(scopedByPrefix, 'mail', allPillars)).toBe('contacts');
    });

    it('returns undefined when query is empty, in command mode, outside a pillar, or pillar disabled', () => {
      expect(resolveSeeAllPillar(parseSearchQuery('', allPillars, 'drive'), 'drive', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('> sidebar', allPillars, 'drive'), 'drive', allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('ridgeline', allPillars), undefined, allPillars)).toBeUndefined();
      expect(resolveSeeAllPillar(parseSearchQuery('permit', ['drive', 'notes']), 'mail', ['drive', 'notes'])).toBeUndefined();
    });
  });

  describe('extractPillarSearchQuery & isPillarResultsOpen', () => {
    const stripUnread = (raw: string) => raw.replace(/\bis:unread\b/gi, '').trim();

    it('reads active query per pillar and ignores Drive file/preview views', () => {
      expect(extractPillarSearchQuery('drive', { q: 'quarterly' })).toBe('quarterly');
      expect(extractPillarSearchQuery('drive', { q: 'quarterly', preview: 'itm_1' })).toBe('');
      expect(extractPillarSearchQuery('drive', { q: 'quarterly', file: 'itm_1' })).toBe('');
      expect(extractPillarSearchQuery('notes', { q: 'zebra', in: 'fld_1' })).toBe('zebra');
      expect(extractPillarSearchQuery('calendar', { q: 'standup', view: 'week' })).toBe('standup');
      expect(extractPillarSearchQuery('contacts', { q: 'ada' })).toBe('ada');
      expect(extractPillarSearchQuery('mail', { q: 'permit is:unread' }, stripUnread)).toBe('permit');
      expect(extractPillarSearchQuery('mail', { q: 'is:unread' }, stripUnread)).toBe('');
      expect(extractPillarSearchQuery(undefined, { q: 'anything' })).toBe('');
    });

    it('detects when full pillar results are open including filter-only Drive, Notes, and Mail searches', () => {
      expect(isPillarResultsOpen('drive', { type: 'pdf' })).toBe(true);
      expect(isPillarResultsOpen('drive', { hidden: true })).toBe(true);
      expect(isPillarResultsOpen('drive', { preview: 'itm_1', hidden: true })).toBe(false);
      expect(isPillarResultsOpen('notes', { tag: 'field/wood' })).toBe(true);
      expect(isPillarResultsOpen('notes', { folder: 'fld_1' })).toBe(true);
      expect(isPillarResultsOpen('mail', { q: 'is:unread' }, stripUnread)).toBe(true);
      expect(isPillarResultsOpen('mail', { q: 'has:attachment' }, stripUnread)).toBe(true);
      expect(isPillarResultsOpen('mail', { q: 'permit is:unread' }, stripUnread)).toBe(true);
      expect(isPillarResultsOpen('mail', { q: '   ' }, stripUnread)).toBe(false);
      expect(isPillarResultsOpen('mail', {}, stripUnread)).toBe(false);
      expect(isPillarResultsOpen('calendar', { q: 'standup' })).toBe(true);
      expect(isPillarResultsOpen('contacts', { q: 'ada' })).toBe(true);
      expect(isPillarResultsOpen('contacts', {})).toBe(false);
    });
  });
});
