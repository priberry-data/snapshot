import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeArchive, readArchive, collect } from '../src/archive.mjs';

async function bytes(gen) {
  const parts = [];
  for await (const c of gen) parts.push(c);
  return Buffer.concat(parts);
}

test('entries round trip, including the after() hook and skipped entries', async () => {
  let counted = 0;
  const raw = await bytes(writeArchive([
    { name: 'a.json', meta: { x: 1 }, data: ['{"a":1}'] },
    { name: 'big.bin', meta: {}, data: (async function* () { for (let i = 0; i < 5; i++) { counted++; yield Buffer.alloc(1000, i); } })(), after: () => [{ name: 'count.json', meta: {}, data: [String(counted)] }] },
    { name: 'empty', meta: {} },
  ]));
  const seen = [];
  for await (const e of readArchive([raw])) {
    if (e.name === 'big.bin') { seen.push([e.name]); continue; } // not consumed: must be drained
    seen.push([e.name, (await collect(e.data)).toString(), e.meta]);
  }
  assert.deepEqual(seen, [['a.json', '{"a":1}', { x: 1 }], ['big.bin'], ['count.json', '5', {}], ['empty', '', {}]]);
});

test('a cut-short archive throws instead of ending quietly', async () => {
  const raw = await bytes(writeArchive([{ name: 'a', data: ['hello world'] }]));
  await assert.rejects(async () => { for await (const e of readArchive([raw.subarray(0, raw.length - 3)])) await collect(e.data); }, { code: 'truncated' });
});
