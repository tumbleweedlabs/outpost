import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { applyAppearance } from '../appearance/use-appearance';
import { preferencesQuery } from '../api/queries';
import { themeNames, type Appearance } from '../appearance/theme';
import { savePreferences } from './save-preferences';
import './appearance.css';

const modes = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
] as const;
const surfaces = [
  { value: 'inset', label: 'Inset & Cards', hint: 'Panels sit on cards' },
  { value: 'hybrid', label: 'Inset & Flat', hint: 'Inset, without cards' },
  { value: 'flat', label: 'Flat Architectural', hint: 'Edge to edge' },
] as const;

export function AppearanceSettings({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs } = useSuspenseQuery(options);
  // Choices show at once. Saves run one after another, each with the newest
  // version tag and every choice not yet saved, so quick clicks never trip
  // over each other or flash back to an older choice.
  const [picked, setPicked] = useState<Partial<Appearance>>({});
  const [failed, setFailed] = useState<string>();
  const unsaved = useRef<Partial<Appearance>>({});
  const mutationKey = ['settings', 'appearance', userID];
  const saved = () => queryClient.getQueryData(options.queryKey) ?? prefs;
  const change = useMutation({
    mutationKey,
    scope: { id: mutationKey.join(':') },
    mutationFn: async () => {
      const body = { ...unsaved.current };
      if (Object.keys(body).length === 0) return saved();
      const result = await savePreferences(queryClient, userID,
        await apiClient.PATCH('/api/v1/me/preferences', {
          params: { header: { 'If-Match': saved().etag } }, body,
        }),
        'Appearance changed in another session. Try again.',
      );
      for (const key of Object.keys(body) as (keyof Appearance)[]) {
        if (unsaved.current[key] === body[key]) delete unsaved.current[key];
      }
      // Choices made while this save ran stay on screen until their own save.
      if (Object.keys(unsaved.current).length > 0) {
        queryClient.setQueryData(options.queryKey, { ...result, ...unsaved.current });
      }
      return result;
    },
    onError(error) {
      unsaved.current = {};
      setPicked({});
      setFailed(error.message);
      void queryClient.invalidateQueries({ queryKey: options.queryKey });
    },
    onSettled() {
      if (queryClient.isMutating({ mutationKey }) > 1) return;
      const { theme, mode, surface } = saved();
      applyAppearance({ theme, mode, surface });
      setPicked({});
    },
  });
  const chosen = { ...prefs, ...picked };

  function pick(patch: Partial<Appearance>) {
    const next = { ...chosen, ...patch };
    unsaved.current = { ...unsaved.current, ...patch };
    setFailed(undefined);
    setPicked((current) => ({ ...current, ...patch }));
    applyAppearance({ theme: next.theme, mode: next.mode, surface: next.surface });
    change.mutate();
  }

  return (
    <section id="appearance" className="settings-group appearance-settings" data-testid="appearance-settings" aria-labelledby="appearance-title">
      <h2 id="appearance-title">Appearance</h2>

      <fieldset className="appearance-choice" data-testid="appearance-mode">
        <legend>Color mode</legend>
        <div className="segmented">
          {modes.map(({ value, label, icon: Icon }) => (
            <label key={value}>
              <input type="radio" name="appearance-mode" value={value} checked={chosen.mode === value}
                onChange={() => pick({ mode: value })} />
              <Icon size={15} aria-hidden="true" />{label}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="appearance-choice" data-testid="appearance-theme">
        <legend>Palette</legend>
        <div className="swatch-grid">
          {Object.entries(themeNames).map(([value, label]) => (
            <label key={value} className="swatch">
              <input type="radio" name="appearance-theme" value={value} checked={chosen.theme === value}
                onChange={() => pick({ theme: value as Appearance['theme'] })} />
              <span className="palette-preview" data-palette-preview={value} aria-hidden="true">
                <span /><span /><span />
              </span>
              <span className="swatch-label">{label}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="appearance-choice" data-testid="appearance-surface">
        <legend>Surface</legend>
        <div className="swatch-grid swatch-grid-wide">
          {surfaces.map(({ value, label, hint }) => (
            <label key={value} className="swatch">
              <input type="radio" name="appearance-surface" value={value} checked={chosen.surface === value}
                onChange={() => pick({ surface: value })} />
              <span className="surface-preview" data-surface-preview={value} aria-hidden="true">
                <span className="surface-rail" /><span className="surface-main"><span /></span>
              </span>
              <span className="swatch-label">{label}<small className="muted">{hint}</small></span>
            </label>
          ))}
        </div>
      </fieldset>
      {failed && <p role="alert" className="inline-error">{failed}</p>}
    </section>
  );
}
