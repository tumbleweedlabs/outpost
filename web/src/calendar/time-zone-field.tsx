import { Combobox } from '@base-ui/react/combobox';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { matchZones, zoneOption } from './time-zones';

const emptyToken = 'floating';
const defaultEmptyLabel = 'Floating (same clock time everywhere)';
const defaultEmptyKeywords = 'floating local wall time';

/**
 * A searchable time zone: typing "tok" finds "Japan Standard Time — Tokyo".
 * The value is an IANA zone ID, or empty for the default/floating option.
 */
export function TimeZoneField({
  id: explicitID,
  label = 'Time zone',
  labelNode,
  emptyLabel = defaultEmptyLabel,
  emptySublabel,
  emptyKeywords = defaultEmptyKeywords,
  showEmptyOnClear = false,
  inputTestID,
  value,
  zones,
  disabled,
  allowFloating = true,
  popoverList = false,
  onChange,
}: {
  id?: string;
  label?: string;
  labelNode?: (htmlFor: string) => ReactNode;
  emptyLabel?: string;
  emptySublabel?: string;
  emptyKeywords?: string;
  showEmptyOnClear?: boolean;
  inputTestID?: string;
  value: string;
  zones: string[];
  disabled?: boolean;
  allowFloating?: boolean;
  /** Renders suggestions in a top-layer manual popover so overflow containers never clip them. */
  popoverList?: boolean;
  onChange: (zone: string) => void;
}) {
  const generatedID = useId();
  const id = explicitID ?? generatedID;
  const inputRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  // Undefined shows the chosen zone; typing searches.
  const [text, setText] = useState<string>();
  const labelFor = (zone: string) => (zone === emptyToken || !zone ? emptyLabel : zoneOption(zone).label);
  const query = text?.trim().toLowerCase() ?? '';
  const emptySearch = `${emptySublabel ?? ''} ${emptyKeywords}`.toLowerCase();
  const emptyMatches = allowFloating && (query ? emptySearch.includes(query) : showEmptyOnClear);
  const matches = text === undefined ? [] : [
    ...(emptyMatches ? [emptyToken] : []),
    ...matchZones(value && !zones.includes(value) ? [value, ...zones] : zones, text).map(({ zone }) => zone),
  ];
  const showPopover = popoverList && matches.length > 0;

  const positionPopover = () => {
    const input = inputRef.current;
    const popup = popoverRef.current;
    if (!input || !popup) return;
    const rect = input.getBoundingClientRect();
    popup.style.insetBlockStart = `${Math.round(rect.bottom + 4)}px`;
    popup.style.insetInlineStart = `${Math.round(rect.left)}px`;
    popup.style.inlineSize = `${Math.round(rect.width)}px`;
  };

  useLayoutEffect(() => {
    if (!popoverList) return;
    const popup = popoverRef.current;
    if (!popup) return;
    if (showPopover) {
      positionPopover();
      if (!popup.matches(':popover-open')) popup.showPopover();
    } else if (popup.matches(':popover-open')) {
      popup.hidePopover();
    }
  }, [popoverList, showPopover, matches.length]);

  useEffect(() => {
    if (!showPopover) return undefined;
    const onMove = () => positionPopover();
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    return () => {
      window.removeEventListener('resize', onMove);
      window.removeEventListener('scroll', onMove, true);
    };
  }, [showPopover]);

  const list = (
    <Combobox.List className="calendar-attendee-suggestions calendar-zone-suggestions">
      {(zone: string) => (
        <Combobox.Item key={zone} value={zone} className="calendar-attendee-suggestion">
          <bdi>{labelFor(zone)}</bdi>
          {zone === emptyToken
            ? (emptySublabel && <small><bdi>{emptySublabel}</bdi></small>)
            : <small><bdi>{zone}</bdi></small>}
        </Combobox.Item>
      )}
    </Combobox.List>
  );

  return (
    <div className="calendar-zone-field">
      {labelNode ? labelNode(id) : <label htmlFor={id}>{label}</label>}
      <Combobox.Root items={matches} filter={null} inline autoHighlight
        value={value || (allowFloating ? emptyToken : 'UTC')} itemToStringLabel={labelFor}
        onValueChange={(zone: string | null) => {
          if (zone === null) return;
          if (!allowFloating && zone === emptyToken) return;
          onChange(zone === emptyToken ? '' : zone);
          setText(undefined);
        }}
        inputValue={text ?? labelFor(value || (allowFloating ? emptyToken : 'UTC'))} onInputValueChange={(next, details) => {
          if (details.reason === 'input-change' || details.reason === 'input-clear') setText(next);
        }}>
        <Combobox.Input ref={inputRef} id={id} data-testid={inputTestID} disabled={disabled} spellCheck={false} autoComplete="off"
          aria-description={value || emptySublabel || undefined}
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
        {popoverList ? (
          <div ref={popoverRef} popover="manual" className="calendar-zone-popover">
            {list}
          </div>
        ) : list}
        {text !== undefined && query && matches.length === 0 && <small role="status">No time zone matches “{text.trim()}”.</small>}
      </Combobox.Root>
    </div>
  );
}
