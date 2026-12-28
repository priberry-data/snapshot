import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runExport, rolesSql, safeRelative, howToRestore } from '../src/export.mjs';
import { writeArchive } from '../src/archive.mjs';
import { createEncryptStream, generateKey, formatKeyFile } from '../src/crypto.mjs';
import { localStore } from '../src/storage/local.mjs';
import { backupName } from '../src/names.mjs';
import { tmp, rm, runMain, baseEnv, isWin } from './helpers.mjs';

const DUMP = "CREATE TABLE public.t (id int);\nCOPY public.t (id) FROM stdin;\n1\n\\.\n-- password=hunter2 stays as it is\n";
const manifest = { created: '2026-12-26T00:00:00.000Z', server_version: '17.5', server_version_num: 170005, supabase: true, tables: [{ schema: 'public', name: 't', kind: 'r' }], roles: [{ name: 'app"x', inherit: true, login: true, member_of: ['authenticated'] }, { name: 'anon' }], outside: { policies: [{ schema: 'storage', table: 'objects', name: 'users upload' }], triggers: [] } };

async function setup(files = [], { pad = 0, omit } = {}) {
  const d = tmp('export');
  const key = generateKey();
  writeFileSync(join(d, 'k'), formatKeyFile(key), { mode: 0o600 });
  const store = localStore(join(d, 'b'));
  const name = backupName(new Date('2026-12-26T00:00:00Z'), 'abcdef');
  const entries = [
    { name: 'manifest.json', data: [JSON.stringify(manifest)] },
    { name: 'dump.sql', data: [DUMP + '-- pad\n'.repeat(pad)] },
    { name: 'row-counts.json', data: ['{"public.t":1}'] },
    ...(files.length ? [{ name: 'storage/listing.json', data: ['{"listing":[],"skipped":[{}]}'] }] : []),
    ...files.map(([bucket, path, body]) => ({ name: `storage/objects/${bucket}/${path}`, meta: { bucket, path, size: body.length }, data: [body] })),
  ].filter((e) => e.name !== omit);
  await store.put(name, Readable.from(writeArchive(entries)).pipe(createEncryptStream(key)));
  return { d, store, name, keyFile: join(d, 'k'), out: join(d, 'mine') };
}

test('export writes the dump byte for byte, private, git-ignored, with the restore steps', async () => {
  const s = await setup();
  try {
    const r = await runExport({ keyFile: s.keyFile, out: s.out }, { store: s.store, env: {} });
    assert.equal(readFileSync(join(s.out, 'database.sql'), 'utf8'), DUMP);
    assert.deepEqual(readdirSync(s.out).sort(), ['.gitignore', 'HOW-TO-RESTORE.txt', 'database.sql', 'roles.sql']);
    assert.equal(readFileSync(join(s.out, '.gitignore'), 'utf8'), '*\n');
    const how = readFileSync(join(s.out, 'HOW-TO-RESTORE.txt'), 'utf8');
    assert.match(how, /NOT ENCRYPTED/);
    assert.match(how, /NEW, EMPTY Supabase project/);
    assert.match(how, /PostgreSQL 17 or newer/);
    assert.match(how, /start again in another new, empty project\. Do not run\s+database\.sql twice/);
    assert.match(how, /"users upload" on storage\.objects/);
    assert.equal(r.rows, 1);
    if (!isWin) {
      assert.equal(statSync(s.out).mode & 0o777, 0o700);
      for (const f of readdirSync(s.out)) assert.equal(statSync(join(s.out, f)).mode & 0o777, 0o600, f);
    }
    assert.deepEqual(readdirSync(s.d).sort(), ['b', 'k', 'mine']);
  } finally { rm(s.d); }
});

test('stored files keep their paths; ones that could land elsewhere or collide get a number', async () => {
  const s = await setup([
    ['photos', 'a/b.png', 'one'], ['photos', '../../../escape.txt', 'two'], ['photos', '/abs.txt', 'three'], ['photos', 'a', 'four'],
    ['photos', 'x\\..\\y', 'five'], ['..', 'z', 'six'], ['photos', 'CON', 'seven'], ['photos', 'été 1.txt', 'eight'], ['photos', 'a/b.png', 'nine'],
  ]);
  try {
    const r = await runExport({ keyFile: s.keyFile, out: s.out }, { store: s.store, env: {} });
    const map = JSON.parse(readFileSync(join(s.out, 'storage-files.json'), 'utf8'));
    assert.deepEqual(map.map((f) => f.file), ['storage/photos/a/b.png', 'storage-renamed/000002', 'storage-renamed/000003', 'storage-renamed/000004', 'storage-renamed/000005', 'storage-renamed/000006', 'storage-renamed/000007', 'storage/photos/été 1.txt', 'storage-renamed/000009']);
    assert.deepEqual(map.map((f) => readFileSync(join(s.out, f.file), 'utf8')), ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']);
    assert.equal(r.storage.renamed, 7);
    assert.equal(r.storage.notCopied, 1);
    assert.ok(r.notes.some((n) => /over the size cap/.test(n)));
    assert.deepEqual(readdirSync(s.d).sort(), ['b', 'k', 'mine']);
  } finally { rm(s.d); }
});

test('a damaged or incomplete backup leaves nothing behind', async () => {
  for (const kind of ['damaged', 'cut short', 'incomplete']) {
    const s = await setup([], { pad: 40000, omit: kind === 'incomplete' ? 'row-counts.json' : undefined });
    try {
      const p = join(s.d, 'b', s.name);
      const b = readFileSync(p);
      if (kind === 'damaged') { b[b.length - 2] ^= 1; writeFileSync(p, b); } // most of it decrypts first
      if (kind === 'cut short') writeFileSync(p, b.subarray(0, b.length - 70000));
      await assert.rejects(runExport({ keyFile: s.keyFile, out: s.out }, { store: s.store, env: {} }), (e) => ['tampered', 'truncated', 'bad-archive'].includes(e.code), kind);
      assert.deepEqual(readdirSync(s.d).sort(), ['b', 'k'], kind);
    } finally { rm(s.d); }
  }
});

test('never overwrites, needs --out, and a wrong key writes nothing', async () => {
  const s = await setup();
  try {
    const env = baseEnv({ SNAPSHOT_STATE_DIR: join(s.d, 'state') });
    const go = (...a) => runMain(['export', '--from', join(s.d, 'b'), ...a], env);
    const none = await go('--key-file', s.keyFile);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /Say where to write/);
    mkdirSync(s.out);
    writeFileSync(join(s.out, 'mine.txt'), 'keep');
    const full = await go('--key-file', s.keyFile, '--out', s.out);
    assert.equal(full.code, 2);
    assert.match(full.stderr, /never overwrites/);
    assert.deepEqual(readdirSync(s.out), ['mine.txt']);
    writeFileSync(join(s.d, 'k2'), formatKeyFile(generateKey()));
    const wrong = await go('--key-file', join(s.d, 'k2'), '--out', join(s.d, 'other'));
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /Nothing was exported/);
    assert.ok(!existsSync(join(s.d, 'other')));
    mkdirSync(join(s.d, 'empty'));
    const ok = await go('--key-file', s.keyFile, '--out', join(s.d, 'empty'));
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /NOT encrypted/);
    assert.match(ok.stdout, /HOW-TO-RESTORE\.txt/);
  } finally { rm(s.d); }
});

test('roles: quoted, no passwords, no login, Supabase\'s own left out', () => {
  const sql = rolesSql(manifest);
  assert.match(sql, /^SET client_encoding = 'UTF8';$/m); // psql in a Windows terminal would read the file as WIN1252
  assert.match(sql, /CREATE ROLE "app""x" INHERIT NOLOGIN/);
  assert.match(sql, /GRANT "authenticated" TO "app""x";/);
  assert.doesNotMatch(sql, /CREATE ROLE "anon"/);
  assert.match(rolesSql({ roles: [] }), /None besides/);
});

test('roles: what the app had closed must not come back open on a project that opens new tables', () => {
  const sql = rolesSql(manifest);
  for (const k of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) assert.match(sql, new RegExp(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ${k} FROM %I`));
  assert.doesNotMatch(rolesSql({ ...manifest, supabase: false }), /DEFAULT PRIVILEGES/);
  assert.doesNotMatch(rolesSql({ ...manifest, schemas: ['app'] }), /DEFAULT PRIVILEGES/);
});

test('paths and plain-Postgres steps', () => {
  assert.deepEqual(safeRelative('b', 'x/y.txt'), ['b', 'x', 'y.txt']);
  for (const p of ['', 'a//b', './a', 'a/..', 'nul.txt', 'a:b', 'end.', 'x'.repeat(201)]) assert.equal(safeRelative('b', p), null, p);
  const how = howToRestore({ manifest: { ...manifest, supabase: false, outside: undefined }, backup: 'x', withAuth: false, storage: false });
  assert.match(how, /--single-transaction -f database\.sql/);
  assert.doesNotMatch(how, /Supabase/);
});
