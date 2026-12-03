import { useSyncExternalStore } from 'react';

// Below this width the Calendar uses its phone layout: one header row,
// calendars in a sheet, a floating New event button and bottom sheets.
const narrowQuery = '(width < 768px)';

function subscribe(notify: () => void) {
  const media = window.matchMedia(narrowQuery);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}

function narrowScreen() {
  return window.matchMedia(narrowQuery).matches;
}

export function useNarrowScreen() {
  return useSyncExternalStore(subscribe, narrowScreen);
}
