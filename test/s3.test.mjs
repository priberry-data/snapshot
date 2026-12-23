import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { s3Store, parseS3Url } from '../src/storage/s3.mjs';
import { signRequest } from '../src/sigv4.mjs';
import { backupName } from '../src/names.mjs';

const SECRET = 'fakeSecretKeyForTests0123456789abcdefABCD';
const ACCESS = 'AKIAFAKEFAKEFAKE0000';

// A small in-memory S3 that checks every request's signature and payload hash.
function fakeS3({ pageSize = 1000, refuse = false } = {}) {
  const objects = new Map();
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const c of req) parts.push(c);
    const body = Buffer.concat(parts);
    const url = new URL(req.url, 'http://x');
    const auth = req.headers.authorization || '';
    const m = /Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request,SignedHeaders=([^,]+),Signature=([0-9a-f]{64})/.exec(auth);
    const headers = {};
    for (const h of (m?.[4] || '').split(';')) if (h !== 'host' && h !== 'x-amz-date' && h !== 'x-amz-content-sha256') headers[h] = req.headers[h];
    const query = Object.fromEntries(url.searchParams.entries());
    const expect = m && signRequest({ method: req.method, host: req.headers.host, path: decodeURIComponent(url.pathname), query, headers, payloadHash: req.headers['x-amz-content-sha256'], accessKeyId: ACCESS, secretAccessKey: SECRET, region: m[3], date: new Date(req.headers['x-amz-date'].replace(/(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/, '$1-$2-$3T$4:$5:$6Z')) }).signature;
    seen.push({ method: req.method, path: url.pathname, auth });
    if (refuse || !m || m[1] !== ACCESS || m[5] !== expect) {
      res.writeHead(403);
      return res.end(`<Error><Code>SignatureDoesNotMatch</Code><Message>key ${SECRET}</Message></Error>`);
    }
    if (req.method === 'PUT' && createHash('sha256').update(body).digest('hex') !== req.headers['x-amz-content-sha256']) {
      res.writeHead(400);
      return res.end('<Error><Code>XAmzContentSHA256Mismatch</Code></Error>');
    }
    const key = decodeURIComponent(url.pathname).replace(/^\/bkt\/?/, '');
    if (req.method === 'PUT') { objects.set(key, body); res.writeHead(200); return res.end(); }
    if (req.method === 'GET' && key) {
      if (!objects.has(key)) { res.writeHead(404); return res.end('<Error><Code>NoSuchKey</Code></Error>'); }
      res.writeHead(200); return res.end(objects.get(key));
    }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204); return res.end(); }
    if (req.method === 'GET') {
      const prefix = query.prefix || '';
      const all = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = Number(query['continuation-token'] || 0);
      const page = all.slice(start, start + pageSize);
      const more = start + pageSize < all.length;
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><ListBucketResult>${page.map((k) => `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key><Size>${objects.get(k).length}</Size><LastModified>2026-12-22T00:00:00.000Z</LastModified></Contents>`).join('')}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + pageSize}</NextContinuationToken>` : ''}</ListBucketResult>`);
    }
    res.writeHead(400); res.end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, objects, seen, port: server.address().port })));
}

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
