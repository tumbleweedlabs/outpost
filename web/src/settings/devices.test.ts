import { describe, expect, it } from 'vitest';
import { deviceName, placeName } from './devices';

describe('deviceName', () => {
  it.each([
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Chrome on Linux'],
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36', 'Chrome on Linux'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 'Safari on Mac'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (Android 14; Mobile; rv:125.0) Gecko/125.0 Firefox/125.0', 'Firefox on Android'],
    ['DAVx5/4.4 (2024/05/01; dav4jvm; okhttp/4.12) Android/14', 'DAVx5 on Android'],
    ['curl/8.7.1', 'curl'],
    ['', 'Unknown device'],
  ])('%s', (agent, name) => expect(deviceName(agent)).toBe(name));
});

describe('placeName', () => {
  it('names private networks and leaves out the server itself', () => {
    expect(placeName('::1')).toBe('');
    expect(placeName('127.0.0.1')).toBe('');
    expect(placeName('192.168.1.20')).toBe('Local network');
    expect(placeName('::ffff:10.0.0.4')).toBe('Local network');
    expect(placeName('172.20.1.1')).toBe('Local network');
    expect(placeName('172.32.1.1')).toBe('172.32.1.1');
    expect(placeName('fd12:3456::1')).toBe('Local network');
    expect(placeName('203.0.113.7')).toBe('203.0.113.7');
    expect(placeName(undefined)).toBe('');
  });
});
