import { createContext, useContext } from 'react';

export const CORE_APP_IDS = ['mail', 'calendar', 'contacts', 'tasks', 'notes', 'drive'] as const;

export type CoreAppId = (typeof CORE_APP_IDS)[number];

export interface FrozenAppRouteSnapshot {
  app: CoreAppId;
  active: boolean;
  pathname: string;
  searchStr: string;
  params: Readonly<Record<string, string | undefined>>;
  /** Merged validated search params from the leaf match (e.g. includes `line` on `/notes/$noteId`). */
  search: Readonly<Record<string, unknown>>;
  /** Validated search params from the App's own parent route match (e.g. `/notes` without child `line`). */
  appSearch: Readonly<Record<string, unknown>>;
  historyKey: string;
}

export const AppActivityContext = createContext<FrozenAppRouteSnapshot | null>(null);

export function useAppActivityContext(): FrozenAppRouteSnapshot | null {
  return useContext(AppActivityContext);
}
