import type { components } from '../api/schema';

type ContactHit = Pick<components['schemas']['ContactSearchHit'], 'id' | 'address_book' | 'emails' | 'name_highlight'>;

export type AttendeeOption = {
  key: string;
  email: string;
  name?: string;
  addressBook?: string;
};

// The server decides which addresses are valid. This only spots typed text
// that looks like one address so it can be offered as is.
const addressPattern = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

export function splitAddresses(text: string) {
  return text.split(/[,;\n]/).map((part) => part.trim()).filter(Boolean);
}

/** Matches the server: the domain is case-insensitive, the mailbox may not be. */
export function attendeeKey(email: string) {
  const at = email.lastIndexOf('@') + 1;
  return email.slice(0, at) + email.slice(at).toLowerCase();
}

export function addAttendees(chosen: string[], emails: string[]) {
  const next = [...chosen];
  const seen = new Set(chosen.map(attendeeKey));
  for (const email of emails) {
    const key = attendeeKey(email);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(email);
  }
  return next;
}

export function attendeeOptions(text: string, chosen: string[], hits: ContactHit[]): AttendeeOption[] {
  const typed = text.trim();
  if (!typed) return [];
  const seen = new Set(chosen.map(attendeeKey));
  const options: AttendeeOption[] = [];
  if (addressPattern.test(typed) && !seen.has(attendeeKey(typed))) {
    seen.add(attendeeKey(typed));
    options.push({ key: 'typed:' + typed, email: typed });
  }
  for (const hit of hits) {
    for (const email of hit.emails) {
      const key = attendeeKey(email);
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({ key: hit.id + ':' + email, email, name: hit.name_highlight.text, addressBook: hit.address_book });
    }
  }
  return options;
}
