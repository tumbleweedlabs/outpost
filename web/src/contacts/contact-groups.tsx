import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { Dialog } from '../components/ui/dialog';
import { openCompose } from '../mail/compose/store';
import { newIdempotencyKey } from '../notes/api';
import './contact-groups.css';

type Group = components['schemas']['GroupSummary'];
type Scope = { userID: string; bookID: string };
type GroupAction =
  | { kind: 'create'; name: string; key: string }
  | { kind: 'edit'; group: Group; body: components['schemas']['GroupEdit'] }
  | { kind: 'delete'; group: Group };

export const groupSelectionLimit = 200;

function groupKey({ userID, bookID }: Scope) {
  return ['contacts', userID, 'groups', bookID];
}

function membershipKey({ userID, bookID }: Scope) {
  return ['contacts', userID, 'memberships', bookID];
}

export async function refreshContactGroups(cache: ReturnType<typeof useQueryClient>, scope: Scope) {
  await Promise.all([
    cache.invalidateQueries({ queryKey: groupKey(scope) }),
    cache.invalidateQueries({ queryKey: membershipKey(scope) }),
    cache.invalidateQueries({ queryKey: ['contacts', scope.userID, 'list', scope.bookID] }),
    cache.invalidateQueries({ queryKey: ['contacts', scope.userID, 'search'] }),
  ]);
}

export function useBookGroups(scope: Scope) {
  const query = useInfiniteQuery({
    queryKey: groupKey(scope),
    enabled: !!scope.bookID,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/address-books/{id}/groups', {
      params: { path: { id: scope.bookID }, query: { cursor: pageParam } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const groups = query.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  groups.sort((a, b) => a.name.localeCompare(b.name));
  return { groups, query };
}

function useGroupMutation(scope: Scope) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (action: GroupAction) => {
      if (action.kind === 'create') {
        requireData(await apiClient.POST('/api/v1/address-books/{id}/groups', {
          params: { path: { id: scope.bookID } },
          headers: { 'Idempotency-Key': action.key }, body: { name: action.name },
        }));
        return;
      }
      const params = { path: { id: action.group.id } };
      const headers = { 'If-Match': action.group.etag };
      if (action.kind === 'delete') {
        checkResponse(await apiClient.DELETE('/api/v1/contact-groups/{id}', { params, headers }));
      } else {
        requireData(await apiClient.PATCH('/api/v1/contact-groups/{id}', { params, headers, body: action.body }));
      }
    },
    onSuccess: () => refreshContactGroups(cache, scope),
    onError: (error) => {
      if (groupChanged(error)) return refreshContactGroups(cache, scope);
    },
  });
}

function groupChanged(error: Error | null) {
  return error instanceof APIError && (error.status === 404 || error.status === 412);
}

type DialogAction = { kind: 'create' } | { kind: 'rename' | 'delete'; group: Group };

export function ContactGroupSidebar({ scope, groupID, disabled, readOnly, synced, select, addMembers }: {
  scope: Scope;
  groupID: string;
  disabled: boolean;
  /** A read-only Address Book shows its Groups without the editing actions. */
  readOnly?: boolean;
  /** Changes in a synced Address Book also reach its provider. */
  synced?: boolean;
  select: (id: string) => void;
  addMembers: (id: string) => void;
}) {
  const { groups, query } = useBookGroups(scope);
  const [action, setAction] = useState<DialogAction>();
  const allContacts = useRef<HTMLButtonElement>(null);
  const active = groups.find(({ id }) => id === groupID);
  return (
    <div className="contact-groups-sidebar">
      <button type="button" className="section-link" ref={allContacts} aria-current={!groupID ? 'true' : undefined}
        disabled={disabled} onClick={() => select('')}>All Contacts</button>
      <h3>Contact Groups</h3>
      {query.error && <p role="alert">{query.error.message}</p>}
      <ul>
        {groups.map((group) => (
          <li key={group.id}>
            <button type="button" className="section-link" aria-current={groupID === group.id ? 'true' : undefined}
              disabled={disabled} onClick={() => select(group.id)}>{group.name}</button>
          </li>
        ))}
      </ul>
      {query.hasNextPage && <button type="button" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>More Groups</button>}
      {!readOnly && <button type="button" disabled={disabled} onClick={() => setAction({ kind: 'create' })}>New Group</button>}
      {active && <div className="contact-groups-actions">
        <EmailGroupButton key={active.id} group={active} disabled={disabled} />
        {!readOnly && <>
          <button type="button" disabled={disabled} onClick={() => addMembers(active.id)}>Add members</button>
          <button type="button" disabled={disabled} onClick={() => setAction({ kind: 'rename', group: active })}>Rename Group</button>
          <button type="button" disabled={disabled} onClick={() => setAction({ kind: 'delete', group: active })}>Delete Group</button>
        </>}
      </div>}
      {action && <GroupDialog action={action} scope={scope} synced={synced} close={() => setAction(undefined)} deleted={() => {
        select('');
        allContacts.current?.focus();
      }} />}
    </div>
  );
}

// Drafts accept at most 500 recipients per header (routes_compose.go).
const maxGroupRecipients = 500;

// groupEmails collects one address per member of a Contact Group: each
// member's first usable email, without repeats. Stops early past the draft
// recipient cap so the caller can tell the user instead of opening an
// unsendable draft.
export async function groupEmails(groupID: string): Promise<{ addresses: string[]; tooMany: boolean }> {
  const addresses = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const page = requireData(await apiClient.GET('/api/v1/contacts/search', {
      params: { query: { group_id: groupID, has_email: true, limit: 200, cursor } },
    }));
    for (const hit of page.items ?? []) {
      const email = hit.emails[0];
      if (email && !addresses.has(email.toLowerCase())) {
        if (addresses.size >= maxGroupRecipients) return { addresses: [...addresses.values()], tooMany: true };
        addresses.set(email.toLowerCase(), email);
      }
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return { addresses: [...addresses.values()], tooMany: false };
}

// EmailGroupButton opens the composer with every member in Bcc, so members
// do not see each other's addresses.
function EmailGroupButton({ group, disabled }: { group: Group; disabled: boolean }) {
  const [state, setState] = useState<'idle' | 'loading' | 'empty' | 'too-many' | 'error'>('idle');
  async function emailGroup() {
    setState('loading');
    try {
      const { addresses: bcc, tooMany } = await groupEmails(group.id);
      if (tooMany) {
        setState('too-many');
        return;
      }
      if (bcc.length === 0) {
        setState('empty');
        return;
      }
      openCompose({ bcc });
      setState('idle');
    } catch {
      setState('error');
    }
  }
  return (
    <>
      <button type="button" disabled={disabled || state === 'loading'} onClick={() => void emailGroup()}>Email group</button>
      {state === 'empty' && <p role="status">No one in {group.name} has an email address.</p>}
      {state === 'too-many' && (
        <p role="alert">{group.name} has more than {maxGroupRecipients} email addresses. One message can hold up to {maxGroupRecipients} recipients.</p>
      )}
      {state === 'error' && <p role="alert">Could not load the members of {group.name}.</p>}
    </>
  );
}

function GroupDialog({ scope, action, synced, close, deleted }: {
  scope: Scope; action: DialogAction; synced?: boolean; close: () => void; deleted: () => void;
}) {
  const mutation = useGroupMutation(scope);
  const field = useRef<HTMLInputElement>(null);
  const pendingCreate = useRef<{ name: string; key: string }>(undefined);
  const fieldID = useId();
  const stale = groupChanged(mutation.error);
  const title = action.kind === 'create' ? 'New Group' : action.kind === 'rename' ? 'Rename Group' : 'Delete Group';
  const submitLabel = action.kind === 'create' ? 'Create Group' : action.kind === 'rename' ? 'Save name' : 'Confirm Group deletion';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.isPending || stale) return;
    const name = field.current?.value.trim() ?? '';
    let change: GroupAction;
    if (action.kind === 'delete') {
      change = { kind: 'delete', group: action.group };
    } else if (action.kind === 'rename') {
      change = { kind: 'edit', group: action.group, body: { name } };
    } else {
      if (pendingCreate.current?.name !== name) pendingCreate.current = { name, key: newIdempotencyKey() };
      change = { kind: 'create', ...pendingCreate.current };
    }
    mutation.mutate(change, { onSuccess: () => {
      close();
      if (change.kind === 'delete') deleted();
    } });
  }

  return (
    <Dialog title={title} testID="contact-group-dialog" variant="account"
      initialFocus={action.kind === 'delete' ? undefined : field} close={() => { if (!mutation.isPending) close(); }}>
      <form className="account-form" onSubmit={submit}>
        {action.kind === 'delete' ? <p>Delete “{action.group.name}”? Its Contacts will stay in this Address Book.
          {synced && ' The Group will also be deleted from the provider account this Address Book syncs with.'}</p> : (
          <div className="account-field">
            <label htmlFor={fieldID}>Group name</label>
            <input id={fieldID} name="name" ref={field} required maxLength={128} autoComplete="off"
              disabled={mutation.isPending} defaultValue={action.kind === 'rename' ? action.group.name : ''} />
          </div>
        )}
        {mutation.error && <p role="alert">{stale ? 'This Group changed. Close the dialog to see the latest version.' : mutation.error.message}</p>}
        <div className="account-actions">
          <button type="button" className="secondary-button" disabled={mutation.isPending} onClick={close}>Cancel</button>
          <button type="submit" className="primary-button" disabled={mutation.isPending || stale}>{submitLabel}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function GroupAssignment({ scope, contactIDs, existing, bulk, initialGroupID, complete, disabled }: {
  scope: Scope;
  contactIDs: string[];
  existing?: Group[];
  bulk?: boolean;
  initialGroupID?: string;
  complete?: (assigned: string[]) => void;
  disabled?: boolean;
}) {
  const { groups, query } = useBookGroups(scope);
  const mutation = useGroupMutation(scope);
  const [groupID, setGroupID] = useState(initialGroupID ?? '');
  const fieldID = useId();
  const choices = groups.filter(({ id }) => !existing?.some((group) => group.id === id));
  const selected = choices.find(({ id }) => id === groupID);
  const pending = disabled || mutation.isPending;
  if (!bulk && !choices.length && !query.hasNextPage && !query.error) return null;

  return (
    <form className="contact-group-assignment" onSubmit={(event) => {
      event.preventDefault();
      if (!selected || !contactIDs.length || pending) return;
      mutation.mutate({ kind: 'edit', group: selected, body: { add_contact_ids: contactIDs } }, { onSuccess: () => {
        setGroupID('');
        complete?.(contactIDs);
      } });
    }}>
      {choices.length > 0 && <>
        <label htmlFor={fieldID}>{bulk ? 'Group for selected Contacts' : 'Group for this Contact'}</label>
        <select id={fieldID} name="group" required value={selected?.id ?? ''} disabled={pending}
          onChange={(event) => setGroupID(event.target.value)}>
          <option value="">Choose a Group</option>
          {choices.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>
        <button type="submit" disabled={pending || !contactIDs.length}>{bulk ? 'Add selected Contacts' : 'Add to Group'}</button>
      </>}
      {query.hasNextPage && <button type="button" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>More Groups</button>}
      {bulk && query.isSuccess && !groups.length && <p>Create a Group to assign selected Contacts.</p>}
      {(mutation.error || query.error) && <p role="alert">{(mutation.error || query.error)?.message}</p>}
    </form>
  );
}

export function ContactGroupChips({ scope, contactID, readOnly }: { scope: Scope; contactID: string; readOnly?: boolean }) {
  const query = useInfiniteQuery({
    queryKey: [...membershipKey(scope), contactID],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/contacts/{id}/groups', {
      params: { path: { id: contactID }, query: { cursor: pageParam } }, signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const mutation = useGroupMutation(scope);
  const memberships = query.data?.pages.flatMap(({ items }) => items ?? []) ?? [];
  const labels = query.data?.pages[0]?.inline_categories ?? [];

  return (
    <div className="contact-card-groups">
      {memberships.length > 0 && <ul className="contact-group-chips" aria-label="Contact Groups">
        {memberships.map((group) => (
          <li key={group.id}>
            <span>{group.name}</span>
            {!readOnly && <button type="button" aria-label={'Remove from ' + group.name} disabled={mutation.isPending}
              onClick={() => mutation.mutate({ kind: 'edit', group, body: { remove_contact_ids: [contactID] } })}>
              <span aria-hidden="true">×</span>
            </button>}
          </li>
        ))}
      </ul>}
      {labels.length > 0 && <div className="contact-imported-categories">
        <h3>Imported categories</h3>
        <ul className="contact-group-chips">{labels.map((label) => <li key={label}>{label}</li>)}</ul>
      </div>}
      {query.hasNextPage && <button type="button" disabled={query.isFetchingNextPage}
        onClick={() => void query.fetchNextPage()}>More memberships</button>}
      {(mutation.error || query.error) && <p role="alert">{(mutation.error || query.error)?.message}</p>}
      {query.isSuccess && !readOnly && <GroupAssignment scope={scope} contactIDs={[contactID]} existing={memberships}
        disabled={mutation.isPending} />}
    </div>
  );
}
