import { Mail } from 'lucide-react';
import type { PillarSearchAdapter } from '../shell/search-adapter';
import { openDraft as openMailDraft } from './compose/store';
import { searchMailRequest, validateMailSearch, type MailSearchHit } from './search-query';

export type MailSearchParams = ReturnType<typeof validateMailSearch>;

export interface MailSearchAdapterDeps {
  openDraft?: (draftID: string) => Promise<unknown>;
  search?: typeof searchMailRequest;
}

export function createMailSearchAdapter(
  deps: MailSearchAdapterDeps = {},
): PillarSearchAdapter<MailSearchHit, MailSearchParams> {
  const openDraftFn = deps.openDraft ?? openMailDraft;
  const searchFn = deps.search ?? searchMailRequest;

  return {
    pillar: 'mail',
    label: 'Mail',
    isEnabled: (capabilities) => Boolean(capabilities?.features.mail),
    validateSearch: validateMailSearch,
    extractQuery: (searchParams) => validateMailSearch(searchParams).q ?? '',
    isResultsOpen: (searchParams) => {
      const { q } = validateMailSearch(searchParams);
      return Boolean(q && q.trim() !== '');
    },
    buildResultsNavigation: ({ rawQuery, samePillar, replace }) => {
      const trimmed = rawQuery.trim();
      const finalQ = trimmed || undefined;
      return {
        inputValue: trimmed,
        expectedUrlQuery: trimmed,
        keepPhoneOpen: Boolean(finalQ),
        navigation: {
          to: '/mail',
          search: (previous) =>
            samePillar ? { ...validateMailSearch(previous), q: finalQ } : { q: finalQ },
          replace,
          resetScroll: false,
        },
      };
    },
    buildClearNavigation: () => ({
      to: '/mail',
      search: (previous) => ({ ...validateMailSearch(previous), q: undefined }),
      replace: true,
      resetScroll: false,
    }),
    search: ({ query, limit, timezone }, signal) => searchFn({ q: query, limit, timezone }, signal),
    formatError: () => 'Could not search Mail.',
    mapHits: (hits, { query, navigate }) =>
      hits.map((hit) => ({
        id: 'mail-' + hit.id,
        label: hit.subject_highlight.text || '(No subject)',
        kind: 'result',
        pillar: 'mail',
        icon: Mail,
        path: [hit.from?.name || hit.from?.address, hit.folder_name].filter(Boolean).join(' · '),
        highlight: hit.subject_highlight.text ? hit.subject_highlight : undefined,
        snippet: hit.excerpt,
        dedupeKeys: hit.thread_id ? ['mail-thread:' + hit.thread_id] : undefined,
        run: () => {
          if (hit.id.startsWith('drf_')) {
            navigate({ to: '/mail' });
            void openDraftFn(hit.id).catch(() => undefined);
            return;
          }
          navigate({ to: '/mail', search: { q: query, message: hit.id } });
        },
      })),
  };
}

export const mailSearchAdapter = createMailSearchAdapter();
