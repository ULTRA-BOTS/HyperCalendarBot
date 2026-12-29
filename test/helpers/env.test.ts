// test/helpers/env.test.ts
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restoreEnv } from './env.ts';

const REPO_ROOT = join(import.meta.dir, '../..');
const ADDED = 'GH685_ADDED_KEY';
const CHANGED = 'GH685_CHANGED_KEY';
const REMOVED = 'GH685_REMOVED_KEY';

describe('restoreEnv (GH-685)', () => {
  afterEach(() => {
    delete process.env[ADDED];
    delete process.env[CHANGED];
    delete process.env[REMOVED];
  });

  test('restores added, changed and removed keys on the live process.env object', () => {
    process.env[CHANGED] = 'original';
    process.env[REMOVED] = 'kept';
    const live = process.env;
    const saved = { ...process.env };

    process.env[ADDED] = 'added';
    process.env[CHANGED] = 'changed';
    delete process.env[REMOVED];
    restoreEnv(saved);

    expect(process.env).toBe(live);
    expect(process.env[ADDED]).toBeUndefined();
    expect(process.env[CHANGED]).toBe('original');
    expect(process.env[REMOVED]).toBe('kept');
  });

  test('a TZ change after a restore still reaches Date', () => {
    const saved = { ...process.env };
    process.env[ADDED] = 'added';
    restoreEnv(saved);
    try {
      process.env.TZ = 'Asia/Tokyo';
      expect(new Date('2026-01-01T00:00:00Z').getHours()).toBe(9);
    } finally {
      restoreEnv(saved);
    }
  });

  test('restoring a snapshot without TZ returns Date to the UTC bun test runs in, not the host zone', () => {
    const original = { ...process.env };
    const withoutTz = { ...process.env };
    delete withoutTz.TZ;
    try {
      process.env.TZ = 'Asia/Tokyo';
      restoreEnv(withoutTz);
      // Deleting TZ would make Bun fall back to the host's /etc/localtime (non-UTC on dev machines).
      expect(new Date('2026-07-01T00:00:00Z').getHours()).toBe(0);
      expect(new Date('2026-01-01T00:00:00Z').getTimezoneOffset()).toBe(0);
    } finally {
      restoreEnv(original);
    }
  });

  test('no test file replaces process.env with a plain object', async () => {
    const offenders: string[] = [];
    for await (const path of new Bun.Glob('test/**/*.ts').scan({ cwd: REPO_ROOT })) {
      const source = await Bun.file(join(REPO_ROOT, path)).text();
      // \s also spans newlines, so an assignment split across lines is caught too.
      for (const match of source.matchAll(/\bprocess\.env\s*=(?!=)/g)) {
        offenders.push(`${path}:${source.slice(0, match.index).split('\n').length}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('a TZ change reaches Date when run after test/services/ai/clients.test.ts in one bun test process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh685-'));
    try {
      const report = join(dir, 'junit.xml');
      // Explicit paths run in argument order, so the probe runs after clients.test.ts's env restores.
      Bun.spawnSync(
        [
          process.execPath,
          'test',
          '--reporter=junit',
          `--reporter-outfile=${report}`,
          './test/services/ai/clients.test.ts',
          './test/helpers/env-tz-probe.test.ts',
        ],
        { cwd: REPO_ROOT, env: { ...process.env, TZ: 'UTC' }, timeout: 60_000 },
      );
      // The exit code also carries bunfig.toml's coverage threshold, so the per-suite report is the signal.
      const xml = await Bun.file(report).text();
      const suites = [...xml.matchAll(/<testsuite name="([^"]+)"[^>]* tests="(\d+)"[^>]* failures="(\d+)"/g)].map(
        ([, name, tests, failures]) => ({ name, tests: Number(tests), failures: Number(failures) }),
      );
      expect(suites.map((suite) => suite.name)).toEqual([
        'test/services/ai/clients.test.ts',
        'test/helpers/env-tz-probe.test.ts',
      ]);
      expect(suites.every((suite) => suite.tests > 0 && suite.failures === 0)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
