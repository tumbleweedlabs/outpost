export interface PersonAvatarSwatch {
  readonly bg: string;
  readonly fg: string;
}

export const AVATAR_SWATCHES_LIGHT: readonly PersonAvatarSwatch[] = [
  { bg: '#FDE8E8', fg: '#9B1C1C' },
  { bg: '#FEECDC', fg: '#9A3412' },
  { bg: '#FEF3C7', fg: '#92400E' },
  { bg: '#ECFCCB', fg: '#3F6212' },
  { bg: '#DCFCE7', fg: '#166534' },
  { bg: '#CCFBF1', fg: '#115E59' },
  { bg: '#E0F2FE', fg: '#075985' },
  { bg: '#DBEAFE', fg: '#1E40AF' },
  { bg: '#E0E7FF', fg: '#3730A3' },
  { bg: '#EDE9FE', fg: '#5B21B6' },
  { bg: '#FAE8FF', fg: '#86198F' },
  { bg: '#FCE7F3', fg: '#9D174D' },
] as const;

export const AVATAR_SWATCHES_DARK: readonly PersonAvatarSwatch[] = [
  { bg: '#451A1A', fg: '#FCA5A5' },
  { bg: '#431407', fg: '#FDBA74' },
  { bg: '#451A03', fg: '#FCD34D' },
  { bg: '#1A2E05', fg: '#BEF264' },
  { bg: '#052E16', fg: '#86EFAC' },
  { bg: '#042F2E', fg: '#5EEAD4' },
  { bg: '#082F49', fg: '#7DD3FC' },
  { bg: '#172554', fg: '#93C5FD' },
  { bg: '#1E1B4B', fg: '#A5B4FC' },
  { bg: '#2E1065', fg: '#C4B5FD' },
  { bg: '#4A044E', fg: '#F0ABFC' },
  { bg: '#500724', fg: '#F9A8D4' },
] as const;

export function personAvatarHue(seed: string): number {
  const key = seed.trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  return (Math.abs(hash) % 12) * 30;
}

export function personAvatarSwatch(seed: string, isDark: boolean): PersonAvatarSwatch {
  const idx = Math.floor(personAvatarHue(seed || 'person') / 30) % 12;
  const palette = isDark ? AVATAR_SWATCHES_DARK : AVATAR_SWATCHES_LIGHT;
  return palette[idx] ?? palette[0]!;
}
