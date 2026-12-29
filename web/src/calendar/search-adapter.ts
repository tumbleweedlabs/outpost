import { CalendarDays } from 'lucide-react';
import { focusFirstSearchResult, type PillarSearchAdapter } from '../shell/search-adapter';
import {
  formatDate,
  preferredCalendarClock,
  validateCalendarSearch,
  type CalendarSearch,
} from './dates';
import {
  calendarResultLocation,
  searchCalendarRequest,
  type CalendarSearchHit,
} from './search-query';

export interface CalendarSearchAdapterDeps {
  search?: typeof searchCalendarRequest;
  focusFirstResult?: () => boolean;
}

export function createCalendarSearchAdapter(
  deps: CalendarSearchAdapterDeps = {},
): PillarSearchAdapter<CalendarSearchHit, CalendarSearch> {
  const searchFn = deps.search ?? searchCalendarRequest;
  const focusFn = deps.focusFirstResult ?? (() => focusFirstSearchResult('calendar'));

  return {
    pillar: 'calendar',
    label: 'Calendar',
    isEnabled: (capabilities) => Boolean(capabilities?.features.calendar),
    validateSearch: validateCalendarSearch,
    extractQuery: (searchParams) => validateCalendarSearch(searchParams).q ?? '',
    isResultsOpen: (searchParams) => Boolean(validateCalendarSearch(searchParams).q?.trim()),
    buildResultsNavigation: ({ rawQuery, samePillar, replace }) => {
      const trimmed = rawQuery.trim();
      const nextQ = trimmed ? rawQuery : undefined;
      return {
        inputValue: rawQuery,
        expectedUrlQuery: nextQ ?? '',
        keepPhoneOpen: Boolean(trimmed),
        navigation: {
          to: '/calendar',
          search: (previous) =>
            samePillar ? { ...validateCalendarSearch(previous), q: nextQ } : { q: nextQ },
          replace,
          resetScroll: false,
        },
      };
    },
    buildClearNavigation: () => ({
      to: '/calendar',
      search: (previous) => {
        const valid = validateCalendarSearch(previous);
        return {
          view: valid.view,
          date: valid.date,
          event: valid.event,
          occurrence: valid.occurrence,
          occurrenceDate: valid.occurrenceDate,
        };
      },
      replace: true,
      resetScroll: false,
    }),
    search: ({ query, limit }, signal) => searchFn({ q: query, limit }, signal),
    formatError: () => 'Could not search Calendar.',
    mapHits: (hits, { calendarTimezone, browserTimezone, navigate }) => {
      const clock = preferredCalendarClock(calendarTimezone, browserTimezone);
      return hits.map((hit) => {
        const date = clock.project(hit.start).slice(0, 10);
        return {
          id: 'calendar-' + hit.id + '/' + (hit.recurrence_id ?? ''),
          label: hit.summary_highlight.text || 'Untitled event',
          kind: 'result',
          pillar: 'calendar',
          icon: CalendarDays,
          path: hit.calendar + ' · ' + formatDate(date, { dateStyle: 'medium' }),
          highlight: hit.summary_highlight.text ? hit.summary_highlight : undefined,
          snippet: hit.snippet,
          dedupeKeys: ['calendar-event:' + hit.id],
          run: () =>
            navigate({
              to: '/calendar',
              search: calendarResultLocation(hit, { view: 'agenda', date }),
            }),
        };
      });
    },
    focusFirstResult: focusFn,
  };
}

export const calendarSearchAdapter = createCalendarSearchAdapter();
