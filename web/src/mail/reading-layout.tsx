import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Columns2, List, Rows2, SlidersHorizontal } from 'lucide-react';
import { apiClient } from '../api/client';
import { IconButton } from '../components/ui/icon-button';
import {
  Menu,
  MenuRadioGroup,
  MenuRadioIndicator,
  MenuRadioItem,
  MenuTrigger,
} from '../components/ui/menu';
import { preferencesQuery } from '../api/queries';
import { savePreferences } from '../settings/save-preferences';
import { PillarViewSwitcher } from '../shell/pillar-frame';
import type { MailLayout } from './reading-split';
import type { MailDensity } from './sender-avatar';
import './reading-split.css';

const layoutOptions: readonly { id: MailLayout; label: string; icon: typeof List }[] = [
  { id: 'right_split', label: 'Right split', icon: Columns2 },
  { id: 'bottom_split', label: 'Top and bottom split', icon: Rows2 },
  { id: 'list', label: 'Full-width list', icon: List },
];

const densityOptions: readonly { id: MailDensity; label: string }[] = [
  { id: 'compact', label: 'Compact' },
  { id: 'comfortable', label: 'Comfortable' },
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
      await savePreferences(
        queryClient,
        userID,
        response,
        'Preferences changed in another session. Try again.',
      );
    },
  });
  // Show the new layout at once, while the save is still on its way.
  const layout: MailLayout =
    (save.isPending ? save.variables : undefined) ?? preferences?.mail_layout ?? 'right_split';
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
        trigger={
          <MenuTrigger
            render={
              <IconButton
                icon={current.icon}
                label="Reading layout"
                className="mail-layout-menu"
                disabled={prefs.disabled}
              />
            }
          />
        }
      >
        <MenuRadioGroup
          value={prefs.layout}
          onValueChange={(id: MailLayout) => {
            prefs.setLayout(id);
            onChange?.(id);
          }}
        >
          {layoutOptions.map(({ id, label, icon: Icon }) => (
            <MenuRadioItem key={id} value={id} className="menu-item" closeOnClick>
              <span className="menu-check">
                <MenuRadioIndicator>
                  <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                </MenuRadioIndicator>
              </span>
              <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
              {label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Menu>
      <PillarViewSwitcher
        label="Reading layout"
        mode="icons"
        className="mail-layout-options"
        options={layoutOptions}
        value={prefs.layout}
        disabled={prefs.disabled}
        onChange={(id) => {
          prefs.setLayout(id);
          onChange?.(id);
        }}
      />
      {prefs.error && (
        <p className="mail-layout-error" role="alert">
          Could not save the layout. {prefs.error.message}
        </p>
      )}
    </div>
  );
}

/** The User's Email message list row density, saved in their preferences. */
export function useMailDensity(userID: string) {
  const queryClient = useQueryClient();
  const { data: preferences, isPending } = useQuery(preferencesQuery(userID));
  const save = useMutation({
    mutationFn: async (density: MailDensity) => {
      if (!preferences) return;
      const response = await apiClient.PATCH('/api/v1/me/preferences', {
        params: { header: { 'If-Match': preferences.etag } },
        body: { mail_density: density },
      });
      await savePreferences(
        queryClient,
        userID,
        response,
        'Preferences changed in another session. Try again.',
      );
    },
  });
  const density: MailDensity =
    (save.isPending ? save.variables : undefined) ?? preferences?.mail_density ?? 'compact';
  return {
    density,
    ready: !isPending,
    disabled: !preferences || save.isPending,
    error: save.error,
    setDensity: (next: MailDensity) => {
      if (next !== density) save.mutate(next);
    },
  };
}

export function MailDensityMenu({ prefs }: { prefs: ReturnType<typeof useMailDensity> }) {
  return (
    <div className="mail-density-picker">
      <Menu
        side="bottom"
        label="Row density"
        trigger={
          <MenuTrigger
            render={
              <IconButton
                icon={SlidersHorizontal}
                label="Row density"
                data-testid="mail-density-menu"
                disabled={prefs.disabled}
              />
            }
          />
        }
      >
        <MenuRadioGroup
          value={prefs.density}
          onValueChange={(id: MailDensity) => prefs.setDensity(id)}
          aria-label="Row density"
        >
          {densityOptions.map(({ id, label }) => (
            <MenuRadioItem key={id} value={id} className="menu-item" closeOnClick>
              <span className="menu-check">
                <MenuRadioIndicator>
                  <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                </MenuRadioIndicator>
              </span>
              {label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </Menu>
      {prefs.error && (
        <p className="mail-layout-error" role="alert">
          Could not save the density. {prefs.error.message}
        </p>
      )}
    </div>
  );
}

/** Row density selector for User Settings → Mail. */
export function MailDensitySetting({ userID }: { userID: string }) {
  const prefs = useMailDensity(userID);
  return (
    <>
      <label className="preference">
        <span>Row density</span>
        <select
          value={prefs.density}
          data-testid="mail-density-select"
          disabled={prefs.disabled}
          onChange={(event) => prefs.setDensity(event.currentTarget.value as MailDensity)}
        >
          {densityOptions.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {prefs.error && (
        <p role="alert" className="inline-error">
          {prefs.error.message}
        </p>
      )}
    </>
  );
}
