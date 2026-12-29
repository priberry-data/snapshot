import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storageClient, storageEntries, storageConfig } from '../src/supabase-storage.mjs';
import { collect } from '../src/archive.mjs';

const KEY = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.ZmFrZXNpZ25hdHVyZWZha2U';

// A fake Supabase Storage API: two buckets, nested folders, and enough files in one folder to need paging.
function fakeFetch({ failList = false } = {}) {
  const files = {
    avatars: Object.fromEntries([...Array.from({ length: 1003 }, (_, i) => [`u${String(i).padStart(4, '0')}.png`, 10]), ['team/a/b.png', 2000]]),
    docs: { 'r/1.pdf': 500, 'r/2.pdf': 700 },
  };
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.headers.apikey, KEY);
    assert.equal(init.redirect, 'error');
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace('/storage/v1/', ''));
    const json = (v) => ({ ok: true, status: 200, json: async () => v, text: async () => JSON.stringify(v) });
    if (path === 'bucket') return json([{ id: 'avatars', name: 'avatars', public: true }, { id: 'docs', name: 'docs', public: false }]);
    if (path.startsWith('object/list/')) {
      if (failList) return { ok: false, status: 401, text: async () => `invalid key ${KEY}` };
      const bucket = path.slice('object/list/'.length);
      const { prefix, limit, offset } = JSON.parse(init.body);
      const here = new Map();
      for (const [p, size] of Object.entries(files[bucket])) {
        if (prefix && !p.startsWith(`${prefix}/`)) continue;
        const rest = prefix ? p.slice(prefix.length + 1) : p;
        const [first, ...more] = rest.split('/');
        here.set(first, more.length ? { name: first, id: null } : { name: first, id: 'x', metadata: { size, mimetype: 'image/png' } });
      }
      return json([...here.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(offset, offset + limit));
    }
    if (path.startsWith('object/authenticated/')) {
      const [, , bucket, ...rest] = path.split('/');
      const size = files[bucket][rest.join('/')];
      return { ok: true, status: 200, body: [Buffer.alloc(size, 1)] };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  return { impl, calls };
}

test('walks folders, pages past 1000, copies files up to the cap and lists the rest', async () => {
  const f = fakeFetch();
  const client = storageClient({ base: 'https://abc.supabase.co', key: KEY }, { fetchImpl: f.impl });
  const { summary, entries } = await storageEntries(client, { maxBytes: 10 * 1003 + 500 });
  assert.deepEqual(summary.buckets.map((b) => [b.bucket, b.objects]), [['avatars', 1004], ['docs', 2]]);
  assert.equal(summary.included, 1004);
  assert.equal(summary.includedBytes, 10530);
  assert.equal(summary.skipped, 2);
  assert.equal(summary.skippedBytes, 2700);
  const listing = JSON.parse(entries[0].data.join(''));
  assert.deepEqual(listing.skipped.map((x) => x.path).sort(), ['r/2.pdf', 'team/a/b.png']);
  const one = entries.find((e) => e.name === 'storage/objects/docs/r/1.pdf');
  assert.equal((await collect(one.data)).length, 500);
});

test('Storage errors never show the key; http is refused for non-local hosts', async () => {
  const client = storageClient({ base: 'https://abc.supabase.co', key: KEY }, { fetchImpl: fakeFetch({ failList: true }).impl });
  await assert.rejects(storageEntries(client, { maxBytes: 1 }), (e) => !e.message.includes(KEY) && /401/.test(e.message));
  assert.throws(() => storageConfig({ SUPABASE_URL: 'http://abc.supabase.co', SUPABASE_SERVICE_ROLE_KEY: KEY }), /https/);
  assert.throws(() => storageConfig({ SUPABASE_URL: 'https://abc.supabase.co' }), /SUPABASE_SECRET_KEY.*SUPABASE_SERVICE_ROLE_KEY/);
  assert.equal(storageConfig({ SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: KEY }).base, 'http://127.0.0.1:54321');
});

test('a new-style secret key goes in the apikey header only; an old one in both; a publishable one is refused', async () => {
  const sent = async (key) => {
    let h;
    await storageClient({ base: 'https://abc.supabase.co', key }, { fetchImpl: async (_u, init) => ((h = init.headers), { ok: true, status: 200, json: async () => [] }) }).buckets();
    return h;
  };
  const NEW = ['sb', 'secret', 'fakefakefakefakefakefa_12345678'].join('_');
  assert.deepEqual(await sent(NEW), { apikey: NEW });
  assert.deepEqual(await sent(KEY), { apikey: KEY, Authorization: `Bearer ${KEY}` });
  await assert.rejects(sent(NEW.replace('secret', 'publishable')), /publishable key/);
  const url = { SUPABASE_URL: 'https://abc.supabase.co' };
  assert.equal(storageConfig({ ...url, SUPABASE_SECRET_KEY: NEW }).key, NEW);
  assert.equal(storageConfig({ ...url, SUPABASE_SECRET_KEY: NEW, SUPABASE_SERVICE_ROLE_KEY: KEY }).key, NEW);
  assert.equal(storageConfig({ ...url, SNAPSHOT_SUPABASE_KEY: KEY, SUPABASE_SECRET_KEY: NEW }).key, KEY);
});
