import type { CSSProperties } from 'react';

export function calendarColor(value: string): CSSProperties {
  return { '--calendar-color': value } as CSSProperties;
}
