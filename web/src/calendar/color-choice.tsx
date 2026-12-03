import { useState } from 'react';
import { calendarPalette } from './palette';
import { calendarColor } from './schedule';

// A row of palette swatches plus a custom colour, submitted as `color`.
export function CalendarColorChoice({ initial }: { initial: string }) {
  const [color, setColor] = useState(initial.toLowerCase());
  const custom = !calendarPalette.some((swatch) => swatch.color === color);
  return (
    <fieldset className="calendar-color-choice">
      <legend>Color</legend>
      <input type="hidden" name="color" value={color} />
      {calendarPalette.map((swatch) => (
        <label key={swatch.color} className="calendar-color-swatch" title={swatch.name} style={calendarColor(swatch.color)}>
          <input type="radio" name="color-swatch" value={swatch.color} aria-label={swatch.name}
            checked={color === swatch.color} onChange={() => setColor(swatch.color)} />
        </label>
      ))}
      <label className="calendar-color-custom" data-checked={custom || undefined}>
        <input type="color" aria-label="Custom color" value={color} onChange={(event) => setColor(event.currentTarget.value)} />
      </label>
    </fieldset>
  );
}
