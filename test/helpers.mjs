import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { main } from '../src/cli.mjs';

export const here = dirname(fileURLToPath(import.meta.url));
export const root = dirname(here);
export const BIN = join(root, 'bin', 'snapshot.mjs');
export const isWin = process.platform === 'win32';

export function tmp(label = 't') {
  return mkdtempSync(join(tmpdir(), `snapshot-${label}-`));
}

export function rm(d) {
  rmSync(d, { recursive: true, force: true });
}

// Fake pg_dump and psql as shell wrappers around test/fakes/fakepg.mjs (not on Windows).
export function fakeBin(dir, config = {}) {
  writeFakeConfig(dir, config);
  for (const prog of ['pg_dump', 'psql']) {
    const p = join(dir, prog);
    writeFileSync(p, `#!/bin/sh\nFAKE_PROG=${prog} FAKE_CONFIG="${join(dir, 'fake.json')}" exec "${process.execPath}" "${join(here, 'fakes', 'fakepg.mjs')}" "$@"\n`);
    chmodSync(p, 0o755);
  }
  return dir;
}

export function writeFakeConfig(dir, config) {
  writeFileSync(join(dir, 'fake.json'), JSON.stringify(config));
}

// A minimal environment: no PATH entries with real Postgres programs unless asked.
export function baseEnv(extra = {}) {
  const env = {};
  for (const k of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']) {
    if (process.env[k] != null) env[k] = process.env[k];
  }
  return { ...env, ...extra };
}

export function runBin(args, env) {
  const r = spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 120000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

export async function runMain(args, env) {
  let out = '';
  let err = '';
  const sink = (fn) => new Writable({ write(c, _e, cb) { fn(c.toString()); cb(); } });
  const code = await main(args, { env, stdout: sink((s) => (out += s)), stderr: sink((s) => (err += s)) });
  return { code, stdout: out, stderr: err };
}
