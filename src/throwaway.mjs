// The only databases Snapshot ever writes to: throwaway Postgres servers it starts itself, on 127.0.0.1,
// with a random password, in a private temp folder (or a labelled Docker container), stopped and deleted
// when the restore test ends, on Ctrl-C and on a crash.
//
// A handle from startThrowaway() is the only thing restore code accepts. There is no flag or setting to name
// another target. assertThrowaway() checks, before every write, that the handle was made by this process,
// points at loopback, and that the server answers with the random marker this process put there.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { privateTempDir, writePrivateFile, onCleanup, removeTempDir } from './tempdir.mjs';
import { findAll, findProgram, run, failure, programVersion } from './pgtools.mjs';
import { registerSecret, redact, SnapshotError } from './redact.mjs';

const created = new WeakSet();
export const RESTORE_DB = 'snapshot_restore';
const MARKER_PREFIX = 'priberry-snapshot throwaway ';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export function dockerAvailable() {
  try {
    const r = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    return r.status === 0 && /\d/.test(r.stdout);
  } catch {
    return false;
  }
}

// Local server programs (initdb, pg_ctl, postgres) from one folder, newest first.
export function localServers(env = process.env) {
  return findAll('initdb', env)
    .map((i) => {
      const dir = i.path.slice(0, i.path.length - (process.platform === 'win32' ? 'initdb.exe'.length : 'initdb'.length));
      // Homebrew's libpq has initdb and pg_ctl but no server; all three must be in the same folder.
      const pgCtl = findProgram('pg_ctl', { sameDirAs: dir, env: {} });
      const server = existsSync(join(dir, process.platform === 'win32' ? 'postgres.exe' : 'postgres'));
      return pgCtl && server ? { dir, major: i.major, initdb: i.path, pgCtl: pgCtl.path } : null;
    })
    .filter(Boolean);
}

// Picks how to start the throwaway server: a local server of the source's major version or newer first,
// then Docker, then an older local server (with a warning).
export function chooseEngine({ sourceMajor, prefer, env = process.env } = {}) {
  // Same major first (policy text and dump syntax can differ across majors), then the closest newer, then older.
  const locals = localServers(env);
  const exact = locals.find((l) => l.major === sourceMajor);
  const goodLocal = exact || locals.filter((l) => l.major > sourceMajor).sort((a, b) => a.major - b.major)[0];
  if (prefer === 'docker') return dockerAvailable() ? { kind: 'docker', major: sourceMajor } : null;
  if (prefer === 'local') return goodLocal ? { kind: 'local', ...goodLocal } : locals[0] ? { kind: 'local', ...locals[0], older: true } : null;
  if (goodLocal) return { kind: 'local', ...goodLocal };
  if (dockerAvailable()) return { kind: 'docker', major: sourceMajor };
  if (locals[0]) return { kind: 'local', ...locals[0], older: true };
  return null;
}

async function psqlOk(psql, handle) {
  const r = await run(psql, ['-X', '-A', '-t', '-q', '-c', 'select 1'], { env: throwawayEnv(handle, 'postgres'), timeoutMs: 10000 });
  return r.code === 0;
}

export function throwawayEnv(handle, database = RESTORE_DB) {
  const env = {};
  for (const k of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL']) if (process.env[k] != null) env[k] = process.env[k];
  env.PGHOST = handle.host;
  env.PGPORT = String(handle.port);
  env.PGUSER = handle.user;
  env.PGPASSWORD = handle.password;
  env.PGDATABASE = database;
  env.PGSSLMODE = 'disable';
  env.PGPASSFILE = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.PGSERVICEFILE = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.PGAPPNAME = 'priberry-snapshot-restore-test';
  return env;
}

export async function startThrowaway({ engine, psql, log = () => {} }) {
  const password = randomBytes(18).toString('base64url');
  registerSecret(password);
  const token = randomBytes(16).toString('hex');
  const handle = { kind: engine.kind, host: '127.0.0.1', user: 'postgres', password, token, major: engine.major, stopped: false };
  created.add(handle);

  if (engine.kind === 'local') {
    const dir = privateTempDir('restore');
    const data = join(dir, 'data');
    const pw = writePrivateFile(join(dir, 'pw'), password);
    handle.dir = dir;
    handle.port = await freePort();
    log(`starting a throwaway PostgreSQL ${engine.major} on 127.0.0.1:${handle.port} (local programs)`);
    const init = await run(engine.initdb, ['-D', data, '-U', 'postgres', '--auth=scram-sha-256', `--pwfile=${pw}`, '-E', 'UTF8', '--no-locale'], { timeoutMs: 180000 });
    if (init.code !== 0) {
      removeTempDir(dir);
      throw failure('initdb for the throwaway database', init);
    }
    appendFileSync(join(data, 'postgresql.conf'), `\n# priberry-snapshot throwaway\nport = ${handle.port}\nlisten_addresses = '127.0.0.1'\nunix_socket_directories = ''\nfsync = off\nsynchronous_commit = off\nfull_page_writes = off\nshared_buffers = 32MB\nmax_connections = 20\n`);
    handle.stop = async () => {
      if (handle.stopped) return;
      handle.stopped = true;
      spawnSync(engine.pgCtl, ['-D', data, '-m', 'immediate', '-w', '-t', '60', 'stop'], { timeout: 70000, windowsHide: true, stdio: 'ignore' });
      removeTempDir(dir);
    };
    handle.undoCleanup = onCleanup(() => {
      if (!handle.stopped) {
        handle.stopped = true;
        spawnSync(engine.pgCtl, ['-D', data, '-m', 'immediate', '-w', '-t', '30', 'stop'], { timeout: 40000, windowsHide: true, stdio: 'ignore' });
      }
    });
    // No pipes: on Windows the server can inherit pg_ctl's handles and keep them open, so wait for exit, not close.
    const logFile = join(dir, 'server.log');
    const st = await new Promise((resolve) => {
      const c = spawn(engine.pgCtl, ['-D', data, '-l', logFile, '-w', '-t', '90', 'start'], { stdio: 'ignore', windowsHide: true });
      const t = setTimeout(() => c.kill(), 120000);
      c.on('error', (e) => { clearTimeout(t); resolve({ code: -1, spawnError: e }); });
      c.on('exit', (code) => { clearTimeout(t); resolve({ code }); });
    });
    if (st.code !== 0) {
      let tail = '';
      try { tail = readFileSync(logFile, 'utf8').split('\n').slice(-8).join('\n'); } catch {}
      await handle.stop();
      throw failure('Starting the throwaway database', { ...st, stderr: redact(tail) });
    }
  } else if (engine.kind === 'docker') {
    const name = `priberry-snapshot-${randomBytes(4).toString('hex')}`;
    const image = `postgres:${engine.major}-alpine`;
    handle.container = name;
    log(`starting a throwaway PostgreSQL ${engine.major} in Docker (${image}, container ${name})`);
    const env = { ...process.env, POSTGRES_PASSWORD: password };
    const r = await run('docker', ['run', '-d', '--rm', '--name', name, '--label', 'priberry.snapshot=throwaway', '-e', 'POSTGRES_PASSWORD', '-p', '127.0.0.1::5432', '--memory', '512m', image, '-c', 'fsync=off', '-c', 'shared_buffers=32MB', '-c', 'max_connections=20'], { env, timeoutMs: 600000 });
    if (r.code !== 0) throw failure('docker run for the throwaway database', r);
    // -v: the image keeps its data in a volume of its own, and the restored data must not outlive the container.
    handle.stop = async () => {
      if (handle.stopped) return;
      handle.stopped = true;
      spawnSync('docker', ['rm', '-f', '-v', name], { timeout: 60000, windowsHide: true, stdio: 'ignore' });
    };
    handle.undoCleanup = onCleanup(() => {
      if (!handle.stopped) {
        handle.stopped = true;
        spawnSync('docker', ['rm', '-f', '-v', name], { timeout: 30000, windowsHide: true, stdio: 'ignore' });
      }
    });
    const p = await run('docker', ['port', name, '5432/tcp'], { timeoutMs: 30000 });
    const m = /127\.0\.0\.1:(\d+)/.exec(p.stdout || '');
    if (!m) {
      await handle.stop();
      throw new SnapshotError('Docker started the throwaway database but did not report its port.', { code: 'docker-port' });
    }
    handle.port = Number(m[1]);
    let ok = false;
    for (let i = 0; i < 90 && !ok; i++) {
      ok = await psqlOk(psql, handle);
      if (!ok) await new Promise((r2) => setTimeout(r2, 1000));
    }
    // The image's entrypoint restarts the server once after setup; ask again a moment later.
    await new Promise((r2) => setTimeout(r2, 1500));
    if (!ok || !(await psqlOk(psql, handle))) {
      await handle.stop();
      throw new SnapshotError('The throwaway database in Docker did not come up within 90 seconds.', { code: 'docker-timeout' });
    }
  } else {
    throw new SnapshotError('Unknown engine.', { code: 'bad-engine' });
  }

  // The marker: a database with a comment holding a random token only this process knows.
  const mk = await run(psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=1'], {
    env: throwawayEnv(handle, 'postgres'),
    input: `CREATE DATABASE ${RESTORE_DB};\nCOMMENT ON DATABASE ${RESTORE_DB} IS '${MARKER_PREFIX}${token}';\n`,
    timeoutMs: 60000,
  });
  if (mk.code !== 0) {
    await handle.stop();
    throw failure('Preparing the throwaway database', mk);
  }
  return handle;
}

// Throws unless `handle` is a live throwaway database this process created. Called before every write.
export async function assertThrowaway(handle, psql) {
  const refuse = (why) => new SnapshotError(`Refusing to restore: ${why}. Snapshot only restores into a throwaway database it started itself.`, { code: 'refused-target', exitCode: 4 });
  if (!handle || typeof handle !== 'object' || typeof handle === 'string') throw refuse('the target is not a throwaway database handle');
  if (!created.has(handle)) throw refuse('the target was not started by Snapshot in this run');
  if (handle.stopped) throw refuse('the throwaway database was already stopped');
  if (!['127.0.0.1', '::1'].includes(handle.host)) throw refuse('the target is not on this computer');
  if (handle.kind === 'local' && (!handle.dir || !existsSync(handle.dir))) throw refuse('the throwaway data folder is gone');
  const r = await run(psql, ['-X', '-A', '-t', '-q', '-c', `select shobj_description(oid, 'pg_database') from pg_database where datname = current_database()`], { env: throwawayEnv(handle), timeoutMs: 20000 });
  if (r.code !== 0 || r.stdout.trim() !== `${MARKER_PREFIX}${handle.token}`) throw refuse('the database did not answer with this run\'s marker');
  return true;
}

export function isThrowawayHandle(h) {
  return !!h && typeof h === 'object' && created.has(h);
}

export { programVersion };
