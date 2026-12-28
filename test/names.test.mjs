import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync, readdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { backupName, backupTag, backupTime, databaseTag, isBackupName } from '../src/names.mjs';
import { parseConnectionString } from '../src/pgconn.mjs';
import { pickBackup } from '../src/verify.mjs';
import { localStore } from '../src/storage/local.mjs';
import { tmp, rm } from './helpers.mjs';

const tag = (url) => databaseTag(parseConnectionString(url));
const A = 'postgresql://postgres:x@db.aaaaaaaaaaaaaaaaaaaa.supabase.co:5432/postgres';
const B = 'postgresql://postgres:x@db.bbbbbbbbbbbbbbbbbbbb.supabase.co:5432/postgres';

test('one database has one tag however it is reached; two databases never share one', () => {
  assert.equal(tag(A), tag('postgresql://postgres.aaaaaaaaaaaaaaaaaaaa:x@aws-0-eu-west-1.pooler.supabase.com:5432/postgres'));
  assert.equal(tag('postgresql://u:x@ep-cool-sun-123456-pooler.eu-west-2.aws.neon.tech/db'), tag('postgresql://u:x@ep-cool-sun-123456.eu-west-2.aws.neon.tech/db'));
  const all = [A, B, 'postgresql://u:x@h/one', 'postgresql://u:x@h/two', 'postgresql://u:x@h:5433/one', 'postgresql://postgres.bbbbbbbbbbbbbbbbbbbc:x@aws-0-eu-west-1.pooler.supabase.com:5432/postgres'].map(tag);
  assert.equal(new Set(all).size, all.length);
  // A new password or user is still the same database.
  assert.equal(tag('postgresql://u:x@h/one'), tag('postgresql://v:y@H:5432/one'));
});

test('names with and without a tag are both read, and carry nothing readable', () => {
  const d = new Date('2026-12-28T03:17:00.123Z');
  const n = backupName(d, 'abcdef', tag(A));
  assert.ok(isBackupName(n) && !n.includes('aaaaaaaaaa'));
  assert.equal(backupTag(n), tag(A));
  assert.equal(+backupTime(n), +d);
  const old = backupName(d, 'abcdef');
  assert.ok(isBackupName(old));
  assert.equal(backupTag(old), null);
});

test('the newest is never taken from the wrong database', async () => {
  const d = tmp('pick');
  try {
    const store = localStore(join(d, 'b'));
    const at = (day, t) => backupName(new Date(Date.UTC(2026, 11, day)), 'abcdef', t);
    const put = (n) => store.put(n, Readable.from([Buffer.from('x')]));
    // A folder made entirely by an older Snapshot still works, with or without an address set.
    await put(at(1, null)); await put(backupName(new Date(Date.UTC(2026, 10, 30)), 'abcdef'));
    assert.equal((await pickBackup(store, null, {})).name, at(1, null));
    assert.equal((await pickBackup(store, null, { SNAPSHOT_DATABASE_URL: A })).name, at(1, null));
    // One database, with older copies from before tags: the newest is clear.
    await put(at(2, tag(A)));
    assert.equal((await pickBackup(store, null, {})).name, at(2, tag(A)));
    // A second database: stop, unless its address is set here or a backup is named.
    await put(at(3, tag(B)));
    await assert.rejects(pickBackup(store, null, {}), (e) => e.code === 'several-databases' && e.message.includes(at(2, tag(A))) && e.message.includes(at(3, tag(B))));
    await assert.rejects(pickBackup(store, null, { SNAPSHOT_DATABASE_URL: 'postgresql://u:x@other/db' }), { code: 'several-databases' });
    await assert.rejects(pickBackup(store, null, { SNAPSHOT_DATABASE_URL: 'not a url' }), { code: 'several-databases' });
    assert.equal((await pickBackup(store, null, { SNAPSHOT_DATABASE_URL: A })).name, at(2, tag(A)));
    assert.equal((await pickBackup(store, at(3, tag(B)), {})).name, at(3, tag(B)));
  } finally { rm(d); }
});

test('an unnamed copy newer than a named one may be of any database', async () => {
  const d = tmp('pick2');
  try {
    const store = localStore(join(d, 'b'));
    const put = (n) => store.put(n, Readable.from([Buffer.from('x')]));
    await put(backupName(new Date(Date.UTC(2026, 11, 1)), 'abcdef', tag(A)));
    await put(backupName(new Date(Date.UTC(2026, 11, 2)), 'abcdef'));
    await assert.rejects(pickBackup(store, null, {}), { code: 'several-databases' });
  } finally { rm(d); }
});
