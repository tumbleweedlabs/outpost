import type { components } from '../api/schema';

export function formatLinkUpdates(summary?: components['schemas']['LinkUpdateSummary']) {
  if (!summary) return '';
  const { updated, skipped } = summary;
  const messages = [];
  if (updated) messages.push(`Updated ${updated} ${updated === 1 ? 'link' : 'links'}.`);
  if (skipped) messages.push(`Skipped ${skipped} ${skipped === 1 ? 'link' : 'links'}.`);
  return messages.join(' ');
}
