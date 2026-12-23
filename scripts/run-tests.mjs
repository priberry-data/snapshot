#!/usr/bin/env node
// Lists test files and hands them to node --test, because Node 20 can't expand globs itself.
// Every test run gets a temporary HOME, USERPROFILE, XDG_* and git config, so nothing touches the real ones.
import { readdirSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const testDir = join(root, 'test');
const files = readdirSync(testDir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => join(testDir, f));
const home = mkdtempSync(join(tmpdir(), 'snapshot-test-home-'));
for (const d of ['config', 'state', 'data', 'cache']) mkdirSync(join(home, d));
const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: join(home, 'data'),
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_STATE_HOME: join(home, 'state'),
  XDG_DATA_HOME: join(home, 'data'),
  XDG_CACHE_HOME: join(home, 'cache'),
  GIT_CONFIG_GLOBAL: join(home, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
};
for (const k of Object.keys(env)) {
  if (k.startsWith('SNAPSHOT_') || k.startsWith('AWS_') || k.startsWith('SUPABASE_') || k === 'DATABASE_URL') {
    if (k !== 'SNAPSHOT_PG_BIN' && k !== 'SNAPSHOT_TEST_DOCKER') delete env[k];
  }
}
// One file at a time (the real-Postgres test starts servers). Node 20 has no --test-concurrency, so there each
// file gets its own run.
let status = 0;
if (Number(process.versions.node.split('.')[0]) >= 21) {
  status = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...process.argv.slice(2), ...files], { stdio: 'inherit', env }).status ?? 1;
} else {
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), f], { stdio: 'inherit', env });
    if (r.status !== 0) status = r.status ?? 1;
  }
}
rmSync(home, { recursive: true, force: true });
process.exit(status);
