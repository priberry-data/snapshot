// snapshot export: opens a backup and writes what is in it as ordinary files, so its owner can restore it with
// psql, with or without Snapshot. It connects to no database. This is the one command that writes decrypted data
// to disk, so it writes only to a new folder the owner names, under a temporary name until the whole backup has
// been read and checked, and removes everything if any part of it is damaged.
import { mkdirSync, renameSync, rmSync, rmdirSync, lstatSync, readdirSync, openSync, createWriteStream } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { loadKey } from './crypto.mjs';
import { collect } from './archive.mjs';
import { pickBackup, openBackup, describeOutside } from './verify.mjs';
import { SUPABASE_ROLES } from './restore.mjs';
import { onCleanup, writePrivateFile } from './tempdir.mjs';
import { SnapshotError } from './redact.mjs';

const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

// A stored file's own path as a path inside the export folder, or null when it can't be one on every system
// (.., an empty part, a character or name Windows refuses, too long). Those files get a number instead.
export function safeRelative(bucket, path) {
  const parts = [String(bucket), ...String(path).split('/')];
  for (const p of parts) {
    if (!p || p === '.' || p === '..' || Buffer.byteLength(p) > 200) return null;
    if (/[<>:"\\|?*\u0000-\u001f]/.test(p) || /[. ]$/.test(p)) return null;
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)) return null;
  }
  return parts.join('/').length > 400 ? null : parts;
}

// The roles the backup names, without passwords and without login: psql needs them before the grants.
export function rolesSql(manifest) {
  const own = (manifest.roles || []).filter((r) => r.name !== 'postgres' && !(manifest.supabase && SUPABASE_ROLES.includes(r.name)));
  const lines = ['-- Roles this database\'s grants and policies name. A backup never holds passwords, so none of these can log in yet.', "SET client_encoding = 'UTF8';"];
  if (!own.length) lines.push('-- None besides the ones every such database already has.');
  for (const r of own) {
    const attrs = [r.inherit === false ? 'NOINHERIT' : 'INHERIT', r.createrole ? 'CREATEROLE' : '', r.createdb ? 'CREATEDB' : '', r.bypassrls ? 'BYPASSRLS' : '', 'NOLOGIN'].filter(Boolean).join(' ');
    lines.push(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${lit(r.name)}) THEN CREATE ROLE ${qi(r.name)} ${attrs}; END IF; END $$;`);
    if (r.login) lines.push(`-- This role could log in. To allow it again, set a new password: \\password ${String(r.name).replace(/[\r\n]/g, ' ')} and then ALTER ROLE ... LOGIN.`);
    if (r.super) lines.push('-- This role was a superuser. It is not made one here.');
  }
  for (const r of own) for (const parent of r.member_of || []) lines.push(`GRANT ${qi(parent)} TO ${qi(r.name)};`);
  // A dump holds the grants a table has, never the lack of one. Some Supabase projects give every new table, sequence
  // and function to these roles, so one your app had closed would come back open. Switched off for the load; if the
  // backed-up database had the setting, database.sql puts it back at its end.
  if (manifest.supabase && (!manifest.schemas || manifest.schemas.includes('public')))
    lines.push(
      '-- Some Supabase projects give every new table and function to visitors. Switched off here, so that what your app had closed',
      '-- does not come back open. If your old database had that setting, database.sql turns it on again after your tables are in.',
      ...['TABLES', 'SEQUENCES', 'FUNCTIONS'].map((k) => `DO $$ DECLARE r text; BEGIN FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP EXECUTE pg_catalog.format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ${k} FROM %I', r); END LOOP; END $$;`),
    );
  return lines.join('\n') + '\n';
}

export function howToRestore({ manifest, backup, withAuth, storage, buckets = [] }) {
  const server = Math.floor(manifest.server_version_num / 10000);
  // A dump holds psql commands and settings of the pg_dump that wrote it, which can be newer than the database.
  const major = Math.max(server, Number(/(\d+)/.exec(String(manifest.pg_dump ?? ''))?.[1] ?? 0));
  const supabase = !!manifest.supabase;
  const out = manifest.outside || { policies: [], triggers: [] };
  const L = [
    'HOW TO RESTORE THIS BACKUP',
    '',
    `Backup:  ${backup}`,
    `Taken:   ${manifest.created} from PostgreSQL ${manifest.server_version}${supabase ? ' (Supabase)' : ''}`,
    '',
    'THESE FILES ARE NOT ENCRYPTED. They hold your app\'s data as plain text. Delete this folder when you are done.',
    'The .gitignore in here keeps git from adding it to a project.',
    '',
    `You need the newest psql, from PostgreSQL ${major} or newer. Snapshot itself is not needed.`,
    '',
    `Restore into a NEW, EMPTY ${supabase ? 'Supabase project' : 'database'}, not over the one your app uses. Check the data there, then point your app at it.`,
    `First, tell this terminal the new database's connection string${supabase ? ' (the direct or session pooler one, port 5432)' : ''}:`,
    '',
    "     Mac or Linux:        export NEW_DATABASE_URL='postgresql://...'",
    "     Windows PowerShell:  $NEW_DATABASE_URL='postgresql://...'",
    '',
    'Then run these from inside this folder:',
    '',
  ];
  let n = 1;
  L.push(`${n++}. The roles${supabase ? ', and who may use new tables' : ''}:`, '', '     psql "$NEW_DATABASE_URL" -v ON_ERROR_STOP=1 -f roles.sql', '');
  if (withAuth) L.push(`${n++}. The sign-in users. This comes before the database, because your tables may point at them:`, '', '     psql "$NEW_DATABASE_URL" -v ON_ERROR_STOP=1 -f auth-data.sql', '');
  if (supabase) {
    L.push(
      `${n++}. Your tables, rows, policies and functions:`,
      '',
      '     psql "$NEW_DATABASE_URL" -f database.sql 2> errors.txt',
      '',
      '   Then read errors.txt. "already exists" for the public schema, and "permission denied" about default',
      '   privileges of Supabase\'s own roles, come from the project already having them. Any error that names a table,',
      '   policy or function of yours needs a look: that part did not load.',
      '',
      '   If something of yours failed, fix the cause, then start again in another new, empty project. Do not run',
      '   database.sql twice, and do not add the missing tables by hand: rows can be loaded twice, and a table your app',
      '   had closed can come back open to everyone.',
      '',
    );
    if (!withAuth) L.push('   Sign-in users are not in this backup (it was made without --with-auth). Errors about a foreign key to auth.users are', '   therefore expected, and starting again will not remove them. People have to sign up again, and get a new id, so rows', '   that belong to an old id stay hidden from them until you change the id. If the old project still opens, make a new', '   backup with --with-auth and restore that one instead.', '');
  } else {
    L.push(`${n++}. Your tables, rows, policies and functions. --single-transaction means all of it loads, or none of it:`, '', '     psql "$NEW_DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f database.sql', '', '   If it stops with an error, nothing was loaded. An error about "transaction_timeout" means this database is older than', '   the program that made the backup: use a newer PostgreSQL if you can. If the error is about "transaction_timeout",', '   or about a role you don\'t have in a line that says OWNER TO or DEFAULT PRIVILEGES, put -- in front of that line in a', '   copy of database.sql, and run this step again with the copy. Don\'t skip lines that name a table\'s rows or a policy.', '');
  }
  if (storage) L.push(`${n++}. The stored files are in storage/ (one folder per bucket). Upload them to buckets with the same names.`, '   storage-files.json lists each file\'s bucket and original path. Files whose names can\'t be used as they are', '   on every computer are in storage-renamed/ under a number.', '');
  const open = buckets.filter((b) => b.public).map((b) => b.bucket), closed = buckets.filter((b) => !b.public).map((b) => b.bucket);
  const one = (names) => names.map((x) => String(x).replace(/[\r\n]/g, ' ')).join(', ');
  if (closed.length) L.push(`   Make these buckets PRIVATE, as they were: ${one(closed)}.`);
  if (open.length) L.push(`   These were public, so anyone with a link could open their files: ${one(open)}.`);
  if (buckets.length) L.push('');
  if (supabase) L.push('ALSO SET UP AGAIN, because no backup made by Snapshot holds them: which tables send live updates (Realtime), scheduled', 'jobs (cron), Vault secrets, sign-in settings, and Edge Functions with their secrets. Nothing warns you if one is missing.', '');
  if (out.policies.length || out.triggers.length) L.push(`NOT IN THIS BACKUP: ${describeOutside(out)} that you wrote on Supabase's own tables. Run them again from your migrations.`, '');
  L.push('Before you rely on the new database, compare a few tables\' row counts and sign in as an ordinary user.', '');
  return L.join('\n');
}

const usage = (m, hint) => new SnapshotError(m, { code: 'usage', exitCode: 2, hint });

export async function runExport(opts, { store, env = process.env, log = () => {} } = {}) {
  if (!opts.out) throw usage('Say where to write the files: snapshot export --from <where> --out <new folder>.');
  const out = resolve(opts.out);
  const there = lstatSync(out, { throwIfNoEntry: false });
  if (there && (!there.isDirectory() || readdirSync(out).length)) throw new SnapshotError(`${out} already exists and is not an empty folder. Snapshot never overwrites files: name a new folder.`, { code: 'exists', exitCode: 2 });
  const key = loadKey({ keyFile: opts.keyFile, env });
  const target = await pickBackup(store, opts.backup, env);

  mkdirSync(dirname(out), { recursive: true });
  const work = join(dirname(out), `.${basename(out)}.partial-${randomBytes(4).toString('hex')}`);
  mkdirSync(work, { mode: 0o700 });
  const drop = () => rmSync(work, { recursive: true, force: true });
  const forget = onCleanup(drop);
  const result = { command: 'export', backup: target.name, where: store.describe(), out, files: [], storage: null, notes: [] };
  let manifest = null;
  let opened = null;
  let counts = null;
  const stored = [];
  const wrongSize = [];
  let skipped = 0;
  let buckets = [];

  // Creates the file itself (never follows or replaces what is there) and streams into it.
  const write = async (rel, data) => {
    const path = join(work, ...rel);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, 'wx', 0o600);
    let size = 0;
    await pipeline(Readable.from((async function* () { for await (const c of data) { size += c.length; yield c; } })()), createWriteStream(path, { fd }));
    return size;
  };

  try {
    // First, so git ignores the folder from the moment there is anything in it.
    writePrivateFile(join(work, '.gitignore'), '*\n');
    log(`opening ${target.name}`);
    opened = await openBackup(store, target.name, key);
    for await (const e of opened.entries) {
      if (e.name === 'manifest.json') manifest = JSON.parse((await collect(e.data)).toString('utf8'));
      else if (e.name === 'row-counts.json') counts = JSON.parse((await collect(e.data)).toString('utf8'));
      else if (e.name === 'dump.sql') result.files.push({ file: 'database.sql', size: await write(['database.sql'], e.data) });
      else if (e.name === 'auth-data.sql') result.files.push({ file: 'auth-data.sql', size: await write(['auth-data.sql'], e.data) });
      else if (e.name === 'storage/listing.json') {
        const s = JSON.parse((await collect(e.data)).toString('utf8'));
        skipped = s.skipped.length;
        buckets = s.listing.map((b) => ({ bucket: b.bucket, public: !!b.public }));
      }
      else if (e.name.startsWith('storage/objects/')) {
        const { bucket, path, size: listed } = e.meta;
        const safe = safeRelative(bucket, path);
        let rel = safe && ['storage', ...safe];
        let size;
        try {
          if (!rel) throw Object.assign(new Error('name'), { code: 'EEXIST', renamed: true });
          size = await write(rel, e.data);
        } catch (err) {
          // Two names that are one file here (A.png and a.png on a Mac), or a file where a folder is needed.
          if (!['EEXIST', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG'].includes(err.code)) throw err;
          rel = ['storage-renamed', String(stored.length + 1).padStart(6, '0')];
          size = await write(rel, e.data);
        }
        if (size !== listed) wrongSize.push(`${bucket}/${path}`);
        stored.push({ bucket, path, file: rel.join('/'), size, mimetype: e.meta.mimetype });
      } else for await (const _ of e.data);
    }
    const db = result.files.find((f) => f.file === 'database.sql');
    if (!manifest || !db || !counts) throw new SnapshotError('The backup is missing its manifest, dump or row counts.', { code: 'bad-archive' });
    const withAuth = result.files.some((f) => f.file === 'auth-data.sql');
    writePrivateFile(join(work, 'roles.sql'), rolesSql(manifest));
    if (stored.length || skipped) {
      writePrivateFile(join(work, 'storage-files.json'), JSON.stringify(stored, null, 1) + '\n');
      result.storage = { files: stored.length, bytes: stored.reduce((s, f) => s + f.size, 0), renamed: stored.filter((f) => f.file.startsWith('storage-renamed/')).length, notCopied: skipped, wrongSize };
    }
    writePrivateFile(join(work, 'HOW-TO-RESTORE.txt'), howToRestore({ manifest, backup: target.name, withAuth, storage: stored.length > 0, buckets }));
    // The whole backup has been read and checked: only now does it get its real name.
    if (there) rmdirSync(out);
    renameSync(work, out);
    result.source = { server: manifest.server_version, created: manifest.created, supabase: !!manifest.supabase };
    result.tables = manifest.tables.length;
    result.rows = Object.values(counts).reduce((a, b) => a + b, 0);
    result.withAuth = withAuth;
    const o = manifest.outside || { policies: [], triggers: [] };
    if (o.policies.length || o.triggers.length) result.notes.push(`Not in this backup: ${describeOutside(o)} on Supabase's own tables. Run them again from your migrations.`);
    if (skipped) result.notes.push(`${skipped} stored files were over the size cap when the backup was made: they are not in it.`);
    if (wrongSize.length) result.notes.push(`${wrongSize.length} stored files are not the size that was listed: ${wrongSize.slice(0, 5).join(', ')}`);
    return result;
  } catch (e) {
    await opened?.close();
    drop();
    throw e;
  } finally {
    await opened?.close();
    forget();
  }
}
