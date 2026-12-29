import type { QueryClient } from '@tanstack/react-query';
import type { UseNavigateResult } from '@tanstack/react-router';
import { apiClient } from '../api/client';
import { capabilitiesQuery } from '../api/queries';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import type { CalendarSearch } from '../calendar/dates';
import { showToast } from '../components/ui/toast';
import { removeRecentItem } from '../shell/recent-items';
import { isMarkdownFile } from './api';
import type { ItemLinkKind, ItemLinkURIParams, ParsedItemLinkURI } from './item-link-uri';

export type ItemLinkResolution = components['schemas']['ItemLinkResolution'];
export interface WorkspaceCapabilities {
  features: {
    mail?: boolean;
    drive?: boolean;
    calendar?: boolean;
    contacts?: boolean;
  };
}

type CapabilityFeatureKey = keyof WorkspaceCapabilities['features'];

export const ITEM_LINK_PILLAR_META: Record<
  ItemLinkKind,
  { feature?: CapabilityFeatureKey; displayName: string }
> = {
  contact: { feature: 'contacts', displayName: 'Contacts' },
  email: { feature: 'mail', displayName: 'Email' },
  task: { displayName: 'Tasks' },
  event: { feature: 'calendar', displayName: 'Calendar' },
  file: { feature: 'drive', displayName: 'Drive' },
  note: { feature: 'drive', displayName: 'Notes' },
};

const KIND_NOUNS: Record<ItemLinkKind, string> = {
  contact: 'contact',
  email: 'email',
  task: 'task',
  event: 'calendar event',
  file: 'file',
  note: 'note',
};

export function itemLinkPillarName(kind: ItemLinkKind): string {
  return ITEM_LINK_PILLAR_META[kind].displayName;
}

export function isPillarDisabledInCapabilities(
  capabilities: Pick<WorkspaceCapabilities, 'features'> | undefined,
  kind: ItemLinkKind,
): boolean {
  const feature = ITEM_LINK_PILLAR_META[kind].feature;
  if (!capabilities || !feature) return false;
  return capabilities.features[feature] === false;
}

/**
 * Resolves an `outpost-item://` link via `POST /api/v1/notes/resolve-item-link`.
 * Shared by both click-through navigation (#711) and `@` picker canonical URI
 * resolution (#712).
 */
export async function resolveItemLink(
  params: ItemLinkURIParams,
  signal?: AbortSignal,
): Promise<ItemLinkResolution> {
  return requireData(
    await apiClient.POST('/api/v1/notes/resolve-item-link', {
      signal,
      body: {
        kind: params.kind,
        target_id: params.targetID,
        ...(params.fallbackKey ? { fallback_key: params.fallbackKey } : {}),
        ...(params.recurrenceID ? { recurrence_id: params.recurrenceID } : {}),
        ...(params.date ? { date: params.date } : {}),
      },
    }),
  );
}

export type ItemLinkNavigationPlan =
  | {
      action: 'navigate';
      to:
        | '/mail'
        | '/calendar'
        | '/contacts'
        | '/tasks'
        | '/tasks/$taskRef'
        | '/drive'
        | '/notes'
        | '/notes/$noteId';
      params?: Record<string, string>;
      search?: Record<string, unknown>;
      toast?: string;
    }
  | {
      action: 'open-draft';
      draftID: string;
    }
  | {
      action: 'toast';
      message: string;
      pruneRecent?: boolean;
    };

/**
 * Computes the exact Outpost Pillar route or user feedback for a resolved
 * `outpost-item://` target.
 */
export function planItemLinkNavigation(
  resolved: ItemLinkResolution,
  requested: Pick<ParsedItemLinkURI, 'kind' | 'targetID'>,
): ItemLinkNavigationPlan {
  if (resolved.status === 'deleted') {
    const noun = KIND_NOUNS[requested.kind] ?? 'linked item';
    return {
      action: 'toast',
      message: `This ${noun} was deleted.`,
      pruneRecent: true,
    };
  }

  if (resolved.status === 'trashed') {
    switch (resolved.kind) {
      case 'note':
        return {
          action: 'navigate',
          to: '/notes',
          search: { in: 'deleted' },
          toast: 'This note is in Trash.',
        };
      case 'file':
        return {
          action: 'navigate',
          to: '/drive',
          search: { view: 'trash' },
          toast: resolved.is_folder ? 'This folder is in Trash.' : 'This file is in Trash.',
        };
      case 'task': {
        const ref = resolved.parent_ref || resolved.ref;
        if (ref) {
          return {
            action: 'navigate',
            to: '/tasks/$taskRef',
            params: { taskRef: ref },
            search: { view: 'trash' },
            toast: 'This task is in Trash.',
          };
        }
        return {
          action: 'navigate',
          to: '/tasks',
          search: { view: 'trash' },
          toast: 'This task is in Trash.',
        };
      }
      case 'email':
        return {
          action: 'navigate',
          to: '/mail',
          search: { message: resolved.target_id },
          toast: 'This email is in Trash.',
        };
      default:
        return {
          action: 'toast',
          message: `This ${KIND_NOUNS[resolved.kind] ?? 'linked item'} is in Trash.`,
        };
    }
  }

  // status === 'live'
  switch (resolved.kind) {
    case 'contact':
      return {
        action: 'navigate',
        to: '/contacts',
        search: { contact: resolved.target_id },
      };

    case 'task': {
      const taskRef = resolved.parent_ref || resolved.ref || resolved.target_id;
      return {
        action: 'navigate',
        to: '/tasks/$taskRef',
        params: { taskRef },
        search: resolved.archived ? { view: 'archive' } : {},
      };
    }

    case 'email':
      if (resolved.is_draft && resolved.target_id.startsWith('drf_')) {
        return {
          action: 'open-draft',
          draftID: resolved.target_id,
        };
      }
      return {
        action: 'navigate',
        to: '/mail',
        search: { message: resolved.target_id },
      };

    case 'event': {
      const search: CalendarSearch = {
        event: resolved.target_id,
        ...(resolved.date ? { date: resolved.date } : {}),
        ...(resolved.recurrence_id ? { occurrence: resolved.recurrence_id } : {}),
        ...(resolved.recurrence_id && resolved.date ? { occurrenceDate: resolved.date } : {}),
      };
      return {
        action: 'navigate',
        to: '/calendar',
        search,
      };
    }

    case 'note':
    case 'file': {
      if (resolved.is_folder) {
        return {
          action: 'navigate',
          to: '/drive',
          search: {
            folder: resolved.target_id,
            ...(resolved.hidden ? { hidden: true } : {}),
          },
        };
      }
      if (resolved.in_note_folder) {
        return {
          action: 'navigate',
          to: '/notes/$noteId',
          params: { noteId: resolved.target_id },
          search: {},
        };
      }
      const nameOrPath = resolved.rel_path || resolved.title;
      if (!resolved.hidden && nameOrPath && isMarkdownFile(nameOrPath)) {
        return {
          action: 'navigate',
          to: '/drive',
          search: {
            ...(resolved.parent_id ? { folder: resolved.parent_id } : {}),
            file: resolved.target_id,
          },
        };
      }
      return {
        action: 'navigate',
        to: '/drive',
        search: {
          ...(resolved.parent_id ? { folder: resolved.parent_id } : {}),
          preview: resolved.target_id,
          ...(resolved.hidden ? { hidden: true } : {}),
        },
      };
    }
  }
}

export async function openItemLink({
  userID,
  queryClient,
  navigate,
  parsed,
}: {
  userID: string;
  queryClient: QueryClient;
  navigate: UseNavigateResult<string>;
  parsed: ParsedItemLinkURI;
}): Promise<void> {
  const cachedCaps = queryClient.getQueryData<WorkspaceCapabilities>(
    capabilitiesQuery(userID).queryKey,
  );
  if (isPillarDisabledInCapabilities(cachedCaps, parsed.kind)) {
    showToast({
      id: `item-link-disabled-${parsed.kind}`,
      message: `${itemLinkPillarName(parsed.kind)} is turned off in this Workspace.`,
    });
    return;
  }

  try {
    const resolved = await resolveItemLink(parsed);
    const plan = planItemLinkNavigation(resolved, parsed);
    if (plan.action === 'toast') {
      if (plan.pruneRecent) {
        removeRecentItem(userID, parsed.kind, parsed.targetID);
        if (resolved.target_id && resolved.target_id !== parsed.targetID) {
          removeRecentItem(userID, resolved.kind, resolved.target_id);
        }
      }
      showToast({
        id: `item-link-missing-${parsed.kind}-${parsed.targetID}`,
        message: plan.message,
      });
      return;
    }

    if (plan.action === 'open-draft') {
      await navigate({ to: '/mail' });
      const { openDraft } = await import('../mail/compose/store');
      await openDraft(plan.draftID);
      return;
    }

    if (plan.toast) {
      showToast({
        id: `item-link-trash-${parsed.kind}-${resolved.target_id}`,
        message: plan.toast,
      });
    }
    await navigate({
      to: plan.to,
      ...(plan.params ? { params: plan.params } : {}),
      ...(plan.search ? { search: plan.search } : {}),
    } as Parameters<typeof navigate>[0]);
  } catch (err) {
    if (
      err instanceof APIError &&
      err.status === 503 &&
      (err.code === 'pillar_disabled' || err.code === 'service_unavailable')
    ) {
      showToast({
        id: `item-link-disabled-${parsed.kind}`,
        message:
          err.message || `${itemLinkPillarName(parsed.kind)} is turned off in this Workspace.`,
      });
      return;
    }
    showToast({
      id: `item-link-error-${parsed.kind}-${parsed.targetID}`,
      message: 'Could not open linked item',
      detail: err instanceof Error ? err.message : undefined,
      tone: 'error',
    });
  }
}
