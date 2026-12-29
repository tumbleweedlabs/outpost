const redirectOrigin = 'https://outpost.invalid';
const unsafePath = /\\|(?=\p{ASCII})\p{Cc}/u;

export function validateNext(input: unknown): string {
  if (
    typeof input !== 'string' ||
    input.trim() !== input ||
    !input.startsWith('/') ||
    input.startsWith('//') ||
    unsafePath.test(input)
  ) {
    return '/';
  }

  try {
    const url = new URL(input, redirectOrigin);
    const rawPath = input.split(/[?#]/u, 1)[0] ?? '';
    const path = decodeURIComponent(rawPath);
    const normalized = new URL(redirectOrigin + path.replaceAll('?', '%3F').replaceAll('#', '%23'));
    if (
      url.origin === redirectOrigin &&
      !path.startsWith('//') &&
      !normalized.pathname.startsWith('//') &&
      !unsafePath.test(path)
    ) {
      return input;
    }
  } catch {
    // Malformed path escapes are not safe redirect targets.
  }
  return '/';
}
