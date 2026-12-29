/** @jest-environment node */
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

import {
  BUILD_NUMBER_BASE,
  CHANNEL_PARITY,
  MAX_BUILD_NUMBER,
  OUTPOST_BUILD_EPOCH_MS,
  computeBuildNumber,
  parseBuildNumber,
  parseChannel,
} from './compute-build-number.mjs';

const SCRIPT_PATH = path.resolve(__dirname, 'compute-build-number.mjs');

describe('mobile/scripts/compute-build-number.mjs', () => {
  it('computes 1-second Outpost-epoch channel-interleaved build numbers strictly above 30,000,000 without same-second cross-channel collisions', () => {
    expect(OUTPOST_BUILD_EPOCH_MS).toBe(Date.UTC(2025, 0, 1, 0, 0, 0));
    expect(BUILD_NUMBER_BASE).toBe(40_000_000);
    expect(CHANNEL_PARITY).toEqual({ dogfood: 0, release: 1 });

    // At the exact Outpost epoch (2025-01-01T00:00:00.000Z), both channels stay strictly > 30,000,000.
    const epochDogfood = computeBuildNumber({
      nowMs: Date.UTC(2025, 0, 1, 0, 0, 0, 0),
      channel: 'dogfood',
      env: {},
    });
    const epochRelease = computeBuildNumber({
      nowMs: Date.UTC(2025, 0, 1, 0, 0, 0, 0),
      channel: 'release',
      env: {},
    });
    expect(epochDogfood).toBe(40_000_000);
    expect(epochRelease).toBe(40_000_001);
    expect(epochDogfood).toBeGreaterThan(30_000_000);
    expect(epochRelease).toBeGreaterThan(30_000_000);

    // 2026-06-15T12:34:59.999Z -> 45,837,299s since 2025-01-01T00:00:00Z
    const t1 = Date.UTC(2026, 5, 15, 12, 34, 59, 999);
    // 2026-06-15T12:35:00.000Z -> 45,837,300s since 2025-01-01T00:00:00Z (1 second later)
    const t2 = Date.UTC(2026, 5, 15, 12, 35, 0, 0);

    const t1Dogfood = computeBuildNumber({ nowMs: t1, channel: 'dogfood', env: {} });
    const t1Release = computeBuildNumber({ nowMs: t1, channel: 'release', env: {} });
    const t1Default = computeBuildNumber({ nowMs: t1, env: {} });
    const t2Dogfood = computeBuildNumber({ nowMs: t2, channel: 'dogfood', env: {} });
    const t2Release = computeBuildNumber({ nowMs: t2, channel: 'release', env: {} });

    expect(t1Dogfood).toBe(131_674_598);
    expect(t1Release).toBe(131_674_599);
    expect(t1Default).toBe(t1Release);
    expect(t1Dogfood % 2).toBe(0);
    expect(t1Release % 2).toBe(1);
    expect(t1Dogfood).not.toBe(t1Release);

    expect(t2Dogfood).toBe(131_674_600);
    expect(t2Release).toBe(131_674_601);
    expect(t2Dogfood).toBeGreaterThan(t1Release);
    expect(t2Release).toBeGreaterThan(t2Dogfood);
  });

  it('rejects invalid channels cleanly', () => {
    for (const badChannel of ['', '   ', 'development', 'beta', 'DOGFOOD', 'RELEASE']) {
      expect(() => parseChannel(badChannel)).toThrow(/dogfood|release/i);
      expect(() =>
        computeBuildNumber({
          nowMs: Date.UTC(2026, 5, 15, 12, 35, 0),
          channel: badChannel as 'dogfood',
          env: {},
        }),
      ).toThrow(/dogfood|release/i);
    }
  });

  it('honors OUTPOST_MOBILE_BUILD_NUMBER override when valid and trims whitespace', () => {
    expect(
      computeBuildNumber({
        nowMs: Date.UTC(2026, 5, 15, 12, 34, 0),
        env: { OUTPOST_MOBILE_BUILD_NUMBER: ' 420001 ' },
      }),
    ).toBe(420001);

    expect(
      computeBuildNumber({
        nowMs: Date.UTC(2026, 5, 15, 12, 34, 0),
        env: { OUTPOST_MOBILE_BUILD_NUMBER: String(MAX_BUILD_NUMBER) },
      }),
    ).toBe(2_100_000_000);
  });

  it('falls back to timestamp calculation when OUTPOST_MOBILE_BUILD_NUMBER is empty or whitespace', () => {
    const fixedMs = Date.UTC(2026, 5, 15, 12, 35, 0);
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '   ' },
      }),
    ).toBe(131_674_601);
  });

  it('rejects non-positive, non-integer, leading-zero, and > 2100000000 overrides', () => {
    expect(MAX_BUILD_NUMBER).toBe(2_100_000_000);
    const badValues = [
      '0',
      '-1',
      '0123',
      '12.5',
      '1e5',
      'abc',
      '2100000001',
      '2147483647',
      '2147483648',
      '999999999999',
      '123abc',
      '+42',
    ];
    for (const bad of badValues) {
      expect(() => parseBuildNumber(bad)).toThrow(/OUTPOST_MOBILE_BUILD_NUMBER/);
      expect(() =>
        computeBuildNumber({
          nowMs: Date.UTC(2026, 5, 15, 12, 35, 0),
          env: { OUTPOST_MOBILE_BUILD_NUMBER: bad },
        }),
      ).toThrow(/positive integer/);
    }
  });

  it('rejects invalid, pre-epoch, and upper-bound-exhausted timestamps', () => {
    expect(() => computeBuildNumber({ nowMs: Number.NaN, env: {} })).toThrow(/timestamp/i);
    expect(() => computeBuildNumber({ nowMs: 59_999, env: {} })).toThrow(/epoch|range/i);
    expect(() => computeBuildNumber({ nowMs: -1e20, env: {} })).toThrow(/epoch|range/i);
    expect(() =>
      computeBuildNumber({ nowMs: Date.UTC(2024, 11, 31, 23, 59, 59, 999), env: {} }),
    ).toThrow(/epoch|range/i);

    const maxDogfoodMs = Date.UTC(2025, 0, 1, 0, 0, 0) + 1_030_000_000 * 1000;
    const maxReleaseMs = Date.UTC(2025, 0, 1, 0, 0, 0) + 1_029_999_999 * 1000;

    expect(computeBuildNumber({ nowMs: maxDogfoodMs, channel: 'dogfood', env: {} })).toBe(
      2_100_000_000,
    );
    expect(computeBuildNumber({ nowMs: maxReleaseMs, channel: 'release', env: {} })).toBe(
      2_099_999_999,
    );
    expect(() => computeBuildNumber({ nowMs: maxDogfoodMs, channel: 'release', env: {} })).toThrow(
      /2100000000/,
    );
    expect(() =>
      computeBuildNumber({ nowMs: maxDogfoodMs + 1000, channel: 'dogfood', env: {} }),
    ).toThrow(/2100000000/);
  });

  it('enforces minBuildNumber floor across same-channel retries, clock regression, and delayed approvals while preserving channel parity', () => {
    const t = Date.UTC(2026, 5, 15, 12, 35, 0); // dogfood: 131_674_600, release: 131_674_601

    // Same-channel same-second collision prevention (retry within same second)
    const firstDogfood = computeBuildNumber({ nowMs: t, channel: 'dogfood', env: {} });
    const retryDogfood = computeBuildNumber({
      nowMs: t,
      channel: 'dogfood',
      minBuildNumber: firstDogfood,
      env: {},
    });
    expect(firstDogfood).toBe(131_674_600);
    expect(retryDogfood).toBe(131_674_602);
    expect(retryDogfood % 2).toBe(0);

    const firstRelease = computeBuildNumber({ nowMs: t, channel: 'release', env: {} });
    const retryRelease = computeBuildNumber({
      nowMs: t,
      channel: 'release',
      minBuildNumber: firstRelease,
      env: {},
    });
    expect(firstRelease).toBe(131_674_601);
    expect(retryRelease).toBe(131_674_603);
    expect(retryRelease % 2).toBe(1);

    // Cross-channel floor advances by +1 to next strictly higher integer of target parity
    expect(
      computeBuildNumber({
        nowMs: t,
        channel: 'dogfood',
        minBuildNumber: 131_674_601,
        env: {},
      }),
    ).toBe(131_674_602);
    expect(
      computeBuildNumber({
        nowMs: t,
        channel: 'release',
        minBuildNumber: 131_674_600,
        env: {},
      }),
    ).toBe(131_674_601);

    // Clock regression: runner clock steps back 10 minutes behind the previous build
    const regressedMs = t - 10 * 60 * 1000;
    const afterRegression = computeBuildNumber({
      nowMs: regressedMs,
      channel: 'dogfood',
      minBuildNumber: 131_674_600,
      env: {},
    });
    expect(afterRegression).toBe(131_674_602);
    expect(afterRegression % 2).toBe(0);

    // Delayed approval: release queued earlier (or approved after a higher dogfood/release build)
    const delayedReleaseAfterDogfood = computeBuildNumber({
      nowMs: t,
      channel: 'release',
      minBuildNumber: 131_680_000,
      env: {},
    });
    expect(delayedReleaseAfterDogfood).toBe(131_680_001);

    const delayedReleaseAfterRelease = computeBuildNumber({
      nowMs: t,
      channel: 'release',
      minBuildNumber: 131_680_001,
      env: {},
    });
    expect(delayedReleaseAfterRelease).toBe(131_680_003);

    // Older floor below current time candidate does not hold back the timestamp value
    expect(
      computeBuildNumber({
        nowMs: t,
        channel: 'dogfood',
        minBuildNumber: 29_692_115,
        env: {},
      }),
    ).toBe(131_674_600);
  });

  it('rejects stale OUTPOST_MOBILE_BUILD_NUMBER overrides and invalid minBuildNumber values', () => {
    const fixedMs = Date.UTC(2026, 5, 15, 12, 35, 0);

    // Stale overrides equal to or below minBuildNumber are rejected
    expect(() =>
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'release',
        minBuildNumber: 150_000_001,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '150000001' },
      }),
    ).toThrow(/strictly greater|stale|150000001/i);

    expect(() =>
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'dogfood',
        minBuildNumber: 150_000_000,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '149999998' },
      }),
    ).toThrow(/strictly greater|stale|150000000/i);

    // Valid override strictly above minBuildNumber with matching channel parity succeeds
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'release',
        minBuildNumber: 150_000_001,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '150000003' },
      }),
    ).toBe(150_000_003);
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'dogfood',
        minBuildNumber: 150_000_001,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '150000002' },
      }),
    ).toBe(150_000_002);

    // Explicit channel rejects overrides whose parity does not match
    expect(() =>
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'release',
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '150000002' },
      }),
    ).toThrow(/release.*odd/i);
    expect(() =>
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'dogfood',
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '150000001' },
      }),
    ).toThrow(/dogfood.*even/i);

    // Omitted (defaulted) channel keeps accepting any valid override parity for legacy callers
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        minBuildNumber: 150_000_001,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '150000002' },
      }),
    ).toBe(150_000_002);
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        minBuildNumber: 150_000_001,
        env: { OUTPOST_MOBILE_BUILD_NUMBER: '150000003' },
      }),
    ).toBe(150_000_003);

    // 0 and empty/whitespace minBuildNumber are treated cleanly as "no floor" (day-one bootstrap)
    for (const noFloor of [0, '0', ' 0 ', '', '   ', null, undefined]) {
      expect(
        computeBuildNumber({
          nowMs: fixedMs,
          channel: 'dogfood',
          minBuildNumber: noFloor,
          env: {},
        }),
      ).toBe(131_674_600);
    }

    // Invalid minBuildNumber values are rejected
    for (const badFloor of ['00', '01', '-5', 'abc', '12.3', '0123', '+42', '2100000001']) {
      expect(() =>
        computeBuildNumber({
          nowMs: fixedMs,
          channel: 'dogfood',
          minBuildNumber: badFloor,
          env: {},
        }),
      ).toThrow(/minBuildNumber|--min-build-number/i);
    }
  });

  it('handles 2,100,000,000 upper-bound boundary and exhaustion cleanly across both parities', () => {
    const fixedMs = Date.UTC(2026, 5, 15, 12, 35, 0);

    // Last valid even (dogfood) and odd (release) slots
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'dogfood',
        minBuildNumber: 2_099_999_998,
        env: {},
      }),
    ).toBe(2_100_000_000);
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'dogfood',
        minBuildNumber: 2_099_999_999,
        env: {},
      }),
    ).toBe(2_100_000_000);
    expect(
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'release',
        minBuildNumber: 2_099_999_998,
        env: {},
      }),
    ).toBe(2_099_999_999);

    // Exhausted slots throw cleanly
    expect(() =>
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'dogfood',
        minBuildNumber: 2_100_000_000,
        env: {},
      }),
    ).toThrow(/2100000000/);

    expect(() =>
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'release',
        minBuildNumber: 2_099_999_999,
        env: {},
      }),
    ).toThrow(/2100000000/);

    expect(() =>
      computeBuildNumber({
        nowMs: fixedMs,
        channel: 'release',
        minBuildNumber: 2_100_000_000,
        env: {},
      }),
    ).toThrow(/2100000000/);
  });

  it('prints the computed or overridden build number via CLI and exits non-zero on invalid overrides', () => {
    const overrideOut = execFileSync(process.execPath, [SCRIPT_PATH], {
      encoding: 'utf8',
      env: { ...process.env, OUTPOST_MOBILE_BUILD_NUMBER: '31337' },
    });
    expect(overrideOut).toBe('31337\n');

    const envWithoutOverride = { ...process.env };
    delete envWithoutOverride.OUTPOST_MOBILE_BUILD_NUMBER;

    const defaultReleaseOut = execFileSync(process.execPath, [SCRIPT_PATH], {
      encoding: 'utf8',
      env: envWithoutOverride,
    });
    expect(defaultReleaseOut.trim()).toMatch(/^[1-9][0-9]*$/);
    const parsedRelease = Number(defaultReleaseOut.trim());
    expect(parsedRelease).toBeGreaterThan(30_000_000);
    expect(parsedRelease).toBeLessThanOrEqual(MAX_BUILD_NUMBER);
    expect(parsedRelease % 2).toBe(1);

    const dogfoodOut = execFileSync(process.execPath, [SCRIPT_PATH, '--channel', 'dogfood'], {
      encoding: 'utf8',
      env: envWithoutOverride,
    });
    const parsedDogfood = Number(dogfoodOut.trim());
    expect(parsedDogfood).toBeGreaterThan(30_000_000);
    expect(parsedDogfood).toBeLessThanOrEqual(MAX_BUILD_NUMBER);
    expect(parsedDogfood % 2).toBe(0);

    const floorDogfoodOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--channel=dogfood', '--min-build-number=2099999998'],
      {
        encoding: 'utf8',
        env: envWithoutOverride,
      },
    );
    expect(floorDogfoodOut).toBe('2100000000\n');

    const floorReleaseOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--channel', 'release', '--min-build-number', '2099999998'],
      {
        encoding: 'utf8',
        env: envWithoutOverride,
      },
    );
    expect(floorReleaseOut).toBe('2099999999\n');

    // Day-one bootstrap: --min-build-number 0 or empty string means no floor
    for (const noFloorArgs of [
      ['--channel', 'dogfood', '--min-build-number', '0'],
      ['--channel', 'dogfood', '--min-build-number', ''],
      ['--channel=dogfood', '--min-build-number='],
    ]) {
      const bootstrapOut = execFileSync(process.execPath, [SCRIPT_PATH, ...noFloorArgs], {
        encoding: 'utf8',
        env: envWithoutOverride,
      });
      const parsedBootstrap = Number(bootstrapOut.trim());
      expect(parsedBootstrap).toBeGreaterThan(30_000_000);
      expect(parsedBootstrap % 2).toBe(0);
    }

    const mismatchedOverrideParity = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--channel', 'dogfood'],
      {
        encoding: 'utf8',
        env: { ...process.env, OUTPOST_MOBILE_BUILD_NUMBER: '150000001' },
      },
    );
    expect(mismatchedOverrideParity.status).toBe(1);
    expect(mismatchedOverrideParity.stderr).toMatch(/dogfood.*even/i);

    const staleOverride = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--channel', 'release', '--min-build-number', '150000001'],
      {
        encoding: 'utf8',
        env: { ...process.env, OUTPOST_MOBILE_BUILD_NUMBER: '150000001' },
      },
    );
    expect(staleOverride.status).toBe(1);
    expect(staleOverride.stderr).toMatch(/stale|strictly greater/i);

    const exhaustedRelease = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--channel', 'release', '--min-build-number', '2099999999'],
      {
        encoding: 'utf8',
        env: envWithoutOverride,
      },
    );
    expect(exhaustedRelease.status).toBe(1);
    expect(exhaustedRelease.stderr).toContain('2100000000');

    const failed = spawnSync(process.execPath, [SCRIPT_PATH], {
      encoding: 'utf8',
      env: { ...process.env, OUTPOST_MOBILE_BUILD_NUMBER: '2100000001' },
    });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain('2100000000');

    const invalidChannel = spawnSync(process.execPath, [SCRIPT_PATH, '--channel', 'beta'], {
      encoding: 'utf8',
      env: envWithoutOverride,
    });
    expect(invalidChannel.status).toBe(1);
    expect(invalidChannel.stderr).toMatch(/dogfood|release/i);

    const missingValue = spawnSync(process.execPath, [SCRIPT_PATH, '--min-build-number'], {
      encoding: 'utf8',
      env: envWithoutOverride,
    });
    expect(missingValue.status).toBe(2);
    expect(missingValue.stderr).toContain('--min-build-number');

    for (const badCliArgs of [
      ['--channel='],
      ['--channel', '-h'],
      ['--min-build-number', '-h'],
      ['--min-build-number=--channel'],
    ]) {
      const badCli = spawnSync(process.execPath, [SCRIPT_PATH, ...badCliArgs], {
        encoding: 'utf8',
        env: envWithoutOverride,
      });
      expect(badCli.status).toBe(2);
    }

    const unknownArg = spawnSync(process.execPath, [SCRIPT_PATH, '--unknown'], {
      encoding: 'utf8',
      env: envWithoutOverride,
    });
    expect(unknownArg.status).toBe(2);
    expect(unknownArg.stderr).toContain('--unknown');

    const duplicateFlag = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--channel', 'dogfood', '--channel', 'release'],
      {
        encoding: 'utf8',
        env: envWithoutOverride,
      },
    );
    expect(duplicateFlag.status).toBe(2);
    expect(duplicateFlag.stderr).toContain('--channel');

    const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], {
      encoding: 'utf8',
    });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('--channel');
    expect(help.stdout).toContain('--min-build-number');
    expect(help.stdout).toContain('OUTPOST_MOBILE_BUILD_NUMBER');
    expect(help.stdout).toContain('2100000000');
  });
});
