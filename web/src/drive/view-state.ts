import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { checkResponse } from '../api/result';
import type { components } from '../api/schema';
import { savePreferences } from '../settings/save-preferences';
import { configuredShortcuts } from '../shortcuts/registry';
import type { Breadcrumb } from './listing';

export type Layout = components['schemas']['Preferences']['drive_layout'];
export type FolderLayout = components['schemas']['Preferences']['drive_root_layout'];

export function inheritedLayout(crumbs: Breadcrumb[], fallback: Layout): Layout {
  const topFolder = crumbs[0]?.name;
  if (topFolder === 'Photos' || topFolder === 'Videos') return 'grid';
  return fallback;
}

export function useDrivePreferences(userID: string, folder?: string) {
  const queryClient = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const shortcuts = useMemo(() => configuredShortcuts(prefs?.shortcuts)
    .filter(({ scope }) => scope === 'Drive'), [prefs?.shortcuts]);
  const save = useMutation({
    mutationFn: async ({ patch, beforeApply }: {
      patch: components['schemas']['PreferencePatch'];
      beforeApply?: () => Promise<void>;
      hiddenFolder?: string;
    }) => {
      if (!prefs) throw new Error('Could not load Drive preferences.');
      const result = await apiClient.PATCH('/api/v1/me/preferences', {
        params: { header: { 'If-Match': prefs.etag } }, body: patch,
      });
      if (result.data) await beforeApply?.();
      await savePreferences(queryClient, userID, result, 'Drive preferences changed in another session. Try again.');
    },
  });
  // An SSE refresh can deliver the new preference before the local navigation completes.
  const leavingHiddenFolder = save.isPending && !!save.variables?.beforeApply && save.variables.hiddenFolder === folder;
  const showHidden = leavingHiddenFolder || (prefs?.show_hidden_files ?? false);
  const saveFolder = useMutation({
    mutationFn: async ({ id, layout }: { id: string; layout: FolderLayout }) => {
      checkResponse(await apiClient.PUT('/api/v1/drive/items/{id}/layout', {
        params: { path: { id }, query: { show_hidden: showHidden } }, body: { layout },
      }));
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['drive', userID] }),
  });

  return {
    showHidden, shortcuts,
    fallback: prefs?.drive_layout ?? 'list',
    rootLayout: prefs?.drive_root_layout ?? 'default',
    canSave: !!prefs && !save.isPending && !saveFolder.isPending,
    error: save.error ?? saveFolder.error,
    setHidden: (visible: boolean, beforeApply?: () => Promise<void>) => {
      saveFolder.reset();
      save.mutate({ patch: { show_hidden_files: visible }, beforeApply, hiddenFolder: beforeApply ? folder : undefined });
    },
    setFallback: (layout: Layout) => { saveFolder.reset(); save.mutate({ patch: { drive_layout: layout } }); },
    setFolderLayout: (layout: FolderLayout) => {
      if (folder) {
        save.reset();
        saveFolder.mutate({ id: folder, layout });
      } else {
        saveFolder.reset();
        save.mutate({ patch: { drive_root_layout: layout } });
      }
    },
  };
}
