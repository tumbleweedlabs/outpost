import { Combobox } from '@base-ui/react/combobox';
import { useId, useState } from 'react';
import { matchZones, zoneOption } from './time-zones';

const floating = 'floating';
const floatingLabel = 'Floating (same clock time everywhere)';

function labelFor(zone: string) {
  return zone === floating || !zone ? floatingLabel : zoneOption(zone).label;
}

/**
 * A searchable time zone: typing "tok" finds "Japan Standard Time — Tokyo".
 * The value is an IANA zone ID, or empty for a floating time.
 */
export function TimeZoneField({ label = 'Time zone', value, zones, disabled, onChange }: {
  label?: string;
  value: string;
  zones: string[];
  disabled?: boolean;
  onChange: (zone: string) => void;
}) {
  const id = useId();
  // Undefined shows the chosen zone; typing searches.
  const [text, setText] = useState<string>();
  const query = text?.trim().toLowerCase() ?? '';
  const matches = text === undefined ? [] : [
    ...(query && 'floating local wall time'.includes(query) ? [floating] : []),
    ...matchZones(value && !zones.includes(value) ? [value, ...zones] : zones, text).map(({ zone }) => zone),
  ];
  return (
    <div className="calendar-zone-field">
      <label htmlFor={id}>{label}</label>
      <Combobox.Root items={matches} filter={null} inline autoHighlight
        value={value || floating} itemToStringLabel={labelFor}
        onValueChange={(zone: string | null) => {
          if (zone === null) return;
          onChange(zone === floating ? '' : zone);
          setText(undefined);
        }}
        inputValue={text ?? labelFor(value)} onInputValueChange={(next, details) => {
          if (details.reason === 'input-change' || details.reason === 'input-clear') setText(next);
        }}>
        <Combobox.Input id={id} disabled={disabled} spellCheck={false} autoComplete="off"
          aria-description={value || undefined}
          onFocus={(event) => event.currentTarget.select()}
          onBlur={(event) => {
            if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('.calendar-zone-suggestions'))) setText(undefined);
          }}
          onKeyDown={(event) => {
            // Escape puts the chosen zone back before it can close the editor.
            if (event.key === 'Escape' && text !== undefined) {
              event.preventDefault();
              event.stopPropagation();
              setText(undefined);
            }
          }} />
        <Combobox.List className="calendar-attendee-suggestions calendar-zone-suggestions">
          {(zone: string) => (
            <Combobox.Item key={zone} value={zone} className="calendar-attendee-suggestion">
              <bdi>{labelFor(zone)}</bdi>
              {zone !== floating && <small><bdi>{zone}</bdi></small>}
            </Combobox.Item>
          )}
        </Combobox.List>
        {text !== undefined && query && matches.length === 0 && <small role="status">No time zone matches “{text.trim()}”.</small>}
      </Combobox.Root>
    </div>
  );
}
