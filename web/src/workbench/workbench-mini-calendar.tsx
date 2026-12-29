import { useLocation, useNavigate } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';
import { validateCalendarSearch, type WeekStart } from '../calendar/dates';
import { MiniMonth } from '../components/ui/mini-month';
import { todayKey, useDateTimePreferences } from '../lib/date-time';
import { refreshNow, useToday } from '../lib/use-now';

export function WorkbenchMiniCalendar({ userID }: { userID: string }) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const searchStr = useLocation({ select: (location) => location.searchStr });
  const dateTimePrefs = useDateTimePreferences(userID);

  const today = useToday(dateTimePrefs.timezone);
  const getFreshToday = useCallback(() => todayKey(dateTimePrefs, refreshNow()), [dateTimePrefs]);
  const weekStart: WeekStart = dateTimePrefs.weekStart;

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
        getToday={getFreshToday}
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
