import { Combobox } from '@base-ui/react/combobox';
import { skipToken, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { searchContactsRequest } from '../contacts/search';
import { addAttendees, attendeeKey, attendeeOptions, splitAddresses } from './attendees';

const suggestionLimit = 8;

/**
 * Attendee chips with Contacts suggestions. Typed text that is not yet a chip
 * stays in `text`, so saving the event still includes it.
 */
export function AttendeeField({ userID, attendees, text, setAttendees, setText }: {
  userID: string;
  attendees: string[];
  text: string;
  setAttendees: (update: (current: string[]) => string[]) => void;
  setText: (text: string) => void;
}) {
  const id = useId();
  const q = text.trim();
  const [settled, setSettled] = useState(q);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(q), 150);
    return () => window.clearTimeout(timer);
  }, [q]);
  const ready = q !== '' && q === settled;
  const results = useQuery({
    queryKey: ['contacts', userID, 'search', 'attendees', settled],
    queryFn: ready ? ({ signal }) => searchContactsRequest({ q: settled, has_email: true, limit: suggestionLimit }, signal) : skipToken,
  });
  const options = attendeeOptions(text, attendees, ready ? results.data?.items ?? [] : []);
  const byEmail = new Map(options.map((option) => [option.email, option]));
  const open = !dismissed && options.length > 0;

  function changeText(value: string) {
    setDismissed(false);
    const parts = value.split(/[,;\n]/);
    // A pasted or typed separator finishes every address before it.
    const rest = parts.pop() ?? '';
    if (parts.length) setAttendees((current) => addAttendees(current, splitAddresses(parts.join(','))));
    setText(parts.length ? rest.trimStart() : value);
  }

  return (
    <div className="calendar-attendees">
      <label htmlFor={id + '-input'}>Add attendee</label>
      <Combobox.Root items={options.map((option) => option.email)} filter={null} inline multiple autoHighlight
        open={open} onOpenChange={(next) => { if (!next) setDismissed(true); }}
        value={attendees} isItemEqualToValue={(item: string, value: string) => attendeeKey(item) === attendeeKey(value)}
        onValueChange={(next: string[]) => {
          setAttendees(() => addAttendees([], next));
          setText('');
        }}
        inputValue={text} onInputValueChange={(value, details) => {
          if (details.reason !== 'input-clear') changeText(value);
        }}>
        {attendees.length > 0 && <ul className="calendar-attendee-list" aria-label="Attendees">
          {attendees.map((email) => (
            <li key={attendeeKey(email)}>
              <bdi>{email}</bdi>
              <button type="button" aria-label={'Remove ' + email}
                onClick={() => setAttendees((current) => current.filter((value) => value !== email))}>
                <X size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>}
        <Combobox.Input id={id + '-input'} spellCheck={false} autoComplete="off" aria-describedby={id + '-hint'}
          onFocus={() => setDismissed(false)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              if (event.key === 'Enter') event.preventBaseUIHandler();
              return;
            }
            // Keep Escape inside the field while suggestions are showing.
            if (event.key === 'Escape' && open) event.preventDefault();
          }} />
        <small id={id + '-hint'}>Search Contacts by name or address, or type an email address. Separate several with commas.</small>
        <Combobox.List className="calendar-attendee-suggestions">
          {(email: string) => {
            const option = byEmail.get(email);
            return (
              <Combobox.Item key={email} value={email} className="calendar-attendee-suggestion">
                {option?.name ? <>
                  <bdi>{option.name}</bdi>
                  <small><bdi>{email}</bdi>{option.addressBook && <> · <bdi>{option.addressBook}</bdi></>}</small>
                </> : <bdi>Add {email}</bdi>}
              </Combobox.Item>
            );
          }}
        </Combobox.List>
        {ready && results.isError && <p role="alert">Could not search Contacts.</p>}
      </Combobox.Root>
    </div>
  );
}
