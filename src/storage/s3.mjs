// S3-compatible storage: AWS S3, Cloudflare R2, Backblaze B2 (and MinIO). Credentials come only from the
// environment: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, optional AWS_SESSION_TOKEN.
// Endpoint and region: SNAPSHOT_S3_ENDPOINT (R2: https://<account>.r2.cloudflarestorage.com,
// B2: https://s3.<region>.backblazeb2.com), SNAPSHOT_S3_REGION (R2: auto). No endpoint means AWS.
//
// Uploads are one signed PUT of the encrypted file (up to 5 GB, S3's single-request limit).
import http from 'node:http';
import https from 'node:https';
import { createReadStream, createWriteStream, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { join } from 'node:path';
import { signRequest, EMPTY_SHA256, uriEncode, canonicalQuery } from '../sigv4.mjs';
import { registerSecret, redact, SnapshotError } from '../redact.mjs';
import { isBackupName } from '../names.mjs';
import { privateTempDir, removeTempDir } from '../tempdir.mjs';

const MAX_PUT = 5 * 1024 * 1024 * 1024;

export function parseS3Url(url) {
  const m = /^s3:\/\/([a-z0-9][a-z0-9.\-_]{1,62})(?:\/(.*))?$/i.exec(url);
  if (!m) throw new SnapshotError('An S3 destination looks like s3://bucket or s3://bucket/folder.', { code: 'bad-dest', exitCode: 2 });
  let prefix = (m[2] || '').replace(/^\/+|\/+$/g, '');
  if (prefix) prefix += '/';
  return { bucket: m[1], prefix };
}

export function s3Store(url, { env = process.env, transport } = {}) {
  const { bucket, prefix } = parseS3Url(url);
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
  const sessionToken = env.AWS_SESSION_TOKEN;
  for (const s of [accessKeyId, secretAccessKey, sessionToken]) registerSecret(s);
  const endpointRaw = env.SNAPSHOT_S3_ENDPOINT;
  const region = env.SNAPSHOT_S3_REGION || env.AWS_REGION || env.AWS_DEFAULT_REGION || (endpointRaw ? 'auto' : 'us-east-1');
  let base;
  let pathStyle;
  if (endpointRaw) {
    try {
      base = new URL(endpointRaw);
    } catch {
      throw new SnapshotError('SNAPSHOT_S3_ENDPOINT is not a URL.', { code: 'bad-dest', exitCode: 2 });
    }
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(base.hostname))) {
      throw new SnapshotError('SNAPSHOT_S3_ENDPOINT must be https:// (plain http only for localhost).', { code: 'bad-dest', exitCode: 2 });
    }
    pathStyle = env.SNAPSHOT_S3_PATH_STYLE !== '0';
  } else {
    base = new URL(`https://s3.${region}.amazonaws.com`);
    pathStyle = env.SNAPSHOT_S3_PATH_STYLE === '1' || bucket.includes('.');
  }
  const host = pathStyle ? base.host : `${bucket}.${base.host}`;
  const keyPath = (key) => (pathStyle ? `/${bucket}/${key}` : `/${key}`);

  function need() {
    if (!accessKeyId || !secretAccessKey) {
      throw new SnapshotError('No S3 credentials. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (for R2 and B2 too, with their own keys).', { code: 'no-s3-creds', exitCode: 2 });
    }
  }

  const send = transport || ((opts, body) => new Promise((resolve, reject) => {
    const mod = base.protocol === 'http:' ? http : https;
    const req = mod.request({ protocol: base.protocol, hostname: base.hostname, port: base.port || undefined, servername: base.hostname, ...opts, headers: { ...opts.headers, host } }, (res) => resolve(res));
    req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error('timed out')));
    req.on('error', (e) => reject(new SnapshotError(`Could not reach the storage service: ${redact(e.message)}`, { code: 's3-network' })));
    if (body && typeof body.pipe === 'function') body.pipe(req);
    else req.end(body);
  }));

  async function request(method, key, { query = {}, headers = {}, body, payloadHash = EMPTY_SHA256 } = {}) {
    need();
    const path = key == null ? (pathStyle ? `/${bucket}` : '/') : keyPath(key);
    const signed = signRequest({ method, host, path, query, headers, payloadHash, accessKeyId, secretAccessKey, sessionToken, region });
    const qs = canonicalQuery(query);
    const reqPath = `${uriEncode(path, false)}${qs ? `?${qs}` : ''}`;
    const res = await send({ method, path: reqPath, headers: signed.headers }, body);
    return res;
  }

  async function readAll(res) {
    const parts = [];
    for await (const c of res) parts.push(c);
    return Buffer.concat(parts).toString('utf8');
  }

  async function check(res, what) {
    if (res.statusCode >= 200 && res.statusCode < 300) return;
    const text = await readAll(res).catch(() => '');
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] || `HTTP ${res.statusCode}`;
    const hint = code === 'SignatureDoesNotMatch' || code === 'InvalidAccessKeyId' ? 'Check AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and SNAPSHOT_S3_REGION.' : undefined;
    throw new SnapshotError(`The storage service refused to ${what} (${code}).`, { code: 's3-refused', hint });
  }

  return {
    kind: 's3',
    where: `s3://${bucket}/${prefix}`,
    describe: () => `s3://${bucket}/${prefix}${endpointRaw ? ` at ${base.host}` : ''}`,
    // Before a long dump: are there keys, and does the storage accept them? Listing is skipped for keys that may only write.
    async ready({ list = true } = {}) {
      need();
      if (list) await this.list();
    },
    async put(name, stream) {
      if (!isBackupName(name)) throw new SnapshotError('Refusing a non-backup name.', { code: 'bad-name' });
      // The stream is already encrypted. It is staged in a private temp folder so its size and SHA-256 are known for signing.
      const dir = privateTempDir('upload');
      const file = join(dir, 'upload.pbsnap');
      const hash = createHash('sha256');
      try {
        await pipeline(stream, new Transform({ transform(c, _e, cb) { hash.update(c); cb(null, c); } }), createWriteStream(file, { mode: 0o600 }));
        const size = statSync(file).size;
        if (size > MAX_PUT) throw new SnapshotError('The encrypted backup is over 5 GB, the most one S3 upload takes. Multipart upload is not built yet.', { code: 'too-large' });
        const sha256 = hash.digest('hex');
        // If the request ends early, the staged file goes while this stream may still be opening it: its error is ours to hold.
        const body = createReadStream(file);
        const unreadable = new Promise((_, reject) => body.on('error', reject));
        unreadable.catch(() => {});
        const res = await Promise.race([unreadable, request('PUT', prefix + name, { headers: { 'content-length': String(size), 'content-type': 'application/octet-stream' }, body, payloadHash: sha256 })]);
        await check(res, 'store the backup');
        res.resume();
        return { size, sha256 };
      } finally {
        removeTempDir(dir);
      }
    },
    async get(name) {
      if (!isBackupName(name)) throw new SnapshotError('Refusing a non-backup name.', { code: 'bad-name' });
      const res = await request('GET', prefix + name);
      if (res.statusCode === 404) {
        res.resume();
        throw new SnapshotError(`Backup ${name} is not in s3://${bucket}/${prefix}.`, { code: 'not-found' });
      }
      await check(res, 'read the backup');
      return res;
    },
    async list() {
      const out = [];
      let token;
      for (let page = 0; page < 1000; page++) {
        const query = { 'list-type': '2', prefix };
        if (token) query['continuation-token'] = token;
        const res = await request('GET', null, { query });
        await check(res, 'list the backups');
        const xml = await readAll(res);
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = xmlText(/<Key>([\s\S]*?)<\/Key>/.exec(m[1])?.[1] || '');
          const name = key.slice(prefix.length);
          if (!key.startsWith(prefix) || !isBackupName(name)) continue;
          out.push({ name, size: Number(/<Size>(\d+)<\/Size>/.exec(m[1])?.[1] || 0), modified: /<LastModified>([^<]+)<\/LastModified>/.exec(m[1])?.[1] || null });
        }
        if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break;
        token = xmlText(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] || '');
        if (!token) break;
      }
      return out;
    },
    async remove(name) {
      if (!isBackupName(name)) throw new SnapshotError('Refusing a non-backup name.', { code: 'bad-name' });
      const res = await request('DELETE', prefix + name);
      await check(res, 'delete an old backup');
      res.resume();
    },
  };
}

function xmlText(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
