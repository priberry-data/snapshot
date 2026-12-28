// snapshot backup: read the source (read-only), dump it with the official pg_dump, encrypt as it streams,
// write to the owner's storage, then apply the keep-N-daily/M-weekly/K-monthly rule.
import { Readable } from 'node:stream';
import { readConnectionString, libpqEnv } from './pgconn.mjs';
import { requireProgram, run, failure, rejectedStartupOptions } from './pgtools.mjs';
import { catalogSql, SUPABASE_MANAGED_SCHEMAS, DumpRowCounter } from './catalog.mjs';
import { writeArchive } from './archive.mjs';
import { createEncryptStream, loadKey, keyId } from './crypto.mjs';
import { backupName, backupTag, databaseTag } from './names.mjs';
import { planRetention } from './retention.mjs';
import { loadRecords, recordKey, testStatus, forgetRecord } from './state.mjs';
import { storageConfig, storageClient, storageEntries } from './supabase-storage.mjs';
import { SnapshotError } from './redact.mjs';
import { VERSION } from './version.mjs';

export function scopeFor(conn, opts = {}) {
  const supabase = opts.supabase ?? conn.supabase;
  const exclude = [...(supabase ? SUPABASE_MANAGED_SCHEMAS : []), ...(opts.excludeSchemas || [])];
  return { supabase: !!supabase, excludeSchemas: [...new Set(exclude)], onlySchemas: opts.schemas?.length ? opts.schemas : null };
}

// Reads the catalog inside a READ ONLY transaction. Tries with the server-side read-only default first; some
// poolers refuse startup options, and then the explicit READ ONLY transaction alone guards it.
export async function readCatalog({ psql, conn, scope, env: baseEnv }) {
  const sql = `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;\n${catalogSql(scope)}\nCOMMIT;\n`;
  let readOnlyOption = true;
  let r = await run(psql, ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], { env: libpqEnv(conn, { readOnly: true, base: baseEnv }), input: sql, timeoutMs: 300000 });
  if (r.code !== 0 && rejectedStartupOptions(r.stderr)) {
    readOnlyOption = false;
    r = await run(psql, ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], { env: libpqEnv(conn, { readOnly: false, base: baseEnv }), input: sql, timeoutMs: 300000 });
  }
  if (r.code !== 0) {
    const e = failure('Reading the database catalog', r);
    // Supabase's direct host has only an IPv6 address, unless the project has the IPv4 add-on.
    if (conn.supabase && !conn.pooler && /network is unreachable|no route to host|could not translate host name|cannot assign requested address/i.test(r.stderr || '')) {
      e.hint = "Supabase's direct connection needs IPv6, which this network may not have (GitHub Actions doesn't). Use the session pooler connection string (port 5432) from the dashboard's Connect button.";
    }
    throw e;
  }
  const line = r.stdout.split('\n').map((l) => l.trim()).find((l) => l.startsWith('{'));
  if (!line) throw new SnapshotError('The database catalog came back empty.', { code: 'catalog-empty' });
  return { catalog: JSON.parse(line), readOnlyOption };
}

export function pgDumpArgs(scope, { schemasOnly } = {}) {
  const args = ['--format=plain', '--no-password', '--encoding=UTF8', '--lock-wait-timeout=60000'];
  for (const s of scope.excludeSchemas) args.push(`--exclude-schema=${s}`);
  if (scope.onlySchemas) for (const s of scope.onlySchemas) args.push(`--schema=${s}`);
  if (scope.supabase) args.push('--no-publications', '--no-subscriptions');
  if (schemasOnly) args.push('--schema-only');
  return args;
}

function dumpEntry({ pgDump, args, env, name, meta, counter }) {
  let child;
  return {
    name,
    meta,
    data: {
      async *[Symbol.asyncIterator]() {
        child = run(pgDump, args, { env, stream: true });
        let bytes = 0;
        try {
          for await (const c of child.stdout) {
            bytes += c.length;
            if (counter) counter.push(c);
            yield c;
          }
        } finally {
          if (child.child.exitCode == null) child.child.kill();
        }
        const r = await child.done;
        if (r.code !== 0) throw failure(`pg_dump (${name})`, r);
        if (bytes === 0) throw new SnapshotError('pg_dump wrote nothing.', { code: 'empty-dump' });
      },
    },
  };
}

export async function runBackup(opts, { store, env = process.env, log = () => {}, now = new Date() } = {}) {
  const key = loadKey({ keyFile: opts.keyFile, env });
  const conn = readConnectionString({ dbUrlFile: opts.dbUrlFile, dbEnv: opts.dbEnv, env });
  if (conn.transactionPooler) {
    throw new SnapshotError("This is Supabase's transaction pooler (port 6543). pg_dump needs a session connection: use the session pooler (port 5432), or the direct connection if your network has IPv6, from the dashboard's Connect button.", { code: 'transaction-pooler', exitCode: 2 });
  }
  const scope = scopeFor(conn, opts);
  const psql = requireProgram('psql', { env }).path;
  await store.ready?.({ list: !opts.noPrune });
  log('reading the catalog (read-only)');
  const { catalog, readOnlyOption } = await readCatalog({ psql, conn, scope, env });
  const serverMajor = Math.floor(catalog.server_version_num / 10000);
  const pgDump = requireProgram('pg_dump', { minMajor: serverMajor, env });
  const dumpEnv = libpqEnv(conn, { readOnly: readOnlyOption, base: env });

  const counter = new DumpRowCounter();
  const tag = databaseTag(conn);
  const name = backupName(now, undefined, tag);
  const manifest = {
    tool: 'priberry-snapshot',
    version: VERSION,
    created: now.toISOString(),
    supabase: scope.supabase,
    scope,
    pg_dump: pgDump.text,
    ...catalog,
  };
  let storage = null;
  const entries = [
    { name: 'manifest.json', meta: { type: 'manifest' }, data: [JSON.stringify(manifest)] },
    {
      ...dumpEntry({ pgDump: pgDump.path, args: pgDumpArgs(scope), env: dumpEnv, name: 'dump.sql', meta: { type: 'pg_dump', format: 'plain' }, counter }),
      after: () => [{ name: 'row-counts.json', meta: { type: 'row-counts' }, data: [JSON.stringify(counter.end())] }],
    },
  ];
  if (opts.withAuth) {
    if (!scope.supabase) throw new SnapshotError('--with-auth is for Supabase databases.', { code: 'bad-flag', exitCode: 2 });
    entries.push(dumpEntry({ pgDump: pgDump.path, args: ['--format=plain', '--no-password', '--data-only', '--table=auth.users', '--table=auth.identities'], env: dumpEnv, name: 'auth-data.sql', meta: { type: 'pg_dump', format: 'plain', part: 'auth' } }));
  }
  if (opts.withStorage) {
    const cfg = storageConfig(env);
    log('listing Supabase Storage buckets');
    const s = await storageEntries(storageClient(cfg), { maxBytes: Math.round((opts.storageMaxMb ?? 1024) * 1024 * 1024), buckets: opts.buckets });
    storage = s.summary;
    entries.push(...s.entries);
  }

  log(`dumping with ${pgDump.text} and encrypting as it streams`);
  const plain = Readable.from(writeArchive(entries));
  const enc = createEncryptStream(key);
  plain.on('error', (e) => enc.destroy(e));
  const stored = await store.put(name, plain.pipe(enc));
  const rows = counter.counts;

  // Retention runs only after the new backup is stored, and only over copies of this same database.
  let pruned = { removed: [], kept: [], otherDatabases: 0, unnamed: 0 };
  if (!opts.noPrune) {
    const all = await store.list();
    const listed = all.filter((b) => backupTag(b.name) === tag);
    const unnamed = all.filter((b) => !backupTag(b.name)).length;
    const records = loadRecords(env);
    const tested = listed
      .filter((b) => testStatus(records[recordKey(store.where, b.name)], { size: b.size }).status === 'passed')
      .map((b) => b.name)
      .sort()
      .reverse();
    const plan = planRetention(listed.map((b) => b.name), { daily: opts.keepDaily ?? 7, weekly: opts.keepWeekly ?? 4, monthly: opts.keepMonthly ?? 6, protect: [...tested.slice(0, 1), name] });
    for (const n of plan.remove) {
      if (n === name) continue;
      await store.remove(n);
      forgetRecord(store.where, n, env);
    }
    pruned = { removed: plan.remove.filter((n) => n !== name), kept: plan.keep, otherDatabases: all.length - listed.length - unnamed, unnamed };
  }

  return {
    command: 'backup',
    backup: name,
    where: store.describe(),
    size: stored.size,
    sha256: stored.sha256,
    keyId: keyId(key).toString('hex'),
    keyFileOpenToOthers: !!key.openToOthers,
    supabase: scope.supabase,
    server: catalog.server_version,
    pgDump: pgDump.text,
    readOnlySession: readOnlyOption,
    tables: catalog.tables.length,
    rlsTables: catalog.tables.filter((t) => t.rls).length,
    policies: catalog.policies.length,
    functions: catalog.functions.length,
    rows: Object.values(rows).reduce((a, b) => a + b, 0),
    withAuth: !!opts.withAuth,
    storage,
    excludedSchemas: scope.excludeSchemas,
    outside: catalog.outside || { policies: [], triggers: [] },
    pruned,
    restoreTest: 'not tested',
  };
}
