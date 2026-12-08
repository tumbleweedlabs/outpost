import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { preferencesQuery } from '../api/queries';
import { preferredCalendarClock, validateCalendarSearch, type WeekStart } from '../calendar/dates';
import { MiniMonth } from '../calendar/mini-month';

export function WorkbenchMiniCalendar({ userID }: { userID: string }) {
  const navigate = useNavigate();
  const { pathname, searchStr } = useLocation({
    select: (location) => ({ pathname: location.pathname, searchStr: location.searchStr }),
  });
  const { data: prefs } = useQuery(preferencesQuery(userID));

  const browserZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }, []);

  const clock = useMemo(
    () => preferredCalendarClock(prefs?.calendar_timezone, browserZone),
    [prefs?.calendar_timezone, browserZone],
  );

  const [instant, setInstant] = useState(() => new Date());
  useEffect(() => {
    const interval = window.setInterval(() => setInstant(new Date()), 30_000);
    const refresh = () => {
      if (!document.hidden) setInstant(new Date());
    };
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

  const today = clock.wallClock(instant).slice(0, 10);
  const weekStart: WeekStart = prefs?.calendar_week_start ?? 'sunday';

  const calendarSearch = useMemo(() => {
    if (pathname !== '/calendar' || !searchStr) return {};
    const params = new URLSearchParams(searchStr);
    return validateCalendarSearch({
      date: params.get('date') ?? undefined,
      view: params.get('view') ?? undefined,
    });
  }, [pathname, searchStr]);
  const selectedDate = calendarSearch.date ?? today;

  return (
    <section
      className="workbench-mini-calendar"
      data-testid="workbench-mini-calendar"
      aria-label="Mini calendar"
    >
      <MiniMonth
        date={selectedDate}
        today={today}
        weekStart={weekStart}
        showWeekNumbers
        showTodayButton
        onDate={(day) => {
          void navigate({
            to: '/calendar',
            search: calendarSearch.view ? { date: day, view: calendarSearch.view } : { date: day },
          });
        }}
      />
    </section>
  );
}
