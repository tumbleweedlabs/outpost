import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import { savePreferences } from '../settings/save-preferences';
import type { AttachmentDestination, AttachmentSyntax } from './attachment-api';
import type { NotesLayout, NotesSort } from './api';

export function useNotesPreferences(userID: string) {
  const queryClient = useQueryClient();
  const { data: preferences, error } = useQuery(preferencesQuery(userID));
  const save = useMutation({
    mutationFn: async (patch: components['schemas']['PreferencePatch']) => {
      if (!preferences) return;
      const response = await apiClient.PATCH('/api/v1/me/preferences', {
        params: { header: { 'If-Match': preferences.etag } }, body: patch,
      });
      await savePreferences(queryClient, userID, response, 'Notes preferences changed in another session. Try again.');
    },
  });
  return {
    layout: preferences?.notes_layout ?? 'compact',
    sort: preferences?.notes_sort ?? 'modified',
    attachmentDestination: preferences?.notes_attachment_destination ?? { location: 'note_folder' as const },
    attachmentSyntax: preferences?.notes_attachment_syntax ?? 'wiki',
    autoUpdateLinks: preferences?.notes_auto_update_links ?? true,
    attachmentPending: save.isPending,
    setAttachmentDestination: (destination: AttachmentDestination) =>
      save.mutateAsync({ notes_attachment_destination: destination }),
    setAttachmentSyntax: (syntax: AttachmentSyntax) => save.mutate({ notes_attachment_syntax: syntax }),
    templatesFolderID: preferences?.notes_templates_folder_id,
    dailyFolderID: preferences?.notes_daily_folder_id,
    dailyTemplateID: preferences?.notes_daily_template_id ?? '',
    disabled: !preferences || save.isPending,
    error: save.error ?? error,
    setLayout: (layout: NotesLayout) => save.mutate({ notes_layout: layout }),
    setSort: (sort: NotesSort) => save.mutate({ notes_sort: sort }),
    save: save.mutate,
  };
}

export function NotesViewControls({ prefs }: { prefs: ReturnType<typeof useNotesPreferences> }) {
  return (
    <>
      <div className="notes-view-controls">
        <label>Sort notes
          <select value={prefs.sort} disabled={prefs.disabled}
            onChange={(event) => prefs.setSort(event.currentTarget.value as NotesSort)}>
            <option value="modified">Modified</option>
            <option value="name">Name</option>
            <option value="created">Created</option>
          </select>
        </label>
        <label>Notes layout
          <select value={prefs.layout} disabled={prefs.disabled}
            onChange={(event) => prefs.setLayout(event.currentTarget.value as NotesLayout)}>
            <option value="compact">Compact</option>
            <option value="comfortable">Comfortable</option>
          </select>
        </label>
      </div>
      {prefs.error && <p className="drive-error" role="alert">{prefs.error.message}</p>}
    </>
  );
}
