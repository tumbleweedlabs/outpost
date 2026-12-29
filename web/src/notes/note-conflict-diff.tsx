import { useDeferredValue, useMemo, useState } from 'react';

const excerptLimit = 4000;

function changedExcerpts(latest: string, draft: string) {
  let first = 0;
  const limit = Math.min(latest.length, draft.length);
  while (first < limit && latest[first] === draft[first]) first++;

  let tail = 0;
  while (
    tail < limit - first &&
    latest[latest.length - tail - 1] === draft[draft.length - tail - 1]
  )
    tail++;

  // Show full lines around the changed span, bounded for large notes.
  const lineStart = first === 0 ? 0 : latest.lastIndexOf('\n', first - 1) + 1;
  const start = Math.max(lineStart, first - 200);
  const excerpt = (text: string) => {
    const nextLine = text.indexOf('\n', text.length - tail);
    const end = nextLine === -1 ? text.length : nextLine;
    const value = text
      .slice(start, Math.min(end, start + excerptLimit))
      .replace(/\r/g, '␍')
      .replace(/\uFEFF/g, '[BOM]');
    const beginning = start > lineStart ? '…' : '';
    const ending = end > start + excerptLimit ? '\n…' : '';
    return beginning + value + ending;
  };
  return { latest: excerpt(latest), draft: excerpt(draft) };
}

export function NoteConflictDiff({ latest, draft }: { latest?: string; draft: string }) {
  const [open, setOpen] = useState(false);
  const stableDraft = useDeferredValue(draft);
  const diff = useMemo(() => {
    if (!open || latest === undefined || latest === stableDraft) return;
    return changedExcerpts(latest, stableDraft);
  }, [latest, open, stableDraft]);
  return (
    <details
      className="notes-conflict-diff"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Compare changes</summary>
      {open &&
        (latest === undefined ? (
          <p>The latest version is unavailable. Reconnect to compare changes.</p>
        ) : diff ? (
          <div className="notes-diff-versions">
            <div>
              <strong>Latest in storage</strong>
              <pre>
                <del>{diff.latest || '(empty)'}</del>
              </pre>
            </div>
            <div>
              <strong>Your draft</strong>
              <pre>
                <ins>{diff.draft || '(empty)'}</ins>
              </pre>
            </div>
          </div>
        ) : (
          <p>Both versions have the same text.</p>
        ))}
    </details>
  );
}
