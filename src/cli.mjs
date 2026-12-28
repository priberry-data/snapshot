// Command line: parsing, plain-words output and --json. All output passes through redact().
import { parseArgs } from 'node:util';
import { existsSync, writeFileSync, mkdirSync, statSync, createReadStream } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { redact, redactDeep, SnapshotError } from './redact.mjs';
import { generateKey, formatKeyFile, keyId, loadKey } from './crypto.mjs';
import { openStore } from './storage/index.mjs';
import { runBackup } from './backup.mjs';
import { runVerify, describeOutside } from './verify.mjs';
import { runFind } from './find.mjs';
import { runExport } from './export.mjs';
import { scheduleText } from './schedule.mjs';
import { loadRecords, recordKey, testStatus, stateDir } from './state.mjs';
import { newestFirst } from './names.mjs';
import { findAll } from './pgtools.mjs';
import { dockerAvailable, localServers } from './throwaway.mjs';
import { VERSION } from './version.mjs';

const HELP = `Snapshot ${VERSION}: encrypted backups of a Postgres or Supabase database, to storage you own,
with a restore test that shows whether a backup actually loads.

  snapshot keygen --out <file>          make the key backups are encrypted with (keep a copy elsewhere)
  snapshot backup --to <where>          dump the database (read-only), encrypt it, store it, drop old copies
  snapshot verify --from <where>        restore the newest backup into a throwaway Postgres and compare
  snapshot list --from <where>          the backups there, and which ones passed a restore test
  snapshot find <text> --from <where>   search inside the backups (decrypted in memory only)
  snapshot export --from <where> --out <new folder>
                                        get your data back: plain SQL files you restore with psql, and how to
  snapshot schedule --to <where>        print a GitHub Actions, crontab and Windows Task Scheduler setup
  snapshot doctor                       what Snapshot can find on this computer

Where: a folder (./backups) or S3-compatible storage (s3://bucket/folder: AWS S3, Cloudflare R2, Backblaze B2).

The database:  SNAPSHOT_DATABASE_URL, or --db-env <NAME>, or --db-url-file <file>
The key:       --key-file <file>, or SNAPSHOT_KEY_FILE, or SNAPSHOT_KEY (the key itself, for CI secrets)
S3:            AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, SNAPSHOT_S3_ENDPOINT (R2/B2), SNAPSHOT_S3_REGION

backup options:  --with-storage [--storage-max-mb 1024] [--bucket <name>]...  copy Supabase Storage files too
                 --with-auth                     also copy Supabase sign-in users (auth.users, auth.identities)
                 --schema <s>... --exclude-schema <s>...
                 --keep-daily 7 --keep-weekly 4 --keep-monthly 6 | --no-prune
verify options:  --backup <name>  --engine docker|local
export options:  --backup <name>   (writes decrypted files; connects to no database)
find options:    --table <t>  --column <c> (exact value)  --backup <name>  --limit <n backups>  --max <n>  --case-sensitive
Everywhere:      --json  --quiet

Exit codes: 0 done or passed, 1 failed, 2 usage, 3 a needed program is missing (not tested), 4 refused target.
`;

const OPTIONS = {
  json: { type: 'boolean' },
  quiet: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
  out: { type: 'string' },
  to: { type: 'string' },
  from: { type: 'string' },
  'key-file': { type: 'string' },
  'db-env': { type: 'string' },
  'db-url-file': { type: 'string' },
  schema: { type: 'string', multiple: true },
  'exclude-schema': { type: 'string', multiple: true },
  'with-auth': { type: 'boolean' },
  'with-storage': { type: 'boolean' },
  'storage-max-mb': { type: 'string' },
  bucket: { type: 'string', multiple: true },
  'keep-daily': { type: 'string' },
  'keep-weekly': { type: 'string' },
  'keep-monthly': { type: 'string' },
  'no-prune': { type: 'boolean' },
  supabase: { type: 'boolean' },
  backup: { type: 'string' },
  engine: { type: 'string' },
  table: { type: 'string' },
  column: { type: 'string' },
  limit: { type: 'string' },
  max: { type: 'string' },
  'case-sensitive': { type: 'boolean' },
  at: { type: 'string' },
};

const num = (v, name) => {
  if (v == null) return undefined;
  if (!/^\d+(\.\d+)?$/.test(v)) throw new SnapshotError(`--${name} takes a number.`, { code: 'usage', exitCode: 2 });
  return Number(v);
};

export function humanSize(n) {
  if (n == null) return '?';
  const u = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let x = n;
  while (x >= 1024 && i < u.length - 1) {
    x /= 1024;
    i++;
  }
  return i === 0 ? `${x} bytes` : `${x.toFixed(1)} ${u[i]}`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const when = (iso) => (iso ? iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC') : '');

function hashFile(path) {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej);
  });
}

// A mistyped folder must not look like a folder with no backups in it.
function storeToRead(where, env) {
  const store = openStore(where, { env });
  if (store.kind === 'local' && !statSync(store.where, { throwIfNoEntry: false })?.isDirectory()) throw new SnapshotError(`There is no folder at ${store.where}. Check the path.`, { code: 'no-folder', exitCode: 2 });
  return store;
}

export async function listBackups(store, env) {
  const list = await store.list();
  const records = loadRecords(env);
  const out = [];
  for (const name of newestFirst(list.map((b) => b.name))) {
    const b = list.find((x) => x.name === name);
    let current = { size: b.size };
    const rec = records[recordKey(store.where, name)];
    if (store.kind === 'local' && rec) current = { sha256: await hashFile(resolve(store.where, name)) };
    out.push({ ...b, restoreTest: testStatus(rec, current) });
  }
  return { command: 'list', where: store.describe(), backups: out };
}

export function doctor(env = process.env) {
  const tool = (n) => findAll(n, env).map((f) => ({ path: f.path, version: f.text }));
  return {
    command: 'doctor',
    version: VERSION,
    node: process.version,
    platform: process.platform,
    pg_dump: tool('pg_dump'),
    psql: tool('psql'),
    localServers: localServers(env).map((l) => ({ major: l.major, dir: l.dir })),
    docker: dockerAvailable(),
    stateDir: stateDir(env),
  };
}

// ---- plain words ----

function wordsBackup(r) {
  const lines = [`Backup written: ${r.backup}`];
  lines.push(`  where:    ${r.where}`);
  lines.push(`  size:     ${humanSize(r.size)}, encrypted with AES-256-GCM before it left this computer (key id ${r.keyId})`);
  lines.push(`  source:   PostgreSQL ${r.server}${r.supabase ? ' (Supabase)' : ''}: ${r.tables} tables and views, ${r.rlsTables} with row-level security, ${r.policies} policies, ${r.functions} functions, ${r.rows} rows`);
  if (r.supabase) lines.push(`  skipped:  Supabase's own schemas (${r.excludedSchemas.slice(0, 6).join(', ')}, ...)${r.withAuth ? '; sign-in users were copied' : '; sign-in users were not copied (add --with-auth)'}`);
  if (r.outside && (r.outside.policies.length || r.outside.triggers.length)) {
    lines.push(`  NOT IN THIS BACKUP: ${describeOutside(r.outside)} that you wrote on Supabase's own tables. Keep them in your migrations.`);
  }
  if (r.storage) {
    lines.push(`  storage:  ${r.storage.included} files (${humanSize(r.storage.includedBytes)}) from ${r.storage.buckets.length} buckets`);
    if (r.storage.skipped) lines.push(`            ${r.storage.skipped} files (${humanSize(r.storage.skippedBytes)}) were over the ${humanSize(r.storage.capBytes)} cap: listed, not copied`);
  }
  if (!r.readOnlySession) lines.push('  note:     the server refused the read-only session setting; the catalog was still read in a READ ONLY transaction and pg_dump always reads read-only');
  if (r.keyFileOpenToOthers) lines.push('  warning:  your key file can be read by other users on this computer (chmod 600 it)');
  lines.push(`  old copies: ${r.pruned.removed.length ? `removed ${r.pruned.removed.length}` : 'none removed'}, ${r.pruned.kept.length} kept`);
  if (r.pruned.otherDatabases) lines.push(`  note:     ${r.pruned.otherDatabases} backups of another database are in this folder. They were left alone, but give each database its own folder.`);
  if (r.pruned.unnamed) lines.push(`  note:     ${r.pruned.unnamed} backups made before Snapshot 0.2.4 don't say which database they are of, so they are never removed for you. Delete them yourself once you have enough newer ones.`);
  lines.push('');
  lines.push(`Restore test: not tested. A backup is only known to work once it has been restored.`);
  lines.push(`Run: snapshot verify --from ${r.whereArg ?? '<where>'}`);
  return lines.join('\n');
}

function wordsVerify(r) {
  const lines = [];
  if (r.result === 'not tested') {
    lines.push(`Restore test of ${r.backup}: NOT TESTED`);
    if (r.error) lines.push(`  ${r.error.message}`, ...(r.error.hint ? [`  ${r.error.hint.split('\n').join('\n  ')}`] : []));
    return lines.join('\n');
  }
  lines.push(`Restore test of ${r.backup}: ${r.result === 'pass' ? 'PASS' : 'FAIL'}`);
  if (r.engine) lines.push(`  restored into a throwaway PostgreSQL ${r.engine.major} (${r.engine.kind === 'docker' ? 'Docker' : 'local programs'}), then deleted`);
  if (r.error) lines.push(`  ${r.error.message}`, ...(r.error.hint ? [`  ${r.error.hint}`] : []));
  for (const c of r.checks) {
    lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'}  ${c.detail}`);
    for (const i of c.items.slice(0, 10)) lines.push(`          ${i}`);
    if (c.items.length > 10) lines.push(`          ...and ${c.items.length - 10} more`);
  }
  if (r.loadErrors?.length) {
    lines.push(`  ${r.loadErrors.length} statements did not load because a plain PostgreSQL lacks Supabase's own schemas or extensions (expected; outside the checks above):`);
    for (const e of r.loadErrors.slice(0, 8)) lines.push(`          ${e}`);
    if (r.loadErrors.length > 8) lines.push(`          ...and ${r.loadErrors.length - 8} more (--json lists them all)`);
  }
  for (const n of r.notes || []) lines.push(`  note: ${n}`);
  if (r.result === 'pass') lines.push('', 'This backup loads, and the checks above match the source at backup time. It says nothing about data the backup never held.');
  else lines.push('', 'Do not count on this backup until a restore test passes.');
  return lines.join('\n');
}

function wordsList(r) {
  if (!r.backups.length) return `No backups in ${r.where}.`;
  const lines = [`${plural(r.backups.length, 'backup')} in ${r.where}, newest first:`];
  for (const b of r.backups) {
    const t = b.restoreTest;
    const s = t.status === 'passed' ? `restore test passed ${when(t.at)}${t.matchedBy === 'size' ? ' (matched by name and size)' : ''}` : t.status === 'failed' ? `restore test FAILED ${when(t.at)}` : `not tested${t.note ? ` (${t.note})` : ''}`;
    lines.push(`  ${b.name}  ${humanSize(b.size).padStart(10)}  ${s}`);
  }
  return lines.join('\n');
}

function wordsFind(r) {
  const lines = [];
  const scope = [r.table ? `table ${r.table}` : null, r.column ? `column ${r.column} = "${r.text}"` : `"${r.text}"`].filter(Boolean).join(', ');
  const found = r.results.filter((x) => x.found);
  lines.push(found.length ? `Found ${scope} in ${found.length} of ${plural(r.results.length, 'backup')}:` : `Did not find ${scope} in ${r.results.length === 1 ? 'the 1 backup searched' : `any of ${r.results.length} backups`}.`);
  for (const x of r.results) {
    if (x.status !== 'searched') {
      lines.push(`  ${x.backup}: could not search (${x.status}): ${x.error}`);
      continue;
    }
    if (!x.found) {
      lines.push(`  ${x.backup}: not found`);
      continue;
    }
    lines.push(`  ${x.backup}:`);
    for (const m of x.matches) {
      if (m.table) {
        const row = Object.entries(m.row).map(([k, v]) => `${k}=${v == null ? 'NULL' : JSON.stringify(v).slice(0, 80)}`).join(', ');
        lines.push(`      ${m.table} row: ${row.length > 400 ? `${row.slice(0, 400)}...` : row}`);
      } else lines.push(`      line ${m.line}: ${m.text}`);
    }
    if (x.more) lines.push(`      ...and ${x.more} more`);
    for (const f of x.storageFiles) lines.push(`      storage file: ${f}`);
  }
  lines.push('', 'Nothing decrypted was written to disk.');
  return lines.join('\n');
}

function wordsExport(r) {
  const lines = [`Your data from ${r.backup} is in ${r.out}`];
  lines.push(`  taken:    ${when(r.source.created)} from PostgreSQL ${r.source.server}${r.source.supabase ? ' (Supabase)' : ''}: ${plural(r.tables, 'table or view', 'tables and views')}, ${plural(r.rows, 'row')}`);
  lines.push(`  files:    ${r.files.map((f) => `${f.file} (${humanSize(f.size)})`).join(', ')}, roles.sql`);
  if (r.storage) lines.push(`  storage:  ${plural(r.storage.files, 'file')} (${humanSize(r.storage.bytes)})${r.storage.renamed ? `, ${r.storage.renamed} renamed (see storage-files.json)` : ''}`);
  for (const n of r.notes) lines.push(`  note: ${n}`);
  lines.push('', 'These files are NOT encrypted. Delete the folder when you are done with it.');
  lines.push(`Next: open ${resolve(r.out, 'HOW-TO-RESTORE.txt')}. Restore into a new, empty database first.`);
  return lines.join('\n');
}

function wordsDoctor(r) {
  const t = (list) => (list.length ? list.map((x) => `${x.version} (${x.path})`).join('\n              ') : 'not found');
  return [
    `Snapshot ${r.version} on ${r.platform}, Node ${r.node}`,
    `  pg_dump:    ${t(r.pg_dump)}`,
    `  psql:       ${t(r.psql)}`,
    `  local Postgres server for restore tests: ${r.localServers.length ? r.localServers.map((l) => `${l.major} (${l.dir})`).join(', ') : 'not found'}`,
    `  Docker:     ${r.docker ? 'running' : 'not running or not installed'}`,
    `  restore-test records: ${r.stateDir}`,
  ].join('\n');
}

export async function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  let json = argv.includes('--json');
  const write = (s) => stdout.write(redact(s) + '\n');
  const log = (s) => {
    if (!json && !argv.includes('--quiet')) stderr.write(redact(`snapshot: ${s}`) + '\n');
  };
  let cmd;
  try {
    const { values: v, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    json = !!v.json;
    cmd = positionals[0];
    if (v.version) {
      write(json ? JSON.stringify({ version: VERSION }) : VERSION);
      return 0;
    }
    if (!cmd || v.help || cmd === 'help') {
      write(HELP);
      return cmd || v.help ? 0 : 2;
    }
    let result;
    let code = 0;
    if (cmd === 'keygen') {
      if (!v.out) throw new SnapshotError('Say where to write the key: snapshot keygen --out <file>.', { code: 'usage', exitCode: 2 });
      const path = resolve(v.out);
      if (existsSync(path)) throw new SnapshotError('That file already exists. Snapshot never overwrites a key (old backups need it).', { code: 'exists', exitCode: 2 });
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const key = generateKey();
      writeFileSync(path, formatKeyFile(key), { mode: 0o600, flag: 'wx' });
      result = { command: 'keygen', file: path, keyId: keyId(key).toString('hex') };
      if (!json) {
        write(`Key written to ${path} (only you can read it; key id ${result.keyId}).
Keep a copy somewhere other than where the backups go: a password manager or a USB stick.
Without this file, nobody can open the backups, including you and Priberry.`);
        return 0;
      }
    } else if (cmd === 'backup') {
      const store = openStore(v.to, { env });
      result = await runBackup(
        {
          keyFile: v['key-file'], dbEnv: v['db-env'], dbUrlFile: v['db-url-file'], schemas: v.schema, excludeSchemas: v['exclude-schema'],
          withAuth: v['with-auth'], withStorage: v['with-storage'], storageMaxMb: num(v['storage-max-mb'], 'storage-max-mb'), buckets: v.bucket,
          keepDaily: num(v['keep-daily'], 'keep-daily'), keepWeekly: num(v['keep-weekly'], 'keep-weekly'), keepMonthly: num(v['keep-monthly'], 'keep-monthly'),
          noPrune: v['no-prune'], supabase: v.supabase,
        },
        { store, env, log },
      );
      result.whereArg = v.to;
      if (!json) write(wordsBackup(result));
    } else if (cmd === 'verify') {
      const store = storeToRead(v.from || v.to, env);
      if (v.engine && !['docker', 'local'].includes(v.engine)) throw new SnapshotError('--engine is docker or local.', { code: 'usage', exitCode: 2 });
      result = await runVerify({ keyFile: v['key-file'], backup: v.backup, engine: v.engine }, { store, env, log });
      code = result.result === 'pass' ? 0 : result.result === 'not tested' ? 3 : 1;
      if (!json) write(wordsVerify(result));
    } else if (cmd === 'list') {
      const store = storeToRead(v.from || v.to, env);
      result = await listBackups(store, env);
      if (!json) write(wordsList(result));
    } else if (cmd === 'find') {
      const store = storeToRead(v.from || v.to, env);
      result = await runFind(
        { text: positionals.slice(1).join(' '), keyFile: v['key-file'], table: v.table, column: v.column, backup: v.backup, limit: num(v.limit, 'limit'), max: num(v.max, 'max'), caseSensitive: v['case-sensitive'] },
        { store, env, log },
      );
      if (result.results.some((x) => x.status !== 'searched')) code = 1;
      if (!json) write(wordsFind(result));
    } else if (cmd === 'export') {
      const store = storeToRead(v.from || v.to, env);
      result = await runExport({ keyFile: v['key-file'], backup: v.backup, out: v.out }, { store, env, log });
      if (!json) write(wordsExport(result));
    } else if (cmd === 'schedule') {
      let hour = 3;
      let minute = 17;
      if (v.at) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(v.at);
        if (!m || +m[1] > 23 || +m[2] > 59) throw new SnapshotError('--at takes a time like 03:17.', { code: 'usage', exitCode: 2 });
        hour = +m[1];
        minute = +m[2];
      }
      const t = scheduleText({ to: v.to || 's3://my-bucket/backups', hour, minute, env });
      result = { command: 'schedule', installed: false, ...t };
      if (!json) {
        write(`Snapshot does not install any of these. Copy the one you want.\n\n=== GitHub Actions ===\n${t.githubActions}\n=== crontab (Mac, Linux) ===\n${t.crontab}\n\n=== Windows Task Scheduler (PowerShell) ===\n${t.windowsTaskScheduler}`);
      }
    } else if (cmd === 'doctor') {
      result = doctor(env);
      if (!json) write(wordsDoctor(result));
    } else {
      throw new SnapshotError(`Unknown command "${cmd}". Run snapshot --help.`, { code: 'usage', exitCode: 2 });
    }
    if (json) write(JSON.stringify(redactDeep({ ok: code === 0, ...result }), null, 2));
    return code;
  } catch (e) {
    const known = e instanceof SnapshotError;
    const usage = e && (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' || e.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL');
    const message = redact(known ? e.message : usage ? e.message : `Unexpected error: ${e?.message ?? e}`);
    const hint = known && e.hint ? redact(e.hint) : undefined;
    const exitCode = known ? e.exitCode : usage ? 2 : 1;
    if (json) {
      const out = { ok: false, error: { code: known ? e.code : usage ? 'usage' : 'unexpected', message, ...(hint ? { hint } : {}) } };
      if (cmd === 'verify') out.result = 'not tested';
      stdout.write(redact(JSON.stringify(out, null, 2)) + '\n');
    } else {
      stderr.write(redact(`Error: ${message}`) + '\n');
      if (hint) stderr.write(redact(hint) + '\n');
      if (cmd === 'verify') stderr.write('Restore test: not tested.\n');
      if (cmd === 'backup') stderr.write('No backup was written.\n');
      if (cmd === 'export') stderr.write('Nothing was exported.\n');
    }
    return exitCode;
  }
}
