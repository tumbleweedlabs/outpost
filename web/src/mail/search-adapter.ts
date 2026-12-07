import { Mail } from 'lucide-react';
import type { PillarSearchAdapter } from '../shell/search-adapter';
import { openDraft as openMailDraft } from './compose/store';
import {
  joinMailQuery,
  searchMailRequest,
  splitMailQuery,
  validateMailSearch,
  type MailSearchHit,
} from './search-query';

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
    label: 'Email',
    isEnabled: (capabilities) => Boolean(capabilities?.features.mail),
    validateSearch: validateMailSearch,
    extractQuery: (searchParams) => {
      const { q } = validateMailSearch(searchParams);
      return q ? splitMailQuery(q).text : '';
    },
    isResultsOpen: (searchParams) => {
      const { q } = validateMailSearch(searchParams);
      return Boolean(q && q.trim() !== '');
    },
    buildResultsNavigation: ({ rawQuery, samePillar, replace, currentSearch }) => {
      const currentQ = validateMailSearch(currentSearch).q;
      const existingFilters = samePillar && currentQ ? splitMailQuery(currentQ).filters : [];
      const { text, filters: typedFilters } = splitMailQuery(rawQuery);
      let finalQ: string | undefined;
      if (text.trim() === '' && typedFilters.length === 0) {
        const kept = existingFilters.filter((f) => f !== 'in:anywhere');
        finalQ = joinMailQuery('', kept) || undefined;
      } else {
        const merged = [...existingFilters];
        for (const f of typedFilters) {
          if (!merged.includes(f)) merged.push(f);
        }
        finalQ = joinMailQuery(text, merged) || undefined;
      }
      return {
        inputValue: text,
        expectedUrlQuery: text,
        keepPhoneOpen: Boolean(text.trim() || finalQ),
        navigation: {
          to: '/mail',
          search: (previous) => (samePillar
            ? { ...validateMailSearch(previous), q: finalQ }
            : { q: finalQ }),
          replace,
          resetScroll: false,
        },
      };
    },
    buildClearNavigation: ({ currentSearch }) => {
      const currentQ = validateMailSearch(currentSearch).q;
      const existingFilters = currentQ ? splitMailQuery(currentQ).filters : [];
      const kept = existingFilters.filter((f) => f !== 'in:anywhere');
      const nextQ = joinMailQuery('', kept) || undefined;
      return {
        to: '/mail',
        search: (previous) => ({ ...validateMailSearch(previous), q: nextQ }),
        replace: true,
        resetScroll: false,
      };
    },
    search: ({ query, limit, timezone }, signal) => searchFn({ q: query, limit, timezone }, signal),
    formatError: () => 'Could not search Email.',
    mapHits: (hits, { query, navigate }) => hits.map((hit) => ({
      id: 'mail-' + hit.id,
      label: hit.subject_highlight.text || '(No subject)',
      kind: 'result',
      pillar: 'mail',
      icon: Mail,
      path: [hit.from?.name || hit.from?.address, hit.folder_name].filter(Boolean).join(' · '),
      highlight: hit.subject_highlight.text ? hit.subject_highlight : undefined,
      snippet: hit.excerpt,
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
