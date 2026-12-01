import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Columns2, List, Rows2 } from 'lucide-react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { savePreferences } from '../settings/save-preferences';
import type { MailLayout } from './reading-split';
import './reading-split.css';

const layoutOptions: readonly { id: MailLayout; label: string; icon: typeof List }[] = [
  { id: 'right_split', label: 'Right split', icon: Columns2 },
  { id: 'bottom_split', label: 'Top and bottom split', icon: Rows2 },
  { id: 'list', label: 'Full-width list', icon: List },
];

/** The User's Email reading layout, saved in their preferences. */
export function useMailLayout(userID: string) {
  const queryClient = useQueryClient();
  const { data: preferences, isPending } = useQuery(preferencesQuery(userID));
  const save = useMutation({
    mutationFn: async (layout: MailLayout) => {
      if (!preferences) return;
      const response = await apiClient.PATCH('/api/v1/me/preferences', {
        params: { header: { 'If-Match': preferences.etag } },
        body: { mail_layout: layout },
      });
      await savePreferences(queryClient, userID, response, 'Preferences changed in another session. Try again.');
    },
  });
  // Show the new layout at once, while the save is still on its way.
  const layout: MailLayout = (save.isPending ? save.variables : undefined) ?? preferences?.mail_layout ?? 'right_split';
  return {
    layout,
    /** False until the saved layout is known, so the page doesn't flash the default. */
    ready: !isPending,
    // One save at a time, so each one carries the newest version tag.
    disabled: !preferences || save.isPending,
    error: save.error,
    setLayout: (next: MailLayout) => {
      if (next !== layout) save.mutate(next);
    },
  };
}

export function MailLayoutPicker({
  prefs,
  onChange,
}: {
  prefs: ReturnType<typeof useMailLayout>;
  onChange?: (layout: MailLayout) => void;
}) {
  return (
    <div className="mail-layout-picker">
      <div className="mail-layout-options" role="group" aria-label="Reading layout">
        {layoutOptions.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            className="mail-layout-option"
            aria-label={label}
            title={label}
            aria-pressed={prefs.layout === id}
            disabled={prefs.disabled}
            onClick={() => {
              prefs.setLayout(id);
              onChange?.(id);
            }}
          >
            <Icon size={15} aria-hidden="true" />
          </button>
        ))}
      </div>
      {prefs.error && (
        <p className="mail-layout-error" role="alert">
          Could not save the layout. {prefs.error.message}
        </p>
      )}
    </div>
  );
}
