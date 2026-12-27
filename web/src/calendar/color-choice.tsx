import { useState } from 'react';
import { calendarPalette } from './palette';
import { calendarColor } from './schedule';

// A row of palette swatches plus a custom colour, submitted as `color`.
// With `suggested`, the colour is only a suggestion and is submitted once the
// User picks one, so the server can choose the next free colour itself.
export function CalendarColorChoice({ initial, suggested = false }: { initial: string; suggested?: boolean }) {
  const [color, setColor] = useState(() => initial.toLowerCase());
  const [picked, setPicked] = useState(false);
  const effectiveColor = picked ? color : initial.toLowerCase();
  const submitColor = !suggested || picked;
  const custom = !calendarPalette.some((swatch) => swatch.color === effectiveColor);
  return (
    <fieldset className="calendar-color-choice">
      <legend>Color</legend>
      {submitColor && <input type="hidden" name="color" value={effectiveColor} />}
      {calendarPalette.map((swatch) => (
        <label key={swatch.color} className="calendar-color-swatch" title={swatch.name} style={calendarColor(swatch.color)}>
          <input type="radio" name="color-swatch" value={swatch.color} aria-label={swatch.name}
            checked={effectiveColor === swatch.color} onChange={() => { setColor(swatch.color); setPicked(true); }} />
        </label>
      ))}
      <label className="calendar-color-custom" data-checked={custom || undefined}>
        <input type="color" aria-label="Custom color" value={effectiveColor} onChange={(event) => { setColor(event.currentTarget.value.toLowerCase()); setPicked(true); }} />
      </label>
    </fieldset>
  );
}
