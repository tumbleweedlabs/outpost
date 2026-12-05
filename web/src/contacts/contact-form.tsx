import { Check, Plus, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import type { components } from '../api/schema';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { Sheet } from '../components/ui/sheet';
import { PillarBar } from '../shell/pillar-frame';
import { newIdempotencyKey } from '../notes/api';
import { addressFields, detailName } from './contact-card';
import { avatarLook } from './contact-list';
import { ContactPhotoEditor } from './contact-photo';

type Card = components['schemas']['ContactOutputBody'];
type Detail = components['schemas']['Detail'];
type Edit = components['schemas']['Edit'];
type Address = components['schemas']['Address'];
type Row = Detail & { key: number; removed: boolean };
type NameField = typeof mainNames[number][0] | typeof moreNames[number][0];

const mainNames = [
  ['first_name', 'First name', 'given-name'],
  ['last_name', 'Last name', 'family-name'],
  ['organization', 'Company', 'organization'],
] as const;
const moreNames = [
  ['name_prefix', 'Name prefix', 'honorific-prefix'],
  ['middle_name', 'Middle name', 'additional-name'],
  ['name_suffix', 'Name suffix', 'honorific-suffix'],
  ['department', 'Department', 'off'],
] as const;
const nameFields = [...mainNames, ...moreNames];

// Email and Phone always keep one empty row at the bottom to type into.
const growing = ['EMAIL', 'TEL'] as const;
const labelChoices: Partial<Record<Detail['kind'], string[]>> = {
  EMAIL: ['Home', 'Work', 'Other'],
  TEL: ['Mobile', 'Home', 'Work', 'Main', 'Other'],
  ADR: ['Home', 'Work', 'Other'],
  URL: ['Home', 'Work', 'Blog', 'Other'],
};
// A new row starts with the label most rows get, so it is not left saying "Label".
const defaultLabels: Partial<Record<Detail['kind'], string>> = { EMAIL: 'Home', TEL: 'Mobile', ADR: 'Home' };
// nextLabel gives a new row the first label its kind has not used yet, the
// usual one first, so a second email reads Work rather than another Home.
function nextLabel(kind: Detail['kind'], rows: Row[]) {
  const usual = defaultLabels[kind];
  const choices = [...(usual ? [usual] : []), ...(labelChoices[kind] ?? []).filter((choice) => choice !== usual)];
  if (!choices.length) return '';
  // The empty Email or Phone row waiting at the bottom is not a use.
  const waiting = (row: Row) => (growing as readonly string[]).includes(row.kind) && blank(row);
  const used = new Set(rows.filter((row) => row.kind === kind && !row.removed && !waiting(row))
    .map((row) => row.label.trim().toLowerCase()));
  return choices.find((choice) => !used.has(choice.toLowerCase())) ?? choices.at(-1)!;
}
const inputTypes: Partial<Record<Detail['kind'], string>> = { EMAIL: 'email', TEL: 'tel', URL: 'url', 'X-SOCIALPROFILE': 'url' };
const autocomplete: Partial<Record<Detail['kind'], string>> = { EMAIL: 'email', TEL: 'tel', URL: 'url' };
// The rarer fields, behind "Add…".
const common: { kind: Detail['kind']; text: string }[] = [
  { kind: 'ADR', text: 'Add address' },
  { kind: 'BDAY', text: 'Add birthday' },
  { kind: 'URL', text: 'Add website' },
  { kind: 'NOTE', text: 'Add note' },
];
const rare: { kind: Detail['kind']; other?: boolean; text: string }[] = [
  { kind: 'NICKNAME', text: 'Nickname' },
  { kind: 'TITLE', text: 'Job title' },
  { kind: 'ANNIVERSARY', text: 'Anniversary' },
  { kind: 'ANNIVERSARY', other: true, text: 'Other important date' },
  { kind: 'IMPP', text: 'Instant messaging' },
  { kind: 'X-SOCIALPROFILE', text: 'Social profile' },
];

// On a phone the form opens as a full-screen sheet.
const phoneQuery = '(width < 768px)';
function subscribePhone(change: () => void) {
  const media = matchMedia(phoneQuery);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
}
export const usePhone = () => useSyncExternalStore(subscribePhone, () => matchMedia(phoneQuery).matches);

const blank = (row: Row) => row.line < 0 && !row.value && !row.removed;

// withBlankRows keeps one empty Email and Phone row at the bottom. Its label
// follows the other rows until someone types one (picked holds those keys).
function withBlankRows(rows: Row[], nextKey: () => number, picked: Set<number>) {
  let out = rows.map((row) => (growing as readonly string[]).includes(row.kind) && blank(row) && !picked.has(row.key)
    ? { ...row, label: nextLabel(row.kind, rows) } : row);
  for (const kind of growing) {
    if (!out.some((row) => row.kind === kind && blank(row))) {
      out = [...out, { kind, line: -1, label: nextLabel(kind, out), value: '', key: nextKey(), removed: false }];
    }
  }
  return out;
}

// changes builds the PATCH or POST body: only what differs from the card.
function changes(card: Card | undefined, names: Record<NameField, string>, rows: Row[], photo: string | undefined) {
  const body: Edit = {};
  if (photo !== undefined) body.photo = photo;
  for (const [field] of nameFields) {
    const value = names[field].trim();
    if (card ? value !== (card[field] ?? '') : !!value) body[field] = value;
  }
  const original = card?.details ?? [];
  const details = rows.flatMap(({ key: _key, removed, ...detail }) => {
    const old = original.find((item) => item.line === detail.line);
    if (removed) return old ? [{ ...detail, value: '', address: undefined }] : [];
    const value = detail.value;
    const addressChanged = addressFields.some(([field]) =>
      (detail.address?.[field] ?? '') !== (old?.address?.[field] ?? ''));
    const dirty = old
      ? value !== old.value || detail.label !== old.label || addressChanged
      : !!value || addressChanged;
    return dirty ? [detail] : [];
  });
  if (details.length) body.details = details;
  return body;
}

export function ContactForm({ card, etag, pending, changed, photos, save, cancel, onDirty, initial, extra, asSheet = false, barReplaced, detailRef, staleNotice }: {
  card?: Card; etag: string; pending: boolean; changed: boolean; photos: boolean;
  save: (body: Edit, key: string, ifMatch: string) => void; cancel: () => void;
  /** Tells the page whether leaving would lose edits. */
  onDirty: (dirty: boolean) => void;
  /** Fills a new Contact's form, as from a mail sender. */
  initial?: { first_name?: string; last_name?: string; email?: string };
  /** Shown above the fields, such as where the Contact is saved. */
  extra?: ReactNode;
  /** Opens in a sheet on desktop too, as over Mail. */
  asSheet?: boolean;
  barReplaced?: boolean;
  detailRef?: Ref<HTMLDivElement>;
  staleNotice?: ReactNode;
}) {
  const [ifMatch] = useState(etag);
  const [original] = useState(card);
  const nextKey = useRef(0);
  const newKey = () => nextKey.current++;
  // Rows whose label was typed or chosen, which keep it.
  const pickedLabels = useRef(new Set<number>());
  const [names, setNames] = useState(() =>
    Object.fromEntries(nameFields.map(([field]) => [field,
      card?.[field] ?? (field === 'first_name' || field === 'last_name' ? initial?.[field] ?? '' : '')])) as Record<NameField, string>);
  const [rows, setRows] = useState(() => withBlankRows([
    ...(card?.details ?? []).map((detail) => ({ ...detail, key: newKey(), removed: false })),
    ...(!card && initial?.email ? [{ kind: 'EMAIL' as const, line: -1, label: defaultLabels.EMAIL ?? '', value: initial.email, key: newKey(), removed: false }] : []),
  ], newKey, pickedLabels.current));
  const [photo, setPhoto] = useState<string>();
  const [focusKey, setFocusKey] = useState<number>();
  const lastAttempt = useRef<{ signature: string; key: string }>(undefined);
  const body = useMemo(() => changes(original, names, rows, photo), [original, names, rows, photo]);
  const dirty = Object.keys(body).length > 0;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (changed || pending) return;
    const signature = JSON.stringify(body);
    if (lastAttempt.current?.signature !== signature) lastAttempt.current = { signature, key: newIdempotencyKey() };
    save(body, lastAttempt.current.key, ifMatch);
  }
  function update(key: number, patch: Partial<Row>) {
    if (patch.label !== undefined) pickedLabels.current.add(key);
    setRows((all) => withBlankRows(all.map((row) => row.key === key ? { ...row, ...patch } : row), newKey, pickedLabels.current));
  }
  function add(kind: Detail['kind'], other?: boolean) {
    const key = newKey();
    const row: Row = { kind, line: -1, label: '', value: '', key, removed: false };
    if (other) row.other_date = true;
    setRows((all) => [...all, { ...row, label: nextLabel(kind, all) }]);
    setFocusKey(key);
  }
  function saveShortcut(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.currentTarget.requestSubmit();
  }
  const live = rows.filter((row) => !row.removed);
  const rest = live.filter((row) => !(growing as readonly string[]).includes(row.kind));
  const name = [names.first_name, names.last_name].filter(Boolean).join(' ') || names.organization;
  const moreOpen = moreNames.some(([field]) => !!card?.[field]);
  const hasBirthday = live.some((row) => row.kind === 'BDAY');
  const phone = usePhone();
  const sheet = phone || asSheet;
  const formID = useId();
  const title = card ? 'Edit contact' : 'New contact';
  const cancelButton = (
    <Tip side="bottom" label="Cancel">
      <button type="button" className="secondary-button" onClick={cancel}>
        <X size={16} strokeWidth={1.5} aria-hidden="true" />Cancel
      </button>
    </Tip>
  );
  const saveButton = (
    <Tip side="bottom" label="Save" shortcut="mod+Enter">
      <button type="submit" form={formID} className="primary-button" disabled={changed || pending}>
        <Check size={16} strokeWidth={1.5} aria-hidden="true" />Save
      </button>
    </Tip>
  );

  const fields = (
    <fieldset className="contact-edit-body" disabled={pending}>
      {extra}
      <div className="contact-edit-names">
        <ContactPhotoEditor src={photo ?? original?.photo_url} editable={photos}
          hasPhoto={photo === undefined ? !!original?.has_photo : !!photo} onChange={setPhoto}
          {...avatarLook(original?.id ?? 'new', name)} />
        <div className="contact-edit-fields">
          {mainNames.map(([field, label, complete]) => (
            <NameInput key={field} field={field} label={label} complete={complete} value={names[field]}
              autoFocus={!card && field === 'first_name'}
              onChange={(value) => setNames((all) => ({ ...all, [field]: value }))} />
          ))}
          <details className="contact-edit-more" open={moreOpen}>
            <summary>More name fields</summary>
            {moreNames.map(([field, label, complete]) => (
              <NameInput key={field} field={field} label={label} complete={complete} value={names[field]}
                onChange={(value) => setNames((all) => ({ ...all, [field]: value }))} />
            ))}
          </details>
        </div>
      </div>
      {growing.map((kind) => (
        <div key={kind} className="contact-edit-rows" role="group" aria-label={kind === 'EMAIL' ? 'Email addresses' : 'Phone numbers'}>
          <span className="contact-edit-group-name" aria-hidden="true">{kind === 'EMAIL' ? 'Email' : 'Phone'}</span>
          {live.filter((row) => row.kind === kind).map((row) => (
            <DetailRow key={row.key} row={row} focus={row.key === focusKey} update={update}
              remove={blank(row) ? undefined : () => removeRow(row)} />
          ))}
        </div>
      ))}
      {rest.length > 0 && <div className="contact-edit-rows">
        {rest.map((row) => <DetailRow key={row.key} row={row} focus={row.key === focusKey} update={update} remove={() => removeRow(row)} />)}
      </div>}
      <div className="contact-edit-add" role="group" aria-label="Add a field">
        {common.filter(({ kind }) => kind !== 'BDAY' || !hasBirthday).map(({ kind, text }) => (
          <button key={kind} type="button" className="contact-edit-add-button" onClick={() => add(kind)}>
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />{text}
          </button>
        ))}
        <Menu side="bottom" align="start" trigger={<MenuTrigger className="contact-edit-add-button">
          <Plus size={14} strokeWidth={1.75} aria-hidden="true" />More fields
        </MenuTrigger>}>
          {rare.map(({ kind, other, text }) => (
            <MenuItem key={text} className="menu-item" onClick={() => add(kind, other)}>{text}</MenuItem>
          ))}
        </Menu>
      </div>
    </fieldset>
  );

  if (sheet) {
    return (
      <Sheet title={title} testID="contact-form-sheet" size={phone ? 'full' : 'auto'} close={cancel} leading={cancelButton} trailing={saveButton}>
        <form id={formID} className="contact-edit" aria-label={title} noValidate onSubmit={submit} onKeyDown={saveShortcut}>
          {staleNotice}
          {fields}
        </form>
      </Sheet>
    );
  }
  return (
    <form id={formID} className="contact-edit-pane" aria-label={title} noValidate onSubmit={submit} onKeyDown={saveShortcut}>
      <PillarBar className="contacts-detail-bar contact-edit-head" replaced={barReplaced}>
        {cancelButton}
        <h2 className="contact-edit-title">{title}</h2>
        {saveButton}
      </PillarBar>
      <div className="contacts-detail-body" ref={detailRef}>
        {staleNotice}
        <div className="contact-edit">{fields}</div>
      </div>
    </form>
  );

  function removeRow(row: Row) {
    if (row.line < 0) setRows((all) => withBlankRows(all.filter((item) => item.key !== row.key), newKey, pickedLabels.current));
    else update(row.key, { removed: true });
  }
}

function NameInput({ field, label, complete, value, autoFocus, onChange }: {
  field: NameField; label: string; complete: string; value: string; autoFocus?: boolean; onChange: (value: string) => void;
}) {
  return (
    <div className="contact-edit-field">
      <label htmlFor={'contact-' + field}>{label}</label>
      <input id={'contact-' + field} name={field} autoComplete={complete} value={value} maxLength={512}
        autoFocus={autoFocus} onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}

function DetailRow({ row, focus, update, remove }: {
  row: Row; focus: boolean; update: (key: number, patch: Partial<Row>) => void; remove?: () => void;
}) {
  const name = detailName(row);
  const choices = labelChoices[row.kind];
  const listID = choices ? 'contact-labels-' + row.kind : undefined;
  const id = 'contact-value-' + row.key;
  return (
    <div className="contact-edit-row" data-kind={row.kind}>
      <label className="contact-edit-row-name" htmlFor={id}>{name}</label>
      <input className="contact-edit-label" aria-label={name + ' label'} placeholder="Label" value={row.label} maxLength={128}
        list={listID} onChange={(event) => update(row.key, { label: event.target.value })} />
      {listID && <datalist id={listID}>{choices!.map((choice) => <option key={choice} value={choice} />)}</datalist>}
      {row.kind === 'ADR' ? (
        <div className="contact-edit-address" id={id} role="group" aria-label={name}>
          {addressFields.map(([field, label]) => (
            <textarea key={field} aria-label={label} placeholder={label} value={row.address?.[field] ?? ''}
              rows={field === 'street' ? 2 : 1} maxLength={4000} data-field={field} autoFocus={focus && field === 'street'}
              onChange={(event) => {
                const address: Address = { ...row.address, [field]: event.target.value };
                update(row.key, { address });
              }} />
          ))}
        </div>
      ) : row.kind === 'NOTE' ? (
        <textarea id={id} value={row.value} maxLength={4000} rows={3} autoFocus={focus}
          onChange={(event) => update(row.key, { value: event.target.value })} />
      ) : (
        <input id={id} type={inputTypes[row.kind] ?? 'text'} autoComplete={autocomplete[row.kind] ?? 'off'} value={row.value}
          maxLength={4000} autoFocus={focus}
          placeholder={row.kind === 'BDAY' || row.kind === 'ANNIVERSARY' ? 'YYYY-MM-DD' : (growing as readonly string[]).includes(row.kind) ? name : undefined}
          onChange={(event) => update(row.key, { value: event.target.value })} />
      )}
      {remove
        ? <IconButton icon={X} className="contact-edit-remove" label={'Remove ' + name.toLowerCase()} onClick={remove} />
        : <span className="contact-edit-remove" aria-hidden="true" />}
    </div>
  );
}
