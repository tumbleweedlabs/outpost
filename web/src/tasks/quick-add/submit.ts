import { searchContactsRequest } from '../../contacts/search';
import { searchWorkspaceLinks, toTaskLinkInputs } from '../api/links';
import type { TaskLinkInput } from '../api/types';
import { linkKey, mapSearchResultsToLinkCandidates } from '../link-picker';
import {
  parseQuickAddInput,
  type QuickAddKnownContact,
  type QuickAddParsedChip,
  type QuickAddParserExtension,
} from '../quick-add-parser';
import {
  prefilledWaitingMentionRanges,
  type PickedLinkEntry,
  type TaskQuickAddPrefillLink,
  type TaskQuickAddPrefillWaitingOn,
} from './prefill';
import { formatLinkDisplayTitle, WIKI_LINK_KINDS, WIKI_LINK_ORDER } from './suggestions';

export interface ResolveTypedTokensParams {
  rawValue: string;
  today: string;
  signal: AbortSignal;
  parsedChips: readonly QuickAddParsedChip[];
  pickedContacts: readonly QuickAddKnownContact[];
  pickedLinksByLower: ReadonlyMap<string, PickedLinkEntry>;
  prefilledLinks: readonly TaskQuickAddPrefillLink[];
  prefilledWaitingOn: readonly TaskQuickAddPrefillWaitingOn[];
  extensions?: QuickAddParserExtension;
}

export async function resolveTypedTokensOnSubmit({
  rawValue,
  today,
  signal,
  parsedChips,
  pickedContacts,
  pickedLinksByLower,
  prefilledLinks,
  prefilledWaitingOn,
  extensions,
}: ResolveTypedTokensParams): Promise<{
  result: ReturnType<typeof parseQuickAddInput>;
  resolvedLinks: TaskLinkInput[];
  bareSyntaxTokenOnly: boolean;
}> {
  const extraContacts: QuickAddKnownContact[] = [...pickedContacts];
  const extraLinks = new Map<string, PickedLinkEntry>(pickedLinksByLower);
  const chipRanges = parsedChips.map((c) => ({ start: c.start, end: c.end }));
  const overlapsChip = (start: number, end: number) =>
    chipRanges.some((r) => start < r.end && end > r.start);

  // 1. Collect unpicked [[...]] tokens and single-word @mentions outside existing chip spans.
  const uniqueWikiTokens: string[] = [];
  const seenWiki = new Set<string>();
  for (const m of rawValue.matchAll(/\[\[([^\][|\r\n]+(?:\|[^\][\r\n]+)?)\]\]/g)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlapsChip(start, end)) continue;
    const inner = m[1]!.trim();
    const lower = inner.toLowerCase();
    if (!inner || extraLinks.has(lower) || seenWiki.has(lower)) continue;
    seenWiki.add(lower);
    uniqueWikiTokens.push(inner);
  }

  const waitingMentionRanges = prefilledWaitingMentionRanges(rawValue, prefilledWaitingOn);
  const overlapsWaitingMention = (start: number, end: number) =>
    waitingMentionRanges.some((r) => start < r.end && end > r.start);

  const uniqueMentions: string[] = [];
  const seenMentions = new Set<string>();
  for (const m of rawValue.matchAll(/(^|\s)(@[\p{L}\p{M}\p{N}._+-]+)/gu)) {
    const start = (m.index ?? 0) + m[1]!.length;
    const rawTok = m[2]!;
    const end = start + rawTok.length;
    if (overlapsChip(start, end) || overlapsWaitingMention(start, end)) continue;
    const q = rawTok.slice(1).trim();
    const lower = q.toLowerCase();
    if (!q || seenMentions.has(lower)) continue;
    seenMentions.add(lower);
    uniqueMentions.push(q);
  }

  // 2. Resolve unpicked [[...]] and @mention tokens in parallel (Contacts: existing only).
  await Promise.all([
    ...uniqueWikiTokens.map(async (inner) => {
      try {
        const res = await searchWorkspaceLinks(
          { q: inner, kinds: WIKI_LINK_KINDS, limit: 5 },
          signal,
        );
        const groups = mapSearchResultsToLinkCandidates(res, { filterKind: 'all' });
        groups.sort((a, b) => WIKI_LINK_ORDER[a.kind] - WIKI_LINK_ORDER[b.kind]);
        const candidates = groups.flatMap((g) => g.items);
        const lower = inner.toLowerCase();
        const exact = candidates.find(
          (c) =>
            c.title.trim().toLowerCase() === lower ||
            (c.taskRef && c.taskRef.toLowerCase() === lower) ||
            formatLinkDisplayTitle(c).toLowerCase() === lower,
        );
        if (exact) {
          extraLinks.set(lower, {
            kind: exact.kind,
            targetId: exact.targetID,
            label: exact.title,
          });
        }
      } catch {
        // Leave unresolved [[...]] untouched if search fails or aborts.
      }
    }),
    ...uniqueMentions.map(async (q) => {
      try {
        const res = await searchContactsRequest({ q, limit: 5 }, signal);
        const items = res.items ?? [];
        const lower = q.toLowerCase();
        const exactFull = items.find((c) => {
          const name = (c.name_highlight?.text ?? '').trim().toLowerCase();
          return name === lower || (c.emails ?? []).some((e) => e.trim().toLowerCase() === lower);
        });
        const firstNameMatches = items.filter((c) => {
          const first = (c.name_highlight?.text ?? '').trim().split(/\s+/)[0]?.toLowerCase();
          return first === lower;
        });
        const chosen =
          exactFull ?? (firstNameMatches.length === 1 ? firstNameMatches[0] : undefined);
        if (
          chosen &&
          !extraContacts.some((c) => c.id === chosen.id && c.label.toLowerCase() === lower)
        ) {
          extraContacts.push({ id: chosen.id, label: q });
        }
      } catch {
        // Unknown @text stays plain text.
      }
    }),
  ]);

  const finalExtensions: QuickAddParserExtension = {
    knownContacts: [...(extensions?.knownContacts ?? []), ...extraContacts],
    parseContact: extensions?.parseContact,
    parseLink: (rawInner: string) => {
      const ext = extensions?.parseLink?.(rawInner);
      if (ext) return ext;
      const match = extraLinks.get(rawInner.trim().toLowerCase());
      if (!match) return null;
      return {
        label: match.label,
        linkTarget: linkKey(match.kind, match.targetId),
        linkKind: match.kind,
        targetId: match.targetId,
      };
    },
  };

  const finalParsed = parseQuickAddInput(rawValue, { today, extensions: finalExtensions });

  // Reject input whose only content is bare [[...]] token(s) with no title words, even if unresolved.
  const syntaxParsed = parseQuickAddInput(rawValue, {
    today,
    extensions: {
      ...finalExtensions,
      parseLink: (rawInner: string) => ({ label: rawInner.trim(), linkTarget: rawInner.trim() }),
    },
  });
  const bareSyntaxTokenOnly = syntaxParsed.tokenOnly;

  const resolvedLinks = toTaskLinkInputs([
    ...prefilledLinks.map((link): TaskLinkInput => ({ kind: link.kind, target_id: link.targetID })),
    ...finalParsed.chips.flatMap((chip): TaskLinkInput[] => {
      if (chip.kind === 'contact' && chip.contactId) {
        return [{ kind: 'contact', target_id: chip.contactId }];
      }
      if (chip.kind === 'link' && chip.linkKind && chip.targetId) {
        return [{ kind: chip.linkKind, target_id: chip.targetId }];
      }
      return [];
    }),
  ]);

  return { result: finalParsed, resolvedLinks, bareSyntaxTokenOnly };
}
