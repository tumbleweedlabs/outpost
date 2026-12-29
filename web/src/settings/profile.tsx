import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useRef, useState, type FormEvent } from 'react';
import { apiClient } from '../api/client';
import { profileQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { showToast } from '../components/ui/toast';
import { useAutoFocus } from '../lib/use-auto-focus';
import { ProfilePhoto } from './profile-photo';
import './profile.css';

type User = components['schemas']['UserProfileResponse'];

/** Profile: the photo and the display name are yours to change; username and email are the Admin's. */
export function ProfileSettings({ user: initial }: { user: User }) {
  const queryClient = useQueryClient();
  // The account menu reads the same query, so a saved name shows there at once.
  const user = useQuery(profileQuery).data ?? initial;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const editButton = useRef<HTMLButtonElement>(null);
  const draftInputRef = useAutoFocus<HTMLInputElement>(editing);
  // Enter keeps focus on the row; leaving the field lets focus go where it went.
  const refocus = useRef(false);
  // Esc puts the old name back; the blur that follows must not save it.
  const cancelled = useRef(false);
  const save = useMutation({
    mutationFn: async (displayName: string) =>
      requireData(await apiClient.PATCH('/api/v1/me', { body: { display_name: displayName } })),
    async onSuccess(updated) {
      // An older profile read must not overwrite the new name, and a reply that
      // lands after sign-out must not bring the profile back.
      await queryClient.cancelQueries({ queryKey: profileQuery.queryKey });
      queryClient.setQueryData(profileQuery.queryKey, (current) =>
        current && current.id === updated.id
          ? { ...current, display_name: updated.display_name, updated_at: updated.updated_at }
          : current,
      );
      setEditing(false);
      showToast({ message: 'Display name saved' });
      if (refocus.current) requestAnimationFrame(() => editButton.current?.focus());
    },
  });

  function start() {
    save.reset();
    cancelled.current = false;
    setDraft(user.display_name);
    setEditing(true);
  }

  function cancel(returnFocus = true) {
    // A save already sent can't be called back, so Esc waits for it.
    if (save.isPending) return;
    cancelled.current = true;
    save.reset();
    setEditing(false);
    if (returnFocus) requestAnimationFrame(() => editButton.current?.focus());
  }

  /** Saves the draft, or puts the old name back when it is empty or unchanged. */
  function commit(viaEnter: boolean) {
    if (save.isPending) return;
    const name = draft.trim();
    if (!name || name === user.display_name) {
      cancel(viaEnter);
      return;
    }
    refocus.current = viaEnter;
    save.mutate(name);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    commit(true);
  }

  return (
    <section
      className="settings-group profile-settings"
      aria-labelledby="profile-title"
      data-testid="profile-settings"
    >
      <h2 id="profile-title">Profile</h2>
      <div className="profile-card">
        <ProfilePhoto user={user} />
        <div className="profile-rows">
          <div className="profile-row" id="display-name">
            <span className="profile-label">Display name</span>
            {editing ? (
              <form className="profile-edit" onSubmit={submit}>
                <input
                  ref={draftInputRef}
                  aria-label="Display name"
                  value={draft}
                  maxLength={128}
                  autoComplete="name"
                  enterKeyHint="done"
                  readOnly={save.isPending}
                  aria-invalid={save.error ? true : undefined}
                  aria-describedby={save.error ? 'display-name-error' : 'display-name-hint'}
                  onChange={(event) => setDraft(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      cancel();
                    }
                  }}
                  onBlur={() => {
                    if (!cancelled.current) commit(false);
                  }}
                />
                <small id="display-name-hint" className="muted profile-edit-hint">
                  {save.isPending ? 'Saving…' : 'Enter to save · Esc to cancel'}
                </small>
                {save.error && (
                  <p id="display-name-error" role="alert" className="inline-error">
                    {save.error.message}
                  </p>
                )}
              </form>
            ) : (
              <span className="profile-value">
                <span>{user.display_name}</span>
                <button
                  ref={editButton}
                  type="button"
                  className="secondary-button"
                  onClick={start}
                  aria-label="Change display name"
                >
                  <Pencil size={14} aria-hidden="true" />
                  Edit
                </button>
              </span>
            )}
          </div>
          <div className="profile-row">
            <span className="profile-label">Username</span>
            <span className="profile-value">
              <span>{user.username}</span>
              <small className="muted">Managed by your Admin</small>
            </span>
          </div>
          <div className="profile-row">
            <span className="profile-label">Email</span>
            <span className="profile-value">
              <span>{user.email}</span>
              <small className="muted">Managed by your Admin</small>
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
