import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react';
import type { components } from '../api/schema';
import { ContactAvatar } from './contact-photo';
import { groupSelectionLimit } from './contact-groups';

type Summary = components['schemas']['ContactSummary'];
export type ContactSort = 'first' | 'last';

export function displayName(contact: Summary) {
  return contact.display_name ||
    [contact.name_prefix, contact.first_name, contact.middle_name, contact.last_name, contact.name_suffix].filter(Boolean).join(' ') ||
    contact.organization;
}

// stripTag drops a leading [tag] or (tag) and any punctuation, the way the
// server's sort keys do (the contact_sort_keys migration), so "[UI test] Zed" files under Z.
function stripTag(raw: string) {
  const text = raw.replace(/^ +/, '');
  let rest = text;
  if (text.startsWith('[') && text.includes(']')) rest = text.slice(text.indexOf(']') + 1);
  else if (text.startsWith('(') && text.includes(')')) rest = text.slice(text.indexOf(')') + 1);
  return rest.replace(/^[ !-/:-@[-`{-~“”‘’«»¡¿]+/, '') || text;
}

function sortKey(contact: Summary, sort: ContactSort) {
  const first = contact.first_name || '';
  const last = contact.last_name || '';
  const raw = (sort === 'last' ? last || first : first || last) || contact.organization || '';
  return stripTag(raw);
}

// letterOf files accented letters under their base letter, so É joins E.
function letterOf(key: string) {
  const char = (Array.from(key)[0] ?? '').normalize('NFD').replace(/\p{M}/gu, '');
  return /\p{L}/u.test(char) ? char.toUpperCase() : '#';
}

function initials(name: string) {
  const words = stripTag(name).split(/\s+/).filter((word) => /^[\p{L}\p{N}]/u.test(word));
  if (!words.length) return undefined;
  const firstChar = (word = '') => (Array.from(word)[0] ?? '').toUpperCase();
  return words.length > 1 ? firstChar(words[0]) + firstChar(words.at(-1)) : firstChar(words[0]);
}

// A steady hue per Contact, so its initials keep their colour.
function hue(id: string) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return (Math.abs(hash) % 12) * 30;
}

// avatarLook gives a Contact without a photo its coloured initials.
export function avatarLook(id: string, name: string) {
  return { initials: initials(name), style: { '--avatar-hue': hue(id) } as CSSProperties };
}

// The second line tells two people with the same name apart: their
// company, else their email, else their phone.
function secondLine(contact: Summary, name: string) {
  if (contact.organization && contact.organization !== name) return contact.organization;
  return contact.email || contact.phone || '';
}

type Entry =
  | { kind: 'letter'; letter: string; top: number }
  | { kind: 'row'; row: Summary; index: number; top: number };

const rowHeight = 56;
const letterHeight = 28;
const overscan = 360;

function layout(rows: Summary[], sort: ContactSort) {
  const entries: Entry[] = [];
  const rowTops: number[] = [];
  const letters: { letter: string; top: number; index: number }[] = [];
  let top = 0;
  rows.forEach((row, index) => {
    const letter = letterOf(sortKey(row, sort));
    if (letters[letters.length - 1]?.letter !== letter) {
      letters.push({ letter, top, index });
      entries.push({ kind: 'letter', letter, top });
      top += letterHeight;
    }
    rowTops.push(top);
    entries.push({ kind: 'row', row, index, top });
    top += rowHeight;
  });
  return { entries, rowTops, letters, height: top };
}

// firstAt finds the first entry that ends below offset.
function firstAt(entries: Entry[], offset: number) {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const entry = entries[mid]!;
    if (entry.top + (entry.kind === 'row' ? rowHeight : letterHeight) <= offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Lets a page shortcut step through the list as the arrow keys on a row do. */
export type ContactListHandle = { step: (by: 1 | -1) => void; focus: (id: string) => void };

export function ContactList({ rows, sort, selected, disabled, selection, selecting, onToggle, onSelect, handle, pageScroll = false }: {
  rows: Summary[];
  sort: ContactSort;
  selected: string;
  disabled: boolean;
  selection: string[];
  /** A click on a row selects it. Every checkbox shows in this mode, and whenever a row is checked. */
  selecting: boolean;
  onToggle: (row: Summary) => void;
  onSelect: (id: string) => void;
  handle?: Ref<ContactListHandle>;
  /** On a phone the list scrolls with the page instead of in a box of its own. */
  pageScroll?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [bounds, setBounds] = useState({ offset: 0, height: 480 });
  const [focused, setFocused] = useState(-1);
  const focusNext = useRef<number | null>(null);
  const { entries, rowTops, letters, height } = useMemo(() => layout(rows, sort), [rows, sort]);
  useLayoutEffect(() => {
    const index = focusNext.current;
    if (index === null) return;
    const row = viewport.current?.querySelector<HTMLButtonElement>('[data-contact-index="' + index + '"]');
    if (row) {
      focusNext.current = null;
      row.focus();
    }
  });
  // measure reads how much of the list is scrolled past and how much shows.
  function measure() {
    const node = viewport.current;
    if (!node) return { offset: 0, height: 480 };
    if (!pageScroll) return { offset: node.scrollTop, height: node.clientHeight };
    return { offset: -(list.current?.getBoundingClientRect().top ?? 0), height: window.innerHeight };
  }
  const measured = useRef(measure);
  measured.current = measure;
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    const update = () => setBounds(measured.current());
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    if (!pageScroll) return () => observer.disconnect();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [pageScroll]);
  const start = firstAt(entries, bounds.offset - overscan);
  const end = firstAt(entries, bounds.offset + bounds.height + overscan);
  const visible = entries.slice(start, end + 1);
  const shownRows = visible.flatMap((entry) => entry.kind === 'row' ? [entry.index] : []);
  const focusedRow = rows[focused];
  if (focusedRow && !shownRows.includes(focused)) {
    visible.push({ kind: 'row', row: focusedRow, index: focused, top: rowTops[focused] ?? 0 });
  }
  // The letter of the section at the top stays pinned; the next one pushes it up.
  let current = -1;
  for (let i = 0; i < letters.length && letters[i]!.top <= bounds.offset; i++) current = i;
  const pinned = letters[current];
  const next = letters[current + 1];
  const push = next ? Math.min(0, next.top - bounds.offset - letterHeight) : 0;
  // move focuses a row and, outside selection mode, opens it, so the card follows the arrow keys.
  function move(target: number) {
    const node = viewport.current;
    if (target < 0 || target >= rows.length || !node || disabled) return;
    focusNext.current = target;
    if (pageScroll) {
      // The row draws, then focus scrolls it into view (its scroll margins
      // keep it clear of the pinned letter and the tab bar).
      setFocused(target);
    } else {
      const top = rowTops[target] ?? 0;
      // The pinned letter covers the top of the list.
      if (top - letterHeight < node.scrollTop) scrollTo(Math.max(0, top - letterHeight));
      else if (top + rowHeight > node.scrollTop + node.clientHeight) scrollTo(top + rowHeight - node.clientHeight);
      else setBounds(measure());
    }
    if (!selecting) onSelect(rows[target]!.id);
  }
  useImperativeHandle(handle, () => ({
    step: (by) => {
      const from = focused >= 0 ? focused : rows.findIndex(({ id }) => id === selected);
      move(from < 0 ? (by > 0 ? 0 : rows.length - 1) : from + by);
    },
    // focus draws the row if it is out of view, then focuses it.
    focus: (id) => {
      const index = rows.findIndex((row) => row.id === id);
      if (index < 0) return;
      focusNext.current = index;
      setFocused(index);
    },
  }));
  function scrollTo(top: number) {
    const node = viewport.current;
    if (!node) return;
    if (pageScroll) window.scrollTo({ top: window.scrollY + (list.current?.getBoundingClientRect().top ?? 0) + top });
    else node.scrollTop = top;
    setBounds(measure());
  }
  return (
    <div className="contacts-list-frame">
      <div className="contacts-list-scroll" ref={viewport} data-selecting={selecting || selection.length > 0 || undefined}
        data-page-scroll={pageScroll || undefined} onScroll={pageScroll ? undefined : () => setBounds(measure())}>
        {pinned && bounds.offset > 0 && (
          <div className="contacts-letter contacts-letter-pinned" aria-hidden="true" style={{ translate: `0 ${push}px` }}>
            {pinned.letter}
          </div>
        )}
        <ul ref={list} style={{ height }}>
          {visible.map((entry) => entry.kind === 'letter'
            ? <li key={'letter-' + entry.top} className="contacts-letter" aria-hidden="true" style={{ top: entry.top, height: letterHeight }}>{entry.letter}</li>
            : <ContactRow key={entry.row.id} row={entry.row} index={entry.index} top={entry.top} count={rows.length}
              current={selected === entry.row.id} checked={selection.includes(entry.row.id)} selecting={selecting}
              disabled={disabled} full={selection.length >= groupSelectionLimit}
              onFocus={() => setFocused(entry.index)} onBlur={() => setFocused(-1)}
              onToggle={() => onToggle(entry.row)} onSelect={() => onSelect(entry.row.id)}
              onArrow={(step) => move(entry.index + step)} />)}
        </ul>
      </div>
      {letters.length > 1 && (
        <nav className="contacts-letter-index" aria-label="Jump to letter"
          // On a phone the index spans what shows of the list, from its top (or the screen's) to the tab bar.
          style={pageScroll ? { '--index-top': Math.max(0, -bounds.offset) + 'px' } as CSSProperties : undefined}>
          {/* The server sorts accented names after Z, so a letter can head two sections; the index jumps to the first. */}
          {letters.filter(({ letter }, i) => letters.findIndex((other) => other.letter === letter) === i).map(({ letter, top, index }) => (
            <button key={letter} type="button" onClick={() => {
              // Focus follows the jump, so the keyboard carries on from the section.
              focusNext.current = index;
              scrollTo(top);
            }}>{letter}</button>
          ))}
        </nav>
      )}
    </div>
  );
}

function ContactRow({ row, index, top, count, current, checked, selecting, disabled, full, onFocus, onBlur, onToggle, onSelect, onArrow }: {
  row: Summary; index: number; top: number; count: number;
  current: boolean; checked: boolean; selecting: boolean; disabled: boolean; full: boolean;
  onFocus: () => void; onBlur: () => void; onToggle: () => void; onSelect: () => void; onArrow: (step: 1 | -1) => void;
}) {
  const name = displayName(row);
  const detail = secondLine(row, name);
  return (
    <li aria-posinset={index + 1} aria-setsize={count} style={{ top, height: rowHeight }} data-checked={checked || undefined}
      onFocus={onFocus} onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) onBlur();
      }}>
      <label className="contact-checkbox">
        <input type="checkbox" aria-label={'Select ' + name} checked={checked}
          aria-describedby={detail ? 'contact-detail-' + row.id : undefined}
          disabled={disabled || (full && !checked)} onChange={onToggle} />
      </label>
      <button data-contact-index={index} type="button" disabled={disabled} aria-current={current ? 'true' : undefined}
        aria-pressed={selecting ? checked : undefined}
        aria-labelledby={'contact-name-' + row.id} aria-describedby={detail ? 'contact-detail-' + row.id : undefined}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          onArrow(event.key === 'ArrowDown' ? 1 : -1);
        }}
        onClick={selecting ? onToggle : onSelect}>
        <ContactAvatar src={row.photo_url} size={36} {...avatarLook(row.id, name)} />
        <span className="contact-list-text">
          <span className="contact-list-name" id={'contact-name-' + row.id}>{name}</span>
          {detail && <span className="contact-list-detail" id={'contact-detail-' + row.id}>{detail}</span>}
        </span>
      </button>
    </li>
  );
}
