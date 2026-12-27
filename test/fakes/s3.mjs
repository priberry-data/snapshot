import http from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { signRequest } from '../../src/sigv4.mjs';

export const SECRET = 'fakeSecretKeyForTests0123456789abcdefABCD';
export const ACCESS = 'AKIAFAKEFAKEFAKE0000';

// A small in-memory S3 that checks every request's signature and payload hash.
export function fakeS3({ pageSize = 1000, refuse = false, port = 0 } = {}) {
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
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, objects, seen, port: server.address().port })));
}

// node test/fakes/s3.mjs <port>: the same storage as a server of its own (bucket "bkt"), for the printed GitHub file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await fakeS3({ port: Number(process.argv[2]) });
  console.log(`listening on ${s.port}`);
}
