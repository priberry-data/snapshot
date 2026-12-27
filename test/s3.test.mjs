import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { s3Store, parseS3Url } from '../src/storage/s3.mjs';
import { fakeS3, ACCESS, SECRET } from './fakes/s3.mjs';
import { backupName } from '../src/names.mjs';

const envFor = (port, extra = {}) => ({ AWS_ACCESS_KEY_ID: ACCESS, AWS_SECRET_ACCESS_KEY: SECRET, SNAPSHOT_S3_ENDPOINT: `http://127.0.0.1:${port}`, SNAPSHOT_S3_REGION: 'auto', ...extra });

test('put, list (with pages), get and delete against a signature-checking fake S3', async () => {
  const s3 = await fakeS3({ pageSize: 2 });
  try {
    const store = s3Store('s3://bkt/app/daily', { env: envFor(s3.port) });
    const names = [0, 1, 2].map((i) => backupName(new Date(Date.UTC(2026, 11, 20 + i)), `00000${i}`));
    for (const n of names) assert.equal((await store.put(n, Readable.from([Buffer.from(`data ${n}`)]))).size, `data ${n}`.length);
    s3.objects.set('app/daily/notes.txt', Buffer.from('not ours'));
    const listed = await store.list();
    assert.deepEqual(listed.map((b) => b.name).sort(), names);
    const parts = [];
    for await (const c of await store.get(names[1])) parts.push(c);
    assert.equal(Buffer.concat(parts).toString(), `data ${names[1]}`);
    await store.remove(names[0]);
    assert.equal(s3.objects.has(`app/daily/${names[0]}`), false);
    await assert.rejects(store.get(backupName(new Date(), 'ffffff')), { code: 'not-found' });
    await assert.rejects(store.remove('notes.txt'), { code: 'bad-name' });
  } finally {
    s3.server.close();
  }
});

test('a refusal names the S3 error code and never the secret key', async () => {
  const s3 = await fakeS3({ refuse: true });
  try {
    const store = s3Store('s3://bkt', { env: envFor(s3.port) });
    await assert.rejects(store.list(), (e) => {
      assert.match(e.message, /SignatureDoesNotMatch/);
      assert.ok(!e.message.includes(SECRET) && !(e.hint || '').includes(SECRET));
      return true;
    });
  } finally {
    s3.server.close();
  }
});

test('missing credentials and plain-http endpoints are refused', async () => {
  await assert.rejects(s3Store('s3://bkt', { env: { SNAPSHOT_S3_ENDPOINT: 'https://x.r2.cloudflarestorage.com' } }).list(), { code: 'no-s3-creds' });
  assert.throws(() => s3Store('s3://bkt', { env: envFor(1, { SNAPSHOT_S3_ENDPOINT: 'http://example.com' }) }), /https/);
  assert.deepEqual(parseS3Url('s3://my-bucket/a/b/'), { bucket: 'my-bucket', prefix: 'a/b/' });
  assert.throws(() => parseS3Url('s3://'), /s3:\/\/bucket/);
});

test('missing or refused keys are reported before anything is dumped, and only once', async () => {
  await assert.rejects(s3Store('s3://bkt', { env: { SNAPSHOT_S3_ENDPOINT: 'https://x.r2.cloudflarestorage.com' } }).ready({ list: false }), { code: 'no-s3-creds' });
  const s3 = await fakeS3({ refuse: true });
  const stray = [];
  const hold = (e) => stray.push(e);
  process.on('uncaughtException', hold);
  try {
    await assert.rejects(s3Store('s3://bkt', { env: envFor(s3.port) }).ready(), { code: 's3-refused' });
    const none = s3Store('s3://bkt', { env: { SNAPSHOT_S3_ENDPOINT: `http://127.0.0.1:${s3.port}` } });
    await assert.rejects(none.put(backupName(new Date(), 'abcdef'), Readable.from([Buffer.from('x')])), { code: 'no-s3-creds' });
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(stray, []);
  } finally { process.off('uncaughtException', hold); s3.server.close(); }
});
