// Supabase Storage (bucket files). Supabase's own database backups hold only the file list, not the files
// (https://supabase.com/docs/guides/platform/backups), so Snapshot can copy the files too, up to a size cap.
// Read-only: it lists and downloads, nothing else. Needs SUPABASE_URL and a secret key in the environment:
// SUPABASE_SECRET_KEY (sb_secret_…) or the older SUPABASE_SERVICE_ROLE_KEY. SNAPSHOT_SUPABASE_KEY wins over both.
import { registerSecret, redact, SnapshotError } from './redact.mjs';

export function storageConfig(env = process.env) {
  const url = env.SUPABASE_URL;
  const key = env.SNAPSHOT_SUPABASE_KEY || env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
  registerSecret(key);
  if (!url || !key) {
    throw new SnapshotError('--with-storage needs SUPABASE_URL and SUPABASE_SECRET_KEY (or the older SUPABASE_SERVICE_ROLE_KEY) in the environment.', { code: 'no-storage-creds', exitCode: 2 });
  }
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new SnapshotError('SUPABASE_URL is not a URL.', { code: 'bad-storage-url', exitCode: 2 });
  }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) {
    throw new SnapshotError('SUPABASE_URL must be https:// (plain http only for localhost).', { code: 'bad-storage-url', exitCode: 2 });
  }
  return { base: u.origin, key };
}

const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

export function storageClient({ base, key }, { fetchImpl = globalThis.fetch } = {}) {
  // The newer sb_ keys aren't JWTs: they go in the apikey header only (supabase.com/docs/guides/api/api-keys).
  const headers = { apikey: key, ...(!key.startsWith('sb_') && { Authorization: `Bearer ${key}` }) };
  if (key.startsWith('sb_publishable_')) throw new SnapshotError('That is a publishable key: with it, Storage lists only what visitors may see, so files would be missing from the backup. Use a secret key (sb_secret_...).', { code: 'bad-storage-key', exitCode: 2 });
  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${base}/storage/v1/${path}`, {
        method,
        headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
      });
    } catch (e) {
      throw new SnapshotError(`Could not reach Supabase Storage: ${redact(e.message)}`, { code: 'storage-network' });
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new SnapshotError(`Supabase Storage answered ${res.status} for ${method} ${path.split('/').slice(0, 2).join('/')}: ${redact(t.slice(0, 200))}`, { code: 'storage-refused' });
    }
    return res;
  }
  return {
    async buckets() {
      return (await call('GET', 'bucket')).json();
    },
    // Walks folders. Returns [{ path, size, mimetype, updated_at }].
    async listAll(bucket, { maxObjects = 200000 } = {}) {
      const out = [];
      const queue = [''];
      while (queue.length) {
        const prefix = queue.shift();
        for (let offset = 0; ; offset += 1000) {
          const page = await (await call('POST', `object/list/${encodeURIComponent(bucket)}`, { prefix, limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } })).json();
          for (const o of page) {
            const path = prefix ? `${prefix}/${o.name}` : o.name;
            if (o.id == null) queue.push(path);
            else out.push({ path, size: Number(o.metadata?.size ?? 0), mimetype: o.metadata?.mimetype ?? null, updated_at: o.updated_at ?? null });
            if (out.length >= maxObjects) return out;
          }
          if (page.length < 1000) break;
        }
      }
      return out;
    },
    async download(bucket, path) {
      const res = await call('GET', `object/authenticated/${encodeURIComponent(bucket)}/${encPath(path)}`);
      return res.body;
    },
  };
}

// Archive entries for the storage part of a backup: a listing, then each file until the cap is reached.
export async function storageEntries(client, { maxBytes, buckets: onlyBuckets } = {}) {
  const buckets = (await client.buckets()).filter((b) => !onlyBuckets || onlyBuckets.includes(b.name || b.id));
  const listing = [];
  for (const b of buckets) {
    const name = b.name || b.id;
    const objects = await client.listAll(name);
    listing.push({ bucket: name, public: !!b.public, objects });
  }
  let used = 0;
  const included = [];
  const skipped = [];
  for (const b of listing) {
    for (const o of b.objects) {
      if (used + o.size <= maxBytes) {
        used += o.size;
        included.push({ bucket: b.bucket, ...o });
      } else skipped.push({ bucket: b.bucket, path: o.path, size: o.size });
    }
  }
  const summary = {
    buckets: listing.map((b) => ({ bucket: b.bucket, public: b.public, objects: b.objects.length, bytes: b.objects.reduce((s, o) => s + o.size, 0) })),
    included: included.length,
    includedBytes: used,
    skipped: skipped.length,
    skippedBytes: skipped.reduce((s, o) => s + o.size, 0),
    capBytes: maxBytes,
  };
  const entries = [
    { name: 'storage/listing.json', meta: { type: 'storage-listing' }, data: [JSON.stringify({ listing, skipped }, null, 1)] },
    ...included.map((o) => ({
      name: `storage/objects/${o.bucket}/${o.path}`,
      meta: { type: 'storage-object', bucket: o.bucket, path: o.path, size: o.size, mimetype: o.mimetype },
      data: { [Symbol.asyncIterator]: async function* () { const body = await client.download(o.bucket, o.path); if (body) for await (const c of body) yield Buffer.from(c); } },
    })),
  ];
  return { summary, entries };
}
