export type BuildChannel = 'development' | 'dogfood' | 'release';

export interface NativeBuildProvenance {
  readonly nativeGitSha: string | null;
  readonly buildChannel: BuildChannel | null;
}

export interface OutpostBuildProvenanceBridge {
  isAvailable(): boolean;
  getNativeBuildProvenance(): NativeBuildProvenance;
}
