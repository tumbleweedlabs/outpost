/*
 * Plain names for where a session signs in from: "Chrome on Linux" instead of
 * a user-agent string, and "Local network" instead of 192.168.1.20.
 */

const browsers: [RegExp, string][] = [
  [/\bEdg(e|A|iOS)?\//u, 'Edge'],
  [/\b(OPR|Opera)\//u, 'Opera'],
  [/\bVivaldi\//u, 'Vivaldi'],
  [/\bSamsungBrowser\//u, 'Samsung Internet'],
  [/\b(Firefox|FxiOS)\//u, 'Firefox'],
  [/\b(HeadlessChrome|Chrome|Chromium|CriOS)\//u, 'Chrome'],
  [/\bVersion\/[\d.]+.*Safari\//u, 'Safari'],
];

const systems: [RegExp, string][] = [
  [/\biPhone\b/u, 'iPhone'],
  [/\biPad\b/u, 'iPad'],
  [/\bAndroid\b/u, 'Android'],
  [/\bCrOS\b/u, 'ChromeOS'],
  [/\bWindows\b/u, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/u, 'Mac'],
  [/\bLinux\b/u, 'Linux'],
];

/** "Chrome on Linux", "Safari on iPhone", or the client's own name when it is not a browser. */
export function deviceName(userAgent: string | undefined) {
  const agent = userAgent?.trim() ?? '';
  if (!agent) return 'Unknown device';
  const browser = browsers.find(([pattern]) => pattern.test(agent))?.[1];
  const system = systems.find(([pattern]) => pattern.test(agent))?.[1];
  // An app such as DAVx⁵ or curl names itself first.
  const app = agent.startsWith('Mozilla/') ? undefined : agent.split(/[\s/]/u)[0];
  if (app) return system ? `${app} on ${system}` : app;
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? 'Unknown device';
}

const loopback = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1', 'localhost']);

/** Addresses that only exist inside a home or office network. */
function isPrivate(address: string) {
  const v4 = address.replace(/^::ffff:/u, '');
  if (/^(10\.|192\.168\.|169\.254\.)/u.test(v4)) return true;
  const second = /^172\.(\d+)\./u.exec(v4)?.[1];
  if (second && Number(second) >= 16 && Number(second) <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/iu.test(address) || /^fe80:/iu.test(address);
}

/**
 * Roughly where a session signs in from: "Local network" for a private
 * address, otherwise the public address. Nothing for the machine Outpost runs
 * on, because behind a reverse proxy every device arrives from there, so it
 * says nothing about the device.
 */
export function placeName(address: string | undefined) {
  if (!address || loopback.has(address) || address.startsWith('127.')) return '';
  return isPrivate(address) ? 'Local network' : address;
}
