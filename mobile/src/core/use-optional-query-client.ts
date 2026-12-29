import { QueryClientContext, type QueryClient } from '@tanstack/react-query';
import { useContext } from 'react';

/**
 * Returns the nearest TanStack `QueryClient` from React context, or `null` when
 * rendered outside a `QueryClientProvider` (for example in isolated unit tests).
 *
 * Unlike `useQueryClient()`, reading `QueryClientContext` directly obeys React's
 * Rules of Hooks unconditionally without throwing inside a `try/catch` block.
 */
export function useOptionalQueryClient(): QueryClient | null {
  return useContext(QueryClientContext) ?? null;
}
