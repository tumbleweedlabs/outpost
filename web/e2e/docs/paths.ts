import { join } from 'node:path';

export type ShotDestination = 'readme' | 'wiki';

export interface OutputDirs {
  readmeDir: string;
  wikiDir?: string;
}

export function resolveShotOutputPath(
  destination: ShotDestination,
  fileName: string,
  dirs: OutputDirs,
): string | null {
  if (destination === 'readme') {
    return join(dirs.readmeDir, fileName);
  }
  const wiki = dirs.wikiDir?.trim();
  if (!wiki) return null;
  return join(wiki, 'images', fileName);
}
