import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DumpSearcher, parseCopyColumns, copyValue, runFind } from '../src/find.mjs';
import { writeArchive } from '../src/archive.mjs';
import { createEncryptStream, generateKey, formatKeyFile } from '../src/crypto.mjs';
import { localStore } from '../src/storage/local.mjs';
import { backupName } from '../src/names.mjs';
import { here, tmp, rm } from './helpers.mjs';

const dump = readFileSync(join(here, 'fakes', 'sample-dump.sql'), 'utf8');

test('COPY columns and values', () => {
  assert.deepEqual(parseCopyColumns('COPY public.t (id, "Customer Name", "a""b") FROM stdin;'), ['id', 'Customer Name', 'a"b']);
  assert.equal(copyValue('\\N'), null);
  assert.equal(copyValue('a\\tb\\\\c'), 'a\tb\\c');
});

test('find a row by exact column value in one table', () => {
  const s = new DumpSearcher({ text: '123', table: 'orders', column: 'id' });
  s.push(Buffer.from(dump));
  s.end();
  assert.deepEqual(s.matches, [{ table: 'public.orders', row: { id: '123', customer: 'carol\twith tab', total: '99.50' } }]);
  const none = new DumpSearcher({ text: '12', table: 'orders', column: 'id' });
  none.push(Buffer.from(dump));
  none.end();
  assert.equal(none.matches.length, 0);
});

test('free-text search finds rows and schema lines', () => {
  const s = new DumpSearcher({ text: 'ORDER_TOTAL' });
  s.push(Buffer.from(dump));
  s.end();
  assert.equal(s.matches.length, 1);
  assert.match(s.matches[0].text, /CREATE FUNCTION public\.order_total/);
});

async function makeBackup(store, key, name, text) {
  const pieces = text.match(/[\s\S]{1,4096}/g); // pg_dump's output arrives in small pieces too
  const entries = [{ name: 'manifest.json', data: ['{}'] }, { name: 'dump.sql', data: pieces }];
  const enc = Readable.from(writeArchive(entries)).pipe(createEncryptStream(key));
  return store.put(name, enc);
}

test('find across encrypted backups: newest first, damaged ones report no matches, wrong key is named', async () => {
  const d = tmp('find');
  try {
    const key = generateKey();
    writeFileSync(join(d, 'k'), formatKeyFile(key), { mode: 0o600 });
    const store = localStore(join(d, 'b'));
    const old = backupName(new Date('2026-12-20T00:00:00Z'), 'aaaaaa');
    const mid = backupName(new Date('2026-12-21T00:00:00Z'), 'bbbbbb');
    const neu = backupName(new Date('2026-12-22T00:00:00Z'), 'cccccc');
    await makeBackup(store, key, old, dump);
    await makeBackup(store, key, mid, dump + '-- padding\n'.repeat(30000)); // > 4 chunks: the row decrypts before the damage is reached
    await makeBackup(store, key, neu, dump.replace('123\tcarol', '124\tcarol'));
    // Damage the middle one at the end, so the match itself would decrypt fine before the damage is found.
    const p = join(d, 'b', mid);
    const buf = readFileSync(p);
    buf[buf.length - 2] ^= 1;
    writeFileSync(p, buf);
    const r = await runFind({ text: '123', table: 'orders', column: 'id', keyFile: join(d, 'k') }, { store, env: {} });
    assert.deepEqual(r.results.map((x) => [x.backup, x.status, x.found]), [[neu, 'searched', false], [mid, 'damaged', false], [old, 'searched', true]]);
    assert.equal(r.results[1].matches.length, 0);
    assert.deepEqual(r.results[2].matches, [{ table: 'public.orders', row: { id: '123', customer: 'carol\twith tab', total: '99.50' } }]);
    writeFileSync(join(d, 'k2'), formatKeyFile(generateKey()));
    const w = await runFind({ text: '123', keyFile: join(d, 'k2'), limit: 1 }, { store, env: {} });
    assert.equal(w.results[0].status, 'wrong key');
    assert.deepEqual(readdirSync(join(d, 'b')).sort(), [old, mid, neu].sort()); // nothing decrypted left behind
  } finally {
    rm(d);
  }
});
