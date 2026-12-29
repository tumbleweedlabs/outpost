import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect } from '@playwright/test';
import { startHTTPSProxy, type LocalHTTPSProxy } from '../tls';

const execFileAsync = promisify(execFile);

const defaultOutpostBinary = fileURLToPath(new URL('../../../outpost', import.meta.url));
const defaultSeedBinary = fileURLToPath(new URL('../../../outpost-seed', import.meta.url));
const defaultFakeMailBinary = fileURLToPath(new URL('../../../outpost-fakemail', import.meta.url));

export const SEED_EMAIL = 'seed@example.test';
export const SEED_PASSWORD = 'outpost-seed-password-123';
export const SEED_MAIL_PASSWORD = 'test-app-password';

export interface ReferenceSeedCounts {
  emails: number;
  files: number;
  notes: number;
  events: number;
  contacts: number;
  tasks: number;
}

export interface ReferenceSeedResult {
  mode: string;
  data_dir: string;
  user_id: string;
  workspace_id: string;
  email: string;
  username: string;
  mail_account_id?: string;
}

export interface PerfInstance {
  origin: string;
  dataDir: string;
  seed: ReferenceSeedResult;
  seedCounts: ReferenceSeedCounts;
  stop: () => Promise<void>;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function sanitizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || k.startsWith('OUTPOST_')) continue;
    clean[k] = v;
  }
  return clean;
}

export function resolveSeedCounts(): ReferenceSeedCounts {
  return {
    emails: parsePositiveIntEnv('OUTPOST_PERF_EMAILS', 10000),
    files: parsePositiveIntEnv('OUTPOST_PERF_FILES', 5000),
    notes: parsePositiveIntEnv('OUTPOST_PERF_NOTES', 1000),
    events: parsePositiveIntEnv('OUTPOST_PERF_EVENTS', 1000),
    contacts: parsePositiveIntEnv('OUTPOST_PERF_CONTACTS', 1000),
    tasks: parsePositiveIntEnv('OUTPOST_PERF_TASKS', 550),
  };
}

interface FakeMailHandle {
  imapAddr: string;
  smtpAddr: string;
  stop: () => Promise<void>;
}

async function startFakeMail(bin: string, bulkEmails: number): Promise<FakeMailHandle> {
  const child = spawn(
    bin,
    ['-user', SEED_EMAIL, '-password', SEED_MAIL_PASSWORD, '-bulk-seed', String(bulkEmails)],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let stderrLogs = '';
  child.stderr?.on('data', (chunk) => {
    stderrLogs += String(chunk);
  });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const rl = createInterface({ input: child.stdout! });

  const infoPromise = new Promise<{ imap_addr: string; smtp_addr: string }>((resolve, reject) => {
    rl.once('line', (line) => {
      try {
        const parsed = JSON.parse(line) as { imap_addr?: string; smtp_addr?: string };
        if (!parsed.imap_addr || !parsed.smtp_addr) {
          reject(new Error(`outpost-fakemail returned incomplete JSON: ${line}`));
          return;
        }
        resolve({ imap_addr: parsed.imap_addr, smtp_addr: parsed.smtp_addr });
      } catch (err) {
        reject(new Error(`outpost-fakemail start line parse error (${line}): ${String(err)}`));
      }
    });
  });

  const info = await Promise.race([
    infoPromise,
    closed.then(() => {
      throw new Error(`outpost-fakemail exited before reporting addresses:\n${stderrLogs}`);
    }),
  ]);

  const stop = async () => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        const ac = new AbortController();
        try {
          const stopped = await Promise.race([
            closed.then(() => true),
            delay(10_000, false, { signal: ac.signal }),
          ]);
          if (!stopped) {
            child.kill('SIGKILL');
            await closed;
          }
        } finally {
          ac.abort();
        }
      }
    } finally {
      rl.close();
    }
  };

  return { imapAddr: info.imap_addr, smtpAddr: info.smtp_addr, stop };
}

async function stopChildProcess(
  child: ChildProcess | undefined,
  closed: Promise<void>,
): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const ac = new AbortController();
  try {
    const stopped = await Promise.race([
      closed.then(() => true),
      delay(15_000, false, { signal: ac.signal }),
    ]);
    if (!stopped) {
      child.kill('SIGKILL');
      await closed;
    }
  } finally {
    ac.abort();
  }
}

/**
 * Starts an isolated throwaway Outpost Instance seeded with the Reference
 * Workspace (`outpost-seed`) backed by a live `outpost-fakemail` process and
 * served behind a local HTTPS proxy so browser security APIs (IndexedDB,
 * Web Locks, secure cookies) match production.
 */
export async function startReferencePerfInstance(): Promise<PerfInstance> {
  const outpostBinary = process.env.OUTPOST_PERF_BIN || defaultOutpostBinary;
  const seedBinary = process.env.OUTPOST_PERF_SEED_BIN || defaultSeedBinary;
  const fakeMailBinary = process.env.OUTPOST_PERF_FAKEMAIL_BIN || defaultFakeMailBinary;
  const seedCounts = resolveSeedCounts();
  const baseEnv = { ...sanitizeEnv(process.env), TZ: 'UTC' };

  const configuredDataDir = process.env.OUTPOST_PERF_DATA_DIR?.trim();
  const dataDir = configuredDataDir || (await mkdtemp(join(tmpdir(), 'outpost-perf-data-')));
  const ownsDataDir = !configuredDataDir;
  if (configuredDataDir) {
    await mkdir(dataDir, { recursive: true });
  }

  let fakeMail: FakeMailHandle | undefined;
  let proxy: LocalHTTPSProxy | undefined;
  let child: ChildProcess | undefined;
  let stdoutReader: ReturnType<typeof createInterface> | undefined;
  let logs = '';

  const cleanupDir = async () => {
    if (ownsDataDir) {
      await rm(dataDir, { recursive: true, force: true });
    }
  };

  try {
    fakeMail = await startFakeMail(fakeMailBinary, seedCounts.emails);
    proxy = await startHTTPSProxy();

    const seedEnv: Record<string, string> = {
      ...baseEnv,
      OUTPOST_DATA_DIR: dataDir,
      OUTPOST_PUBLIC_URL: proxy.origin,
    };
    const { stdout: seedStdout } = await execFileAsync(
      seedBinary,
      [
        '-json',
        '-quiet',
        '-data-dir',
        dataDir,
        '-imap-addr',
        fakeMail.imapAddr,
        '-smtp-addr',
        fakeMail.smtpAddr,
        '-mail-password',
        SEED_MAIL_PASSWORD,
        '-emails',
        String(seedCounts.emails),
        '-files',
        String(seedCounts.files),
        '-notes',
        String(seedCounts.notes),
        '-events',
        String(seedCounts.events),
        '-contacts',
        String(seedCounts.contacts),
        '-tasks',
        String(seedCounts.tasks),
      ],
      { env: seedEnv, maxBuffer: 20 * 1024 * 1024 },
    );
    const seed = JSON.parse(seedStdout) as ReferenceSeedResult;
    if (!seed.user_id || !seed.email) {
      throw new Error(`outpost-seed returned incomplete metadata: ${seedStdout}`);
    }

    child = spawn(outpostBinary, ['serve'], {
      cwd: dataDir,
      env: {
        ...baseEnv,
        OUTPOST_DATA_DIR: dataDir,
        OUTPOST_LISTEN_ADDR: '127.0.0.1:0',
        OUTPOST_PUBLIC_URL: proxy.origin,
        OUTPOST_TRUSTED_PROXIES: '127.0.0.1/32',
        OUTPOST_LOG_FORMAT: 'json',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const closed = new Promise<void>((resolve) => child!.once('close', () => resolve()));
    let resolveListening!: (upstream: string) => void;
    const listeningPromise = new Promise<string>((resolve) => {
      resolveListening = resolve;
    });

    child.on('error', (error) => {
      logs += error.message + '\n';
    });
    child.stderr?.on('data', (chunk) => {
      logs += String(chunk);
    });
    stdoutReader = createInterface({ input: child.stdout! });
    stdoutReader.on('line', (line) => {
      logs += line + '\n';
      if (!line.startsWith('{')) return;
      try {
        const entry = JSON.parse(line) as { msg?: string; addr?: string };
        if (entry.msg === 'listening' && entry.addr) {
          resolveListening('http://' + entry.addr);
        }
      } catch {
        // Ignore non-JSON lines.
      }
    });

    const upstreamOrigin = await Promise.race([
      listeningPromise,
      closed.then(() => {
        throw new Error(`outpost serve exited before listening:\n${logs}`);
      }),
    ]);
    proxy.setUpstream(upstreamOrigin);
    const origin = proxy.origin;

    await expect
      .poll(
        async () => {
          if (child!.exitCode !== null || child!.signalCode !== null) {
            return 'exited';
          }
          try {
            const response = await fetch(origin + '/readyz', {
              signal: AbortSignal.timeout(1_000),
            });
            if (response.ok) return 'ready';
          } catch {
            // Socket can bind briefly before HTTP handlers accept requests.
          }
          return 'starting';
        },
        {
          message: `outpost serve at ${origin} becomes ready\n${logs}`,
          intervals: [25, 50, 100],
          timeout: 30_000,
        },
      )
      .toBe('ready');

    const stop = async () => {
      try {
        await stopChildProcess(child, closed);
      } finally {
        stdoutReader?.close();
        await proxy?.close();
        await fakeMail?.stop();
        await cleanupDir();
      }
    };

    return { origin, dataDir, seed, seedCounts, stop };
  } catch (error) {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    stdoutReader?.close();
    await proxy?.close();
    await fakeMail?.stop();
    await cleanupDir();
    throw error;
  }
}
