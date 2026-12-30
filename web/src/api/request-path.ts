/**
 * Extracts the pathname (stripping query string and fragment) from either a
 * root-relative URL or an absolute URL string.
 */
export function extractRequestPath(rawUrl: string): string {
  if (rawUrl.startsWith('/')) return rawUrl.split(/[?#]/, 1)[0]!;
  try {
    return new URL(rawUrl).pathname;
  } catch {
    return rawUrl.split(/[?#]/, 1)[0]!;
  }
}
