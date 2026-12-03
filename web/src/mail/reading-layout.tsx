import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Columns2, List, Rows2 } from 'lucide-react';
import { apiClient } from '../api/client';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuRadioGroup, MenuRadioIndicator, MenuRadioItem, MenuTrigger } from '../components/ui/menu';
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
  const current = layoutOptions.find(({ id }) => id === prefs.layout) ?? layoutOptions[0]!;
  return (
    <div className="mail-layout-picker">
      {/* A narrow list has room for one Layout button; a wide one shows all three. */}
      <Menu
        side="bottom"
        trigger={<MenuTrigger render={<IconButton icon={current.icon} label="Reading layout" size={15} className="mail-layout-menu" disabled={prefs.disabled} />} />}
      >
        <MenuRadioGroup value={prefs.layout} onValueChange={(id: MailLayout) => { prefs.setLayout(id); onChange?.(id); }}>
          {layoutOptions.map(({ id, label, icon: Icon }) => (
            <MenuRadioItem key={id} value={id} className="menu-item" closeOnClick>
              <span className="menu-check"><MenuRadioIndicator><Check size={14} aria-hidden="true" /></MenuRadioIndicator></span>
              <Icon size={15} aria-hidden="true" />
              {label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Menu>
      <div className="mail-layout-options" role="group" aria-label="Reading layout">
        {layoutOptions.map(({ id, label, icon: Icon }) => (
          <IconButton
            key={id}
            icon={Icon}
            label={label}
            size={15}
            className="mail-layout-option"
            aria-pressed={prefs.layout === id}
            disabled={prefs.disabled}
            onClick={() => {
              prefs.setLayout(id);
              onChange?.(id);
            }}
          />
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
