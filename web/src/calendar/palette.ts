// The colours new Calendars take, in order. The server keeps the same list
// (internal/calendar/palette.go) and picks the first unused one when a
// Calendar is created without a colour.
export const calendarPalette = [
  { color: '#3b82f6', name: 'Blue' },
  { color: '#16a34a', name: 'Green' },
  { color: '#ea580c', name: 'Orange' },
  { color: '#db2777', name: 'Pink' },
  { color: '#0d9488', name: 'Teal' },
  { color: '#ca8a04', name: 'Amber' },
  { color: '#dc2626', name: 'Red' },
  { color: '#64748b', name: 'Slate' },
] as const;

// The share of the Calendar colour in an event card's background, at rest
// and on hover. calendar.css mixes the same amounts into --bg-canvas.
export const eventTintShares = [0.14, 0.22] as const;

// nextCalendarColor returns the first palette colour no Calendar uses.
export function nextCalendarColor(used: readonly string[]): string {
  const taken = new Set(used.map((color) => color.toLowerCase()));
  const free = calendarPalette.find(({ color }) => !taken.has(color));
  return (free ?? calendarPalette[used.length % calendarPalette.length] ?? calendarPalette[0]).color;
}
