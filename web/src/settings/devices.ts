/*
 * Plain names for where a session signs in from: "Chrome on Linux" instead of
 * a user-agent string, and "This computer" instead of ::1.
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

/** "This computer" for the machine Outpost runs on, otherwise the address. */
export function placeName(address: string | undefined) {
  if (!address) return '';
  return loopback.has(address) || address.startsWith('127.') ? 'This computer' : address;
}
