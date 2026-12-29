/*
 * Pure non-jumping result merge for Unified Search.
 *
 * Anchors already-displayed local/streaming hits in place as server FTS5 /
 * Semantic Search results arrive, enriches matched rows in place without
 * reordering, deduplicates via primary `id` and secondary `dedupeKeys`, drops
 * stale/deleted/excluded local-only hits safely once the server settles, and
 * appends server-only matches cleanly underneath so the user's active keyboard
 * selection never shifts before they press Enter.
 */
import type { SearchEntry, SearchGroup, SearchPillar } from './search-entries';

export interface SearchMergeAnchor {
  readonly key: string;
  readonly groupOrder: readonly string[];
  readonly entriesByGroup: Readonly<Record<string, readonly SearchEntry[]>>;
  readonly flatEntryIds: readonly string[];
  readonly hasPillarEntries: boolean;
}

export interface PillarMergeInput {
  readonly id: string;
  readonly title: string;
  readonly pillar: SearchPillar;
  readonly seeAllTop?: SearchEntry;
  readonly seeAllBottom?: SearchEntry;
  readonly localEntries: readonly SearchEntry[];
  readonly serverEntries: readonly SearchEntry[];
  readonly hasPinned?: boolean;
  /** True once this pillar's server search succeeded (and is not coordinated-pending). */
  readonly serverSettled?: boolean;
  /** True when the server returned a full limit-sized page (so missing local rows may be lower-ranked rather than deleted). */
  readonly serverReturnedFullPage?: boolean;
  /** Entry IDs excluded by cross-pillar deduplication (e.g. Drive rows superseded by Notes). */
  readonly excludedEntryIds?: ReadonlySet<string>;
}

export interface MergeSearchGroupsInput {
  readonly anchorKey: string;
  readonly prevAnchor: SearchMergeAnchor | null;
  readonly prefixGroups: readonly SearchGroup[];
  readonly pillarGroups: readonly PillarMergeInput[];
  readonly suffixGroups: readonly SearchGroup[];
  readonly highlightedEntryId: string | null;
  readonly userMovedHighlight: boolean;
  readonly allowPinnedTasksPromotion: boolean;
  readonly tasksIsPrimary: boolean;
}

export interface MergeSearchGroupsResult {
  readonly groups: SearchGroup[];
  readonly nextAnchor: SearchMergeAnchor;
}

function mergeDedupeKeys(
  anchored: SearchEntry,
  incoming: SearchEntry,
): readonly string[] | undefined {
  const keys = new Set<string>();
  for (const k of anchored.dedupeKeys ?? []) keys.add(k);
  for (const k of incoming.dedupeKeys ?? []) keys.add(k);
  if (incoming.id !== anchored.id) {
    keys.add('alias:' + incoming.id);
  }
  return keys.size > 0 ? [...keys] : undefined;
}

function entryKeys(entry: SearchEntry): readonly string[] {
  return [entry.id, ...(entry.dedupeKeys ?? [])];
}

function enrichEntryInPlace(anchored: SearchEntry, incoming: SearchEntry): SearchEntry {
  return {
    ...incoming,
    id: anchored.id,
    dedupeKeys: mergeDedupeKeys(anchored, incoming),
  };
}

function findMatchingIndex(
  anchored: SearchEntry,
  pool: readonly SearchEntry[],
  consumed: ReadonlySet<number>,
  reservedExactIds: ReadonlySet<string>,
): number {
  const aliasKeys = new Set<string>([anchored.id]);
  for (const k of anchored.dedupeKeys ?? []) {
    if (k.startsWith('alias:')) aliasKeys.add(k.slice(6));
  }
  for (let i = 0; i < pool.length; i += 1) {
    if (consumed.has(i)) continue;
    if (aliasKeys.has(pool[i]!.id)) return i;
  }

  const secondary = (anchored.dedupeKeys ?? []).filter((k) => !k.startsWith('alias:'));
  if (secondary.length === 0) return -1;
  const secondarySet = new Set(secondary);
  for (let i = 0; i < pool.length; i += 1) {
    if (consumed.has(i)) continue;
    const candidate = pool[i]!;
    if (reservedExactIds.has(candidate.id)) continue;
    if (candidate.dedupeKeys?.some((k) => !k.startsWith('alias:') && secondarySet.has(k))) {
      return i;
    }
  }
  return -1;
}

function mergeLocalAndServerFresh(
  localEntries: readonly SearchEntry[],
  serverEntries: readonly SearchEntry[],
  dropStaleLocal = false,
  excludedEntryIds?: ReadonlySet<string>,
): SearchEntry[] {
  const filteredLocal = excludedEntryIds
    ? localEntries.filter((e) => !excludedEntryIds.has(e.id))
    : localEntries;
  const filteredServer = excludedEntryIds
    ? serverEntries.filter((e) => !excludedEntryIds.has(e.id))
    : serverEntries;

  if (dropStaleLocal) return [...filteredServer];
  if (filteredLocal.length === 0) return [...filteredServer];
  if (filteredServer.length === 0) return [...filteredLocal];

  const reservedExactIds = new Set(filteredLocal.map((e) => e.id));
  const consumedServer = new Set<number>();
  const merged: SearchEntry[] = filteredLocal.map((local) => {
    const idx = findMatchingIndex(local, filteredServer, consumedServer, reservedExactIds);
    if (idx < 0) return local;
    consumedServer.add(idx);
    return enrichEntryInPlace(local, filteredServer[idx]!);
  });

  for (let i = 0; i < filteredServer.length; i += 1) {
    if (!consumedServer.has(i)) merged.push(filteredServer[i]!);
  }
  return merged;
}

function buildFreshPillarGroup(input: PillarMergeInput): SearchGroup | null {
  const dropStale = Boolean(input.serverSettled && !input.serverReturnedFullPage);
  const results = mergeLocalAndServerFresh(
    input.localEntries,
    input.serverEntries,
    dropStale,
    input.excludedEntryIds,
  );
  const entries: SearchEntry[] = [];
  if (input.seeAllTop) entries.push(input.seeAllTop);
  entries.push(...results);
  if (!input.seeAllTop && input.seeAllBottom && results.length > 0) {
    entries.push(input.seeAllBottom);
  }
  if (entries.length === 0) return null;
  return {
    id: input.id,
    title: input.title,
    pillar: input.pillar,
    entries,
  };
}

export function buildSearchMergeAnchor(
  key: string,
  groups: readonly SearchGroup[],
): SearchMergeAnchor {
  const groupOrder: string[] = [];
  const entriesByGroup: Record<string, readonly SearchEntry[]> = {};
  const flatEntryIds: string[] = [];
  let hasPillarEntries = false;
  for (const group of groups) {
    groupOrder.push(group.id);
    entriesByGroup[group.id] = group.entries;
    if (group.pillar !== undefined && group.entries.length > 0) {
      hasPillarEntries = true;
    }
    for (const entry of group.entries) {
      flatEntryIds.push(entry.id);
    }
  }
  return { key, groupOrder, entriesByGroup, flatEntryIds, hasPillarEntries };
}

interface ReconciledAnchoredEntry {
  readonly entry: SearchEntry;
  readonly matchedServer: boolean;
  readonly excluded: boolean;
}

function reconcilePillarEntries(
  anchoredResults: readonly SearchEntry[],
  localEntries: readonly SearchEntry[],
  serverEntries: readonly SearchEntry[],
  dropStaleLocal: boolean,
  excludedEntryIds?: ReadonlySet<string>,
): {
  readonly reconciledAnchored: ReconciledAnchoredEntry[];
  readonly newEntries: SearchEntry[];
} {
  const reservedExactIds = new Set<string>();
  for (const a of anchoredResults) {
    reservedExactIds.add(a.id);
    for (const k of a.dedupeKeys ?? []) {
      if (k.startsWith('alias:')) reservedExactIds.add(k.slice(6));
    }
  }

  const consumedServer = new Set<number>();
  const consumedLocal = new Set<number>();

  const reconciledAnchored: ReconciledAnchoredEntry[] = anchoredResults.map((anchored) => {
    const serverIdx = findMatchingIndex(anchored, serverEntries, consumedServer, reservedExactIds);
    const localIdx = findMatchingIndex(anchored, localEntries, consumedLocal, reservedExactIds);
    if (localIdx >= 0) consumedLocal.add(localIdx);
    const excluded = Boolean(excludedEntryIds?.has(anchored.id));
    if (serverIdx >= 0) {
      consumedServer.add(serverIdx);
      return {
        entry: enrichEntryInPlace(anchored, serverEntries[serverIdx]!),
        matchedServer: true,
        excluded,
      };
    }
    if (localIdx >= 0) {
      return {
        entry: enrichEntryInPlace(anchored, localEntries[localIdx]!),
        matchedServer: false,
        excluded,
      };
    }
    return { entry: anchored, matchedServer: false, excluded };
  });

  const remainingLocal = dropStaleLocal ? [] : localEntries.filter((_, i) => !consumedLocal.has(i));
  const remainingServer = serverEntries.filter((_, i) => !consumedServer.has(i));
  const mergedNew = mergeLocalAndServerFresh(
    remainingLocal,
    remainingServer,
    false,
    excludedEntryIds,
  );

  const anchoredKeySet = new Set<string>();
  for (const r of reconciledAnchored) {
    for (const k of entryKeys(r.entry)) anchoredKeySet.add(k);
  }
  const newEntries = mergedNew.filter((entry) => !anchoredKeySet.has(entry.id));

  return { reconciledAnchored, newEntries };
}

export function mergeSearchGroups(input: MergeSearchGroupsInput): MergeSearchGroupsResult {
  const {
    anchorKey,
    prevAnchor,
    prefixGroups,
    pillarGroups,
    suffixGroups,
    highlightedEntryId,
    userMovedHighlight,
    allowPinnedTasksPromotion,
    tasksIsPrimary,
  } = input;

  // Do not lock in suffix-only renders (e.g. `Go to` / `Commands` on Settings/Admin/Tasks
  // before async local/server results arrive) unless the user actively moved highlight there.
  const hasValidPrev = Boolean(
    prevAnchor &&
    prevAnchor.key === anchorKey &&
    prevAnchor.flatEntryIds.length > 0 &&
    (prevAnchor.hasPillarEntries || userMovedHighlight),
  );

  if (!hasValidPrev || !prevAnchor) {
    const groups: SearchGroup[] = [...prefixGroups];
    for (const pg of pillarGroups) {
      const built = buildFreshPillarGroup(pg);
      if (built) groups.push(built);
    }
    groups.push(...suffixGroups);
    return { groups, nextAnchor: buildSearchMergeAnchor(anchorKey, groups) };
  }

  // Exact `T-<digits>` pinned Task promotion when the user has not explicitly navigated
  // and index 0 is not already a pinned Task (covers both cold Tasks cache AND partial
  // local matches like T-120 appearing before server returns exact pinned T-12).
  if (allowPinnedTasksPromotion && !userMovedHighlight) {
    const tasksInput = pillarGroups.find((pg) => pg.pillar === 'tasks');
    const prevTopTask =
      prevAnchor.groupOrder[0] === 'pillar-tasks'
        ? prevAnchor.entriesByGroup['pillar-tasks']?.[0]
        : undefined;
    if (tasksInput?.hasPinned && !prevTopTask?.pinned) {
      const prevTaskResults = (prevAnchor.entriesByGroup['pillar-tasks'] ?? []).filter(
        (e) => e.kind === 'result',
      );
      const dropStaleTasks = Boolean(
        tasksInput.serverSettled && !tasksInput.serverReturnedFullPage,
      );
      const { reconciledAnchored, newEntries } = reconcilePillarEntries(
        prevTaskResults,
        tasksInput.localEntries,
        tasksInput.serverEntries,
        dropStaleTasks,
      );
      const keptAnchored = reconciledAnchored
        .filter((r) => !r.excluded && (!dropStaleTasks || r.matchedServer))
        .map((r) => r.entry);
      const allTaskEntries = [...keptAnchored, ...newEntries];
      const pinnedEntries = allTaskEntries.filter((e) => e.pinned);
      const restEntries = allTaskEntries.filter((e) => !e.pinned);
      const orderedTasks = [...pinnedEntries, ...restEntries];
      if (orderedTasks.length > 0) {
        const groups: SearchGroup[] = [
          ...prefixGroups,
          { id: tasksInput.id, title: tasksInput.title, pillar: 'tasks', entries: orderedTasks },
        ];
        const pillarById = new Map(pillarGroups.map((pg) => [pg.id, pg]));
        const suffixById = new Map(suffixGroups.map((sg) => [sg.id, sg]));
        const handledPillars = new Set<string>(['pillar-tasks']);
        for (const gid of prevAnchor.groupOrder) {
          if (
            gid === 'pillar-tasks' ||
            prefixGroups.some((g) => g.id === gid) ||
            suffixById.has(gid)
          )
            continue;
          const pg = pillarById.get(gid);
          if (!pg) continue;
          handledPillars.add(gid);
          const prevEntries = prevAnchor.entriesByGroup[gid] ?? [];
          const prevResults = prevEntries.filter((e) => e.kind === 'result');
          const dropStale = Boolean(pg.serverSettled && !pg.serverReturnedFullPage);
          const rec = reconcilePillarEntries(
            prevResults,
            pg.localEntries,
            pg.serverEntries,
            dropStale,
            pg.excludedEntryIds,
          );
          const kept = rec.reconciledAnchored
            .filter((r) => !r.excluded && (!dropStale || r.matchedServer))
            .map((r) => r.entry);
          const entries: SearchEntry[] = [];
          if (pg.seeAllTop) entries.push(pg.seeAllTop);
          entries.push(...kept, ...rec.newEntries);
          if (!pg.seeAllTop && pg.seeAllBottom && entries.length > 0) entries.push(pg.seeAllBottom);
          if (entries.length > 0)
            groups.push({ id: pg.id, title: pg.title, pillar: pg.pillar, entries });
        }
        for (const pg of pillarGroups) {
          if (handledPillars.has(pg.id)) continue;
          const built = buildFreshPillarGroup(pg);
          if (built) groups.push(built);
        }
        groups.push(...suffixGroups);
        return { groups, nextAnchor: buildSearchMergeAnchor(anchorKey, groups) };
      }
    }
  }

  // Protected highlight boundary H in prevAnchor.flatEntryIds.
  const explicitIdx = highlightedEntryId ? prevAnchor.flatEntryIds.indexOf(highlightedEntryId) : -1;
  const protectedIndex = explicitIdx >= 0 ? explicitIdx : 0;

  const prefixById = new Map(prefixGroups.map((g) => [g.id, g]));
  const pillarById = new Map(pillarGroups.map((pg) => [pg.id, pg]));
  const pillarByName = new Map(pillarGroups.map((pg) => [pg.pillar, pg]));
  const suffixById = new Map(suffixGroups.map((g) => [g.id, g]));

  const reconciledByPillar = new Map<
    SearchPillar,
    {
      readonly mainReconciled: ReconciledAnchoredEntry[];
      readonly moreReconciled: ReconciledAnchoredEntry[];
      readonly newEntries: SearchEntry[];
      readonly dropStale: boolean;
    }
  >();

  for (const pg of pillarGroups) {
    const prevMainEntries = prevAnchor.entriesByGroup[pg.id] ?? [];
    const prevMoreEntries = prevAnchor.entriesByGroup['more-' + pg.pillar] ?? [];
    const prevMainResults = prevMainEntries.filter((e) => e.kind === 'result');
    const prevMoreResults = prevMoreEntries.filter((e) => e.kind === 'result');
    if (prevMainResults.length === 0 && prevMoreResults.length === 0) continue;

    const dropStale = Boolean(pg.serverSettled && !pg.serverReturnedFullPage);
    const combinedAnchored = [...prevMainResults, ...prevMoreResults];
    const { reconciledAnchored, newEntries } = reconcilePillarEntries(
      combinedAnchored,
      pg.localEntries,
      pg.serverEntries,
      dropStale,
      pg.excludedEntryIds,
    );
    reconciledByPillar.set(pg.pillar, {
      mainReconciled: reconciledAnchored.slice(0, prevMainResults.length),
      moreReconciled: reconciledAnchored.slice(prevMainResults.length),
      newEntries,
      dropStale,
    });
  }

  const filterAnchoredForStability = (
    items: readonly ReconciledAnchoredEntry[],
    startFlatIndex: number,
    dropStale: boolean,
  ): SearchEntry[] => {
    const out: SearchEntry[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const flatIdx = startFlatIndex + i;
      const shouldDrop = item.excluded || (dropStale && !item.matchedServer);
      // Never drop rows at or above an explicit user keyboard/pointer highlight (would shift activeIndex).
      const protectFromDrop = userMovedHighlight && flatIdx <= protectedIndex;
      if (shouldDrop && !protectFromDrop) continue;
      out.push(item.entry);
    }
    return out;
  };

  const anchoredGroups: SearchGroup[] = [];
  const handledGroupIds = new Set<string>();
  const deferredOverflow: SearchGroup[] = [];
  let cursor = 0;
  let highlightedGroupIdx = -1;

  for (const gid of prevAnchor.groupOrder) {
    const prevEntries = prevAnchor.entriesByGroup[gid] ?? [];
    const groupStart = cursor;
    const groupEnd = cursor + prevEntries.length - 1;
    cursor += prevEntries.length;

    const containsProtected = groupStart <= protectedIndex && protectedIndex <= groupEnd;

    if (prefixById.has(gid)) {
      handledGroupIds.add(gid);
      if (containsProtected) highlightedGroupIdx = anchoredGroups.length;
      anchoredGroups.push(prefixById.get(gid)!);
      continue;
    }

    if (suffixById.has(gid)) {
      handledGroupIds.add(gid);
      if (containsProtected) highlightedGroupIdx = anchoredGroups.length;
      anchoredGroups.push(suffixById.get(gid)!);
      continue;
    }

    const pg = pillarById.get(gid);
    if (pg) {
      handledGroupIds.add(gid);
      const rec = reconciledByPillar.get(pg.pillar);
      const prevTopSeeAll = prevEntries[0]?.kind === 'see-all' ? prevEntries[0] : undefined;
      const prevBottomSeeAll =
        prevEntries.length > 0 &&
        prevEntries.at(-1)?.kind === 'see-all' &&
        prevEntries.at(-1) !== prevTopSeeAll
          ? prevEntries.at(-1)
          : undefined;
      const topSeeAll = prevTopSeeAll ? (pg.seeAllTop ?? prevTopSeeAll) : undefined;
      const bottomSeeAll = prevBottomSeeAll ? (pg.seeAllBottom ?? prevBottomSeeAll) : undefined;

      const resultStartFlatIndex = groupStart + (prevTopSeeAll ? 1 : 0);
      const anchoredResults = rec
        ? filterAnchoredForStability(rec.mainReconciled, resultStartFlatIndex, rec.dropStale)
        : [];
      const dropStale = Boolean(pg.serverSettled && !pg.serverReturnedFullPage);
      const newEntries = rec
        ? rec.newEntries
        : mergeLocalAndServerFresh(
            pg.localEntries,
            pg.serverEntries,
            dropStale,
            pg.excludedEntryIds,
          );

      const insertionFlatIndex = prevBottomSeeAll ? groupEnd : groupEnd + 1;
      const canInsertInline = insertionFlatIndex > protectedIndex;

      const entries: SearchEntry[] = [];
      if (topSeeAll) entries.push(topSeeAll);
      entries.push(...anchoredResults);

      if (canInsertInline) {
        entries.push(...newEntries);
        const hasResults = anchoredResults.length + newEntries.length > 0;
        if (bottomSeeAll && (hasResults || (userMovedHighlight && groupEnd <= protectedIndex))) {
          entries.push(bottomSeeAll);
        } else if (!topSeeAll && pg.seeAllBottom && hasResults) {
          entries.push(pg.seeAllBottom);
        }
      } else {
        const hasResults = anchoredResults.length > 0;
        if (bottomSeeAll && (hasResults || (userMovedHighlight && groupEnd <= protectedIndex))) {
          entries.push(bottomSeeAll);
        }
        if (newEntries.length > 0) {
          deferredOverflow.push({
            id: 'more-' + pg.pillar,
            title: `More in ${pg.title}`,
            pillar: pg.pillar,
            entries: newEntries,
          });
        }
      }

      if (entries.length > 0) {
        if (containsProtected) highlightedGroupIdx = anchoredGroups.length;
        anchoredGroups.push({
          id: pg.id,
          title: pg.title,
          pillar: pg.pillar,
          entries,
        });
      }
      continue;
    }

    if (gid.startsWith('more-')) {
      const pillar = gid.slice(5) as SearchPillar;
      const pgForMore = pillarByName.get(pillar);
      const rec = reconciledByPillar.get(pillar);
      handledGroupIds.add(gid);
      const existingMore = rec
        ? filterAnchoredForStability(rec.moreReconciled, groupStart, rec.dropStale)
        : prevEntries;
      const matchingOverflowIdx = deferredOverflow.findIndex((g) => g.id === gid);
      const entries = [...existingMore];
      if (matchingOverflowIdx >= 0 && groupEnd + 1 > protectedIndex) {
        entries.push(...deferredOverflow[matchingOverflowIdx]!.entries);
        deferredOverflow.splice(matchingOverflowIdx, 1);
      }
      if (entries.length > 0) {
        if (containsProtected) highlightedGroupIdx = anchoredGroups.length;
        anchoredGroups.push({
          id: gid,
          title: pgForMore ? `More in ${pgForMore.title}` : `More in ${pillar}`,
          pillar,
          entries,
        });
      }
    }
  }

  const newPrefixGroups = prefixGroups.filter((g) => !handledGroupIds.has(g.id));
  const newSuffixGroups = suffixGroups.filter((g) => !handledGroupIds.has(g.id));
  const newPillarGroups: SearchGroup[] = [];
  for (const pg of pillarGroups) {
    if (handledGroupIds.has(pg.id)) continue;
    const built = buildFreshPillarGroup(pg);
    if (built) newPillarGroups.push(built);
  }

  const suffixIdSet = new Set(suffixGroups.map((g) => g.id));
  const firstSuffixIdx = anchoredGroups.findIndex((g) => suffixIdSet.has(g.id));
  const highlightInSuffix = firstSuffixIdx >= 0 && highlightedGroupIdx >= firstSuffixIdx;

  const finalGroups = [...anchoredGroups];
  if (newPrefixGroups.length > 0) {
    finalGroups.push(...newPrefixGroups);
  }

  if (highlightInSuffix) {
    finalGroups.push(...newPillarGroups, ...deferredOverflow, ...newSuffixGroups);
  } else {
    const baseInsertIdx = firstSuffixIdx >= 0 ? firstSuffixIdx : finalGroups.length;
    const lastBeforeSuffixIdx = baseInsertIdx - 1;
    const trailingTasksEligible =
      !tasksIsPrimary &&
      lastBeforeSuffixIdx >= 0 &&
      finalGroups[lastBeforeSuffixIdx]?.id === 'pillar-tasks' &&
      lastBeforeSuffixIdx > highlightedGroupIdx;

    if (trailingTasksEligible) {
      const nonTaskNew = newPillarGroups.filter((g) => g.pillar !== 'tasks');
      const taskNew = newPillarGroups.filter((g) => g.pillar === 'tasks');
      finalGroups.splice(lastBeforeSuffixIdx, 0, ...nonTaskNew);
      const afterTasksIdx = lastBeforeSuffixIdx + nonTaskNew.length + 1;
      finalGroups.splice(afterTasksIdx, 0, ...taskNew, ...deferredOverflow);
    } else {
      finalGroups.splice(baseInsertIdx, 0, ...newPillarGroups, ...deferredOverflow);
    }
    finalGroups.push(...newSuffixGroups);
  }

  return {
    groups: finalGroups,
    nextAnchor: buildSearchMergeAnchor(anchorKey, finalGroups),
  };
}
