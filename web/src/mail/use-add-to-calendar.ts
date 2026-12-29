import { useNavigate } from '@tanstack/react-router';
import { useCallback } from 'react';
import { useDateTimePreferences } from '../lib/date-time';
import type { MailCalendarSeedSource } from './add-to-calendar';

export function useAddMailToCalendar() {
  const navigate = useNavigate();
  const { timezone } = useDateTimePreferences();

  return useCallback(
    (message: MailCalendarSeedSource) => {
      void import('./add-to-calendar').then(
        (mod) => mod.runAddMailToCalendar(message, timezone, navigate),
        () => undefined,
      );
    },
    [navigate, timezone],
  );
}
