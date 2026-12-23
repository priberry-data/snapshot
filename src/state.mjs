// Restore-test records, kept on this computer (not next to the backups, so a backup can't vouch for itself).
// A record is tied to the exact encrypted bytes (SHA-256). A backup with no record, or whose bytes differ
// from the ones tested, is "not tested". Nothing in Snapshot ever calls an untested backup good.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function stateDir(env = process.env) {
  if (env.SNAPSHOT_STATE_DIR) return env.SNAPSHOT_STATE_DIR;
  if (process.platform === 'win32') return join(env.LOCALAPPDATA || join(env.USERPROFILE || homedir(), 'AppData', 'Local'), 'priberry-snapshot');
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, 'priberry-snapshot');
  return join(env.HOME || homedir(), '.local', 'state', 'priberry-snapshot');
}

function file(env) {
  return join(stateDir(env), 'restore-tests.json');
}

export function loadRecords(env = process.env) {
  try {
    const data = JSON.parse(readFileSync(file(env), 'utf8'));
    return data && typeof data === 'object' && data.records ? data.records : {};
  } catch {
    return {};
  }
}

export function recordKey(where, name) {
  return `${where}|${name}`;
}

export function saveRecord(where, name, record, env = process.env) {
  const dir = stateDir(env);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const records = loadRecords(env);
  records[recordKey(where, name)] = record;
  const tmp = `${file(env)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, records }, null, 2), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {}
  renameSync(tmp, file(env));
}

export function forgetRecord(where, name, env = process.env) {
  const records = loadRecords(env);
  const k = recordKey(where, name);
  if (!(k in records)) return;
  delete records[k];
  const tmp = `${file(env)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, records }, null, 2), { mode: 0o600 });
  renameSync(tmp, file(env));
}

// 'passed' | 'failed' | 'not tested'. `current` is what we know about the stored bytes now:
// { sha256 } when we can hash them, otherwise { size } (then the answer says it matched by size).
export function testStatus(record, current = {}) {
  if (!record || !record.sha256 || !record.result) return { status: 'not tested' };
  if (current.sha256) {
    if (current.sha256 !== record.sha256) return { status: 'not tested', note: 'the stored file changed after its restore test' };
  } else if (current.size != null) {
    if (Number(current.size) !== Number(record.size)) return { status: 'not tested', note: 'the stored file changed after its restore test' };
  } else {
    return { status: 'not tested', note: 'could not compare the stored file with the tested one' };
  }
  if (record.result === 'pass') return { status: 'passed', at: record.at, matchedBy: current.sha256 ? 'sha256' : 'size' };
  return { status: 'failed', at: record.at };
}
