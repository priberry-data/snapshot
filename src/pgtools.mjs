// Finds the official PostgreSQL programs (pg_dump, psql, initdb, pg_ctl, postgres) on Mac, Windows and Linux.
// Snapshot never reimplements pg_dump; if it is missing, it says how to install it.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, delimiter, basename } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { redact, SnapshotError } from './redact.mjs';

const isWin = process.platform === 'win32';
const exe = (name) => (isWin ? `${name}.exe` : name);

function listDirs(parent) {
  try {
    return readdirSync(parent).map((d) => join(parent, d));
  } catch {
    return [];
  }
}

// Folders where PostgreSQL's programs usually live, besides PATH.
export function candidateDirs(env = process.env) {
  const dirs = [];
  if (env.SNAPSHOT_PG_BIN) dirs.push(env.SNAPSHOT_PG_BIN);
  for (const p of String(env.PATH || env.Path || '').split(delimiter)) if (p) dirs.push(p);
  if (process.platform === 'darwin') {
    for (const brew of ['/opt/homebrew', '/usr/local']) {
      dirs.push(join(brew, 'opt/libpq/bin'));
      for (const d of listDirs(join(brew, 'opt'))) if (/postgresql(@\d+)?$/.test(d)) dirs.push(join(d, 'bin'));
    }
    for (const d of listDirs('/Applications/Postgres.app/Contents/Versions')) dirs.push(join(d, 'bin'));
  } else if (isWin) {
    for (const root of [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\Program Files']) {
      if (root) for (const d of listDirs(join(root, 'PostgreSQL'))) dirs.push(join(d, 'bin'));
    }
    if (env.PGBIN) dirs.push(env.PGBIN);
  } else {
    for (const d of listDirs('/usr/lib/postgresql')) dirs.push(join(d, 'bin'));
    for (const d of listDirs('/usr/pgsql')) dirs.push(join(d, 'bin'));
    for (const d of listDirs('/usr')) if (/\/pgsql-\d+$/.test(d)) dirs.push(join(d, 'bin'));
  }
  return [...new Set(dirs)];
}

// Programs that are there but didn't answer in time (a very busy computer): "not found" would send people to
// install something they already have.
const slow = new Set();

export function programVersion(path, timeout = 15000) {
  try {
    const r = spawnSync(path, ['--version'], { encoding: 'utf8', timeout, windowsHide: true });
    if (r.error?.code === 'ETIMEDOUT') slow.add(path);
    else slow.delete(path);
    const m = /(\d+)(?:\.(\d+))?/.exec(String(r.stdout || ''));
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2] || 0), text: String(r.stdout).trim() };
  } catch {
    return null;
  }
}

// Every copy of `name` found, newest major first. SNAPSHOT_PG_BIN wins when it has one.
export function findAll(name, env = process.env, timeoutMs) {
  const found = [];
  for (const d of candidateDirs(env)) {
    const p = join(d, exe(name));
    try {
      if (existsSync(p) && statSync(p).isFile()) {
        const v = programVersion(p, timeoutMs);
        if (v && !found.some((f) => f.path === p)) found.push({ path: p, ...v, fromOverride: d === env.SNAPSHOT_PG_BIN });
      }
    } catch {}
  }
  return found.sort((a, b) => (b.fromOverride - a.fromOverride) || b.major - a.major || b.minor - a.minor);
}

// The newest copy whose major is at least minMajor (pg_dump must not be older than the server).
export function findProgram(name, { minMajor = 0, sameDirAs, env = process.env, timeoutMs } = {}) {
  if (sameDirAs) {
    const p = join(sameDirAs, exe(name));
    if (existsSync(p)) {
      const v = programVersion(p);
      if (v) return { path: p, ...v };
    }
  }
  const all = findAll(name, env, timeoutMs);
  return all.find((f) => f.major >= minMajor) || null;
}

export function installHint(name = 'pg_dump', major) {
  const v = major ? String(major) : '17';
  const lines = [`Snapshot uses the official ${name} from PostgreSQL${major ? ` ${major} or newer` : ''}. Install it, then run Snapshot again:`];
  if (process.platform === 'darwin') {
    lines.push(`  Mac:     brew install libpq        (adds pg_dump and psql; Snapshot finds them in Homebrew's folder)`);
    lines.push(`           or Postgres.app from https://postgresapp.com`);
  } else if (isWin) {
    lines.push(`  Windows: the installer from https://www.postgresql.org/download/windows/ (choose "Command Line Tools")`);
  } else {
    lines.push(`  Linux:   sudo apt-get install postgresql-client-${v}   (Debian/Ubuntu, from apt.postgresql.org)`);
    lines.push(`           or your distribution's postgresql package`);
  }
  lines.push(`  Or set SNAPSHOT_PG_BIN to the folder that has ${exe(name)}.`);
  return lines.join('\n');
}

export function requireProgram(name, opts = {}) {
  const p = findProgram(name, opts);
  if (p) return p;
  const older = opts.minMajor ? findAll(name, opts.env).at(0) : null;
  const msg = older
    ? `Found ${name} ${older.major}, but this database runs PostgreSQL ${opts.minMajor}. ${name} has to be the same version or newer.`
    : `${name} was not found.`;
  const stuck = older ? null : [...slow].find((f) => basename(f) === exe(name));
  if (stuck) throw new SnapshotError(`${name} is installed (${stuck}) but didn't answer in time.`, { code: `no-${name}`, hint: 'This computer may be very busy. Close some programs and run Snapshot again.', exitCode: 3 });
  throw new SnapshotError(msg, { code: `no-${name}`, hint: installHint(name, opts.minMajor), exitCode: 3 });
}

// Runs a program. stderr is never inherited: it is collected, redacted, and returned (or put in the error).
// stdout is returned as a stream when `stream` is true, otherwise collected as text.
export function run(path, args, { env, input, stream = false, timeoutMs = 0, cwd } = {}) {
  const child = spawn(path, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    if (stderr.length < 200000) stderr += d;
  });
  let timer;
  if (timeoutMs) timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const done = new Promise((resolve) => {
    child.on('error', (e) => resolve({ code: -1, spawnError: e }));
    child.on('close', (code, signal) => resolve({ code, signal }));
  }).then((r) => {
    if (timer) clearTimeout(timer);
    return { ...r, stderr: redact(stderr) };
  });
  child.stdin.on('error', () => {}); // a child that exits without reading its input must not crash us (EPIPE)
  if (input != null) child.stdin.end(input);
  else child.stdin.end();
  if (stream) return { stdout: child.stdout, done, child };
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => (out += d));
  return done.then((r) => ({ ...r, stdout: out }));
}

export function failure(what, r) {
  const detail = r.spawnError ? r.spawnError.message : (r.stderr || '').trim().split(/\r?\n/).slice(-6).join('\n');
  return new SnapshotError(`${what} failed${r.code != null && r.code >= 0 ? ` (exit ${r.code})` : ''}${detail ? `:\n${detail}` : '.'}`, { code: 'child-failed' });
}

// Postgres refuses startup options behind some poolers; this tells us to retry without them.
export function rejectedStartupOptions(stderr) {
  return /unsupported startup parameter|unrecognized configuration parameter "?options|invalid startup packet/i.test(stderr || '');
}
