/**
 * Pure Markdown preview derivation for Notes list rows and offline summaries.
 */

const EMPTY_NOTE_PREVIEW = 'Empty note — tap to start writing.';

/**
 * Derives a compact plain-text preview snippet from Markdown note content.
 */
export function deriveNotePreview(content: string): string {
  const lines = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('# '));

  const cleaned = lines
    .join(' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleaned.length === 0) {
    return EMPTY_NOTE_PREVIEW;
  }
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned;
}

function stripFrontmatter(markdown: string): string {
  if (!markdown.startsWith('---')) {
    return markdown;
  }
  const end = markdown.indexOf('\n---', 3);
  if (end < 0) {
    return markdown;
  }
  const after = markdown.indexOf('\n', end + 4);
  return after < 0 ? '' : markdown.slice(after + 1);
}

/** One calm preview line from a Markdown prefix: no frontmatter, headings or marks. */
export function noteListPreview(markdown: string | null | undefined): string {
  if (!markdown) {
    return '';
  }
  const preview = deriveNotePreview(stripFrontmatter(markdown));
  return preview === EMPTY_NOTE_PREVIEW ? '' : preview;
}
