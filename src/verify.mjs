// snapshot verify: the restore test. Reads the newest backup (or the one named), checks its encryption,
// restores it into a throwaway Postgres this run starts, compares with what the source had, and records the
// result against the exact encrypted bytes.
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { loadKey } from './crypto.mjs';
import { createDecryptStream } from './crypto.mjs';
import { readArchive, collect } from './archive.mjs';
import { requireProgram } from './pgtools.mjs';
import { chooseEngine, startThrowaway } from './throwaway.mjs';
import { prepareThrowaway, loadDump, readRestored, classifyLoadErrors } from './restore.mjs';
import { compareManifests } from './catalog.mjs';
import { saveRecord } from './state.mjs';
import { backupTag, databaseTag, newestFirst } from './names.mjs';
import { DEFAULT_DB_ENV, parseConnectionString } from './pgconn.mjs';
import { SnapshotError } from './redact.mjs';

export function describeOutside(out) {
  const parts = [];
  if (out.policies.length) parts.push(`${out.policies.length} ${out.policies.length === 1 ? 'policy' : 'policies'} (${out.policies.slice(0, 3).map((p) => `"${p.name}" on ${p.schema}.${p.table}`).join(', ')}${out.policies.length > 3 ? ', ...' : ''})`);
  if (out.triggers.length) parts.push(`${out.triggers.length} ${out.triggers.length === 1 ? 'trigger' : 'triggers'} (${out.triggers.slice(0, 3).map((t) => `${t.name} on ${t.schema}.${t.table}`).join(', ')}${out.triggers.length > 3 ? ', ...' : ''})`);
  return parts.join(' and ');
}

// The newest backup, when the folder holds copies of one database. With several, "the newest" could be the wrong app's:
// take the one whose connection string is set here, or stop and ask.
function newestOfOne(names, env) {
  const tags = [...new Set(names.map(backupTag).filter(Boolean))];
  const firstTagged = names.findLastIndex((n) => backupTag(n));
  // An unnamed copy newer than a named one was made by an older Snapshot, so it may be of any database.
  const mixed = tags.length > 1 || (tags.length === 1 && names.slice(0, firstTagged).some((n) => !backupTag(n)));
  if (!mixed) return names[0];
  let here = null;
  try {
    if (env[DEFAULT_DB_ENV]) here = databaseTag(parseConnectionString(env[DEFAULT_DB_ENV].trim()));
  } catch {}
  const mine = here && names.find((n) => backupTag(n) === here);
  if (mine) return mine;
  const each = [...tags, null].map((t) => names.find((n) => backupTag(n) === t)).filter(Boolean);
  throw new SnapshotError(`This folder holds backups of more than one database. Add --backup <name> to say which. The newest of each: ${each.join(', ')}. Better: give each database its own folder.`, { code: 'several-databases', exitCode: 2 });
}

export async function pickBackup(store, name, env = {}) {
  const list = await store.list();
  if (name) {
    const b = list.find((x) => x.name === name);
    if (!b) throw new SnapshotError(`No backup called ${name} in ${store.describe()}.`, { code: 'not-found' });
    return b;
  }
  const names = newestFirst(list.map((b) => b.name));
  const newest = newestOfOne(names, env);
  if (!newest) throw new SnapshotError(`No backups in ${store.describe()}. Make one with: snapshot backup --to <where>`, { code: 'no-backups' });
  return list.find((b) => b.name === newest);
}

// Opens a backup as a stream of archive entries. `hash()` gives the SHA-256 of the encrypted bytes once read.
export async function openBackup(store, name, key) {
  const raw = await store.get(name);
  const h = createHash('sha256');
  let size = 0;
  const tap = new Transform({
    transform(c, _e, cb) {
      h.update(c);
      size += c.length;
      cb(null, c);
    },
  });
  const dec = createDecryptStream(key);
  // Close the source on any failure, so the file isn't held open (Windows can't delete an open file).
  // Resolves once the file handle is really closed (destroy() closes it asynchronously).
  const rawClosed = new Promise((resolve) => {
    if (raw.closed) resolve();
    raw.once('close', resolve);
  });
  const close = async () => {
    for (const s of [raw, tap, dec]) if (!s.destroyed) s.destroy();
    await Promise.race([rawClosed, new Promise((r) => setTimeout(r, 5000).unref())]);
  };
  raw.on('error', (e) => dec.destroy(e));
  tap.on('error', (e) => dec.destroy(e));
  dec.on('error', () => { if (!raw.destroyed) raw.destroy(); });
  raw.pipe(tap).pipe(dec);
  return { entries: readArchive(dec), done: () => ({ sha256: h.digest('hex'), size }), close };
}

export async function runVerify(opts, { store, env = process.env, log = () => {}, now = () => new Date() } = {}) {
  const key = loadKey({ keyFile: opts.keyFile, env });
  const target = await pickBackup(store, opts.backup, env);
  const psql = requireProgram('psql', { env }).path;
  const result = {
    command: 'verify',
    backup: target.name,
    where: store.describe(),
    result: 'fail',
    checks: [],
    loadErrors: [],
    notes: [],
    engine: null,
  };
  let handle = null;
  let manifest = null;
  let counts = null;
  let load = null;
  let storageCheck = null;
  let opened = null;
  try {
    opened = await openBackup(store, target.name, key);
    const { entries, done } = opened;
    for await (const e of entries) {
      if (e.name === 'manifest.json') {
        manifest = JSON.parse((await collect(e.data)).toString('utf8'));
        const sourceMajor = Math.floor(manifest.server_version_num / 10000);
        const engine = chooseEngine({ sourceMajor, prefer: opts.engine, env });
        if (!engine) {
          throw new SnapshotError('There is no way to start a throwaway PostgreSQL here: Docker is not running and no local PostgreSQL server programs (initdb, pg_ctl) were found.', {
            code: 'no-engine',
            hint: 'Start Docker, or install PostgreSQL (Mac: brew install postgresql@17; Ubuntu: apt-get install postgresql-17; Windows: the installer from postgresql.org), or set SNAPSHOT_PG_BIN.',
            exitCode: 3,
          });
        }
        if (engine.kind === 'local' && engine.major !== sourceMajor && !engine.older) result.notes.push(`The throwaway server is PostgreSQL ${engine.major}; the source ran ${sourceMajor}. A policy can read slightly differently across versions.`);
        if (engine.older) result.notes.push(`The throwaway server is PostgreSQL ${engine.major}, older than the source's ${sourceMajor}; some statements may not load.`);
        result.engine = { kind: engine.kind, major: engine.major };
        handle = await startThrowaway({ engine, psql, log });
        await prepareThrowaway(handle, psql, manifest);
      } else if (e.name === 'dump.sql') {
        if (!handle) throw new SnapshotError('The backup has no manifest before its dump.', { code: 'bad-archive' });
        log('restoring into the throwaway database');
        load = await loadDump(handle, psql, e.data);
      } else if (e.name === 'row-counts.json') {
        counts = JSON.parse((await collect(e.data)).toString('utf8'));
      } else if (e.name === 'auth-data.sql') {
        for await (const _ of e.data);
        result.notes.push('Supabase sign-in users (auth.users, auth.identities) are in this backup but were not restore-tested.');
      } else if (e.name === 'storage/listing.json') {
        const l = JSON.parse((await collect(e.data)).toString('utf8'));
        storageCheck = { listed: l.listing.reduce((s, b) => s + b.objects.length, 0), skipped: l.skipped.length, found: 0, wrongSize: [] };
      } else if (e.name.startsWith('storage/objects/')) {
        const b = await collect(e.data);
        if (storageCheck) {
          storageCheck.found++;
          if (b.length !== e.meta.size) storageCheck.wrongSize.push(`${e.meta.bucket}/${e.meta.path}`);
        }
      } else {
        for await (const _ of e.data);
      }
    }
    const bytes = done();
    result.sha256 = bytes.sha256;
    result.size = bytes.size;
    if (!manifest || !load || !counts) throw new SnapshotError('The backup is missing its manifest, dump or row counts.', { code: 'bad-archive' });

    const restored = await readRestored(handle, psql, manifest.scope, manifest.tables);
    const cmp = compareManifests(manifest, restored.catalog, { dumpCounts: counts, restoredCounts: restored.counts });
    result.checks = cmp.checks;
    if (storageCheck) {
      const ok = storageCheck.found + storageCheck.skipped === storageCheck.listed && storageCheck.wrongSize.length === 0;
      result.checks.push({
        name: 'storage',
        ok,
        detail: ok
          ? `${storageCheck.found} storage files read back at their listed sizes${storageCheck.skipped ? ` (${storageCheck.skipped} over the size cap were listed but not copied)` : ''}`
          : `storage files don't match the listing (${storageCheck.found} of ${storageCheck.listed - storageCheck.skipped} found, ${storageCheck.wrongSize.length} wrong size)`,
        items: storageCheck.wrongSize,
      });
    }
    const loadErr = classifyLoadErrors(load.errors, manifest.scope?.excludeSchemas || []);
    result.checks.unshift({
      name: 'load',
      ok: loadErr.other.length === 0,
      detail: loadErr.other.length ? `${loadErr.other.length} statements of yours did not load` : 'every statement of yours loaded',
      items: loadErr.other,
    });
    result.loadErrors = loadErr.tolerated;
    const out = manifest.outside || { policies: [], triggers: [] };
    if (out.policies.length || out.triggers.length) {
      result.notes.push(`Not in this backup: ${describeOutside(out)} on Supabase's own tables. Recreate them from your migrations.`);
    }
    result.result = result.checks.every((c) => c.ok) ? 'pass' : 'fail';
    result.source = { server: manifest.server_version, created: manifest.created, supabase: manifest.supabase };
  } catch (e) {
    result.result = 'fail';
    result.error = { code: e.code || 'error', message: e instanceof SnapshotError ? e.message : `Unexpected error: ${e.message}` };
    if (e.hint) result.error.hint = e.hint;
    // A backup that couldn't be tested because nothing could run it is "not tested", not "failed".
    if (['no-engine', 'no-psql', 'wrong-key', 'bad-key', 'no-key'].includes(e.code)) result.result = 'not tested';
  } finally {
    await opened?.close();
    if (handle) await handle.stop();
  }
  // Only a full read of the bytes can be recorded; a pass needs the SHA-256 of what was tested.
  if (result.sha256 && result.result !== 'not tested') {
    saveRecord(store.where, target.name, { sha256: result.sha256, size: result.size, result: result.result, at: now().toISOString(), checks: result.checks.map((c) => ({ name: c.name, ok: c.ok })), loadErrorsTolerated: result.loadErrors.length }, env);
  }
  return result;
}
