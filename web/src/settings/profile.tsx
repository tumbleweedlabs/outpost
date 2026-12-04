import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { profileQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { showToast } from '../components/ui/toast';
import './profile.css';

type User = components['schemas']['UserProfileResponse'];

/** Profile: the display name is yours to change; username and email are the Admin's. */
export function ProfileSettings({ user: initial }: { user: User }) {
  const queryClient = useQueryClient();
  // The account menu reads the same query, so a saved name shows there at once.
  const user = useQuery(profileQuery).data ?? initial;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const editButton = useRef<HTMLButtonElement>(null);
  const save = useMutation({
    mutationFn: async (displayName: string) =>
      requireData(await apiClient.PATCH('/api/v1/me', { body: { display_name: displayName } })),
    async onSuccess(updated) {
      // An older profile read must not overwrite the new name, and a reply that
      // lands after sign-out must not bring the profile back.
      await queryClient.cancelQueries({ queryKey: profileQuery.queryKey });
      queryClient.setQueryData(profileQuery.queryKey, (current) => current && current.id === updated.id
        ? { ...current, display_name: updated.display_name, updated_at: updated.updated_at }
        : current);
      setEditing(false);
      showToast({ message: 'Display name saved' });
      requestAnimationFrame(() => editButton.current?.focus());
    },
  });

  function start() {
    save.reset();
    setDraft(user.display_name);
    setEditing(true);
  }

  function cancel() {
    // A save already sent can't be called back, so Esc waits for it like Cancel does.
    if (save.isPending) return;
    save.reset();
    setEditing(false);
    requestAnimationFrame(() => editButton.current?.focus());
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const name = draft.trim();
    if (name === user.display_name) { cancel(); return; }
    save.mutate(name);
  }

  const name = user.display_name || user.username;
  return (
    <section className="settings-group profile-settings" aria-labelledby="profile-title" data-testid="profile-settings">
      <h2 id="profile-title">Profile</h2>
      <div className="profile-card">
        <span className="profile-avatar" aria-hidden="true">{Array.from(name.trim())[0]?.toUpperCase() ?? 'U'}</span>
        <div className="profile-rows">
          <div className="profile-row" id="display-name">
            <span className="profile-label">Display name</span>
            {editing ? (
              <form className="profile-edit" onSubmit={submit}
                onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); } }}>
                <input aria-label="Display name" value={draft} maxLength={128} required autoFocus autoComplete="name"
                  aria-invalid={save.error ? true : undefined} aria-describedby={save.error ? 'display-name-error' : undefined}
                  onChange={(event) => setDraft(event.currentTarget.value)} />
                <div className="profile-edit-actions">
                  <button type="submit" className="primary-button" disabled={save.isPending || !draft.trim()}>
                    {save.isPending ? 'Saving…' : 'Save'}
                  </button>
                  <button type="button" className="secondary-button" onClick={cancel} disabled={save.isPending}>Cancel</button>
                </div>
                {save.error && <p id="display-name-error" role="alert" className="inline-error">{save.error.message}</p>}
              </form>
            ) : (
              <span className="profile-value">
                <span>{user.display_name}</span>
                <button ref={editButton} type="button" className="secondary-button" onClick={start}
                  aria-label="Change display name">
                  <Pencil size={14} aria-hidden="true" />Edit
                </button>
              </span>
            )}
          </div>
          <div className="profile-row">
            <span className="profile-label">Username</span>
            <span className="profile-value"><span>{user.username}</span><small className="muted">Managed by your Admin</small></span>
          </div>
          <div className="profile-row">
            <span className="profile-label">Email</span>
            <span className="profile-value"><span>{user.email}</span><small className="muted">Managed by your Admin</small></span>
          </div>
        </div>
      </div>
    </section>
  );
}
