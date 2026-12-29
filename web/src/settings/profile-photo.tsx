import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { apiClient } from '../api/client';
import { profileQuery } from '../api/queries';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { showToast } from '../components/ui/toast';
import { PhotoCrop } from '../contacts/contact-photo';
import { UserAvatar } from '../shell/user-avatar';

type User = components['schemas']['UserProfileResponse'];

// The Instance takes a square photo of at most 512 pixels per side.
const photoSize = 512;

/** The crop dialog hands over a JPEG data URI; the Instance wants the bytes. */
function jpegFromDataURI(uri: string): Blob {
  const bytes = Uint8Array.from(atob(uri.slice(uri.indexOf(',') + 1)), (char) =>
    char.charCodeAt(0),
  );
  return new Blob([bytes], { type: 'image/jpeg' });
}

/**
 * The User's own photo: clicking the avatar picks a JPEG or PNG, the crop
 * dialog squares it, and it is uploaded at once. The Workspace Header reads
 * the same profile, so its avatar changes with this one.
 */
export function ProfilePhoto({ user }: { user: User }) {
  const queryClient = useQueryClient();
  const inputID = useId();
  const errorID = useId();
  const [file, setFile] = useState<File>();
  // Each pick opens its own crop dialog (see ContactPhotoEditor).
  const [pick, setPick] = useState(0);
  const [pickError, setPickError] = useState('');

  async function showPhoto(userID: string, photoETag: string | undefined) {
    // An older profile read must not put the old photo back, and a reply that
    // lands after sign-out must not bring the profile back.
    await queryClient.cancelQueries({ queryKey: profileQuery.queryKey });
    queryClient.setQueryData(profileQuery.queryKey, (current) =>
      current && current.id === userID ? { ...current, photo_etag: photoETag } : current,
    );
  }
  const upload = useMutation({
    mutationFn: async (photo: string) => {
      const body = jpegFromDataURI(photo);
      return requireData(
        await apiClient.PUT('/api/v1/me/photo', {
          // The body is the photo itself, not JSON.
          body: '',
          bodySerializer: () => body,
          headers: { 'Content-Type': body.type },
        }),
      );
    },
    async onSuccess(updated) {
      await showPhoto(updated.id, updated.photo_etag);
      showToast({ message: 'Profile photo saved' });
    },
  });
  const remove = useMutation({
    mutationFn: async () => {
      checkResponse(await apiClient.DELETE('/api/v1/me/photo'));
      return user.id;
    },
    async onSuccess(userID) {
      await showPhoto(userID, undefined);
      showToast({ message: 'Profile photo removed' });
    },
  });

  const hasPhoto = Boolean(user.photo_etag);
  const busy = upload.isPending || remove.isPending;
  const error = pickError || upload.error?.message || remove.error?.message;
  function clearError() {
    setPickError('');
    upload.reset();
    remove.reset();
  }

  return (
    <>
      <div className="profile-photo" aria-busy={busy || undefined}>
        <label className="profile-photo-pick" htmlFor={inputID}>
          <UserAvatar
            name={user.display_name || user.username}
            photoETag={user.photo_etag}
            label="Profile photo"
          />
          <span>{upload.isPending ? 'Saving…' : hasPhoto ? 'Replace photo' : 'Add photo'}</span>
          <input
            id={inputID}
            type="file"
            accept="image/jpeg,image/png,.jpg,.jpeg,.png"
            disabled={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorID : undefined}
            onChange={(event) => {
              const input = event.currentTarget;
              const selected = input.files?.[0];
              // Allow re-selecting the same file after a canceled or failed crop.
              input.value = '';
              if (selected) {
                clearError();
                setFile(selected);
                setPick((n) => n + 1);
              }
            }}
          />
        </label>
        {hasPhoto && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              clearError();
              remove.mutate();
            }}
          >
            {remove.isPending ? 'Removing…' : 'Remove photo'}
          </button>
        )}
      </div>
      {error && (
        <p id={errorID} role="alert" className="inline-error profile-photo-error">
          {error}
        </p>
      )}
      {file && (
        <PhotoCrop
          key={pick}
          file={file}
          size={photoSize}
          onClose={() => setFile(undefined)}
          onUse={upload.mutate}
          onError={setPickError}
        />
      )}
    </>
  );
}
