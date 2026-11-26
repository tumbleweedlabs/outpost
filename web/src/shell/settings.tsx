import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { themeNames, type Appearance } from '../appearance/theme';

const modes = { system: 'System', light: 'Light', dark: 'Dark' } as const;
const surfaces = { inset: 'Inset & Cards', hybrid: 'Inset & Flat', flat: 'Flat Architectural' } as const;

export function Settings({ userID }: { userID: string }) {
  const queryClient = useQueryClient();
  const options = preferencesQuery(userID);
  const { data: prefs } = useSuspenseQuery(options);
  const change = useMutation({
    mutationFn: async (patch: Partial<Appearance>) => {
      const { data, response } = await apiClient.PATCH('/api/v1/me/preferences', {
        params: { header: { 'If-Match': prefs.etag } },
        body: patch,
      });
      if (response.status === 412) {
        await queryClient.invalidateQueries({ queryKey: options.queryKey });
        throw new Error('Appearance changed in another session. Try again.');
      }
      if (!data) throw new Error('Could not save appearance. Try again.');
      return data;
    },
    async onSuccess(data) {
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      queryClient.setQueryData(options.queryKey, data);
    },
  });

  return (
    <>
      <header className="workspace-heading"><h1>User Settings</h1></header>
      <div className="work-surface settings-surface">
        <section className="settings-group" data-testid="appearance-settings" aria-labelledby="appearance-title">
          <h2 id="appearance-title">Appearance</h2>
          <label className="preference">
            <span>Color mode</span>
            <select value={prefs.mode} data-testid="appearance-mode" disabled={change.isPending}
              onChange={(event) => change.mutate({ mode: event.currentTarget.value as Appearance['mode'] })}>
              {Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="preference">
            <span>Palette</span>
            <select value={prefs.theme} data-testid="appearance-theme" disabled={change.isPending}
              onChange={(event) => change.mutate({ theme: event.currentTarget.value as Appearance['theme'] })}>
              {Object.entries(themeNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="preference">
            <span>Surface</span>
            <select value={prefs.surface} data-testid="appearance-surface" disabled={change.isPending}
              onChange={(event) => change.mutate({ surface: event.currentTarget.value as Appearance['surface'] })}>
              {Object.entries(surfaces).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {change.error && <p role="alert" className="inline-error">{change.error.message}</p>}
        </section>
      </div>
    </>
  );
}
