// The plaintext inside the envelope: a simple streaming container, so pg_dump's output can go straight
// from the child process into the cipher without ever touching disk (tar needs each file's size up front).
//
//   "PBARC1\n"
//   entry: 0x01 | u32 name length | name (utf8) | u32 meta length | meta (JSON) | frames | u32 0
//   frame: u32 length | bytes
//   end:   0x00
//
// It is authenticated by the envelope, so the reader trusts lengths only up to sane caps.
import { SnapshotError } from './redact.mjs';

const MAGIC = Buffer.from('PBARC1\n', 'latin1');
const MAX_NAME = 4096;
const MAX_META = 4 * 1024 * 1024;
const MAX_FRAME = 16 * 1024 * 1024;

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

// entries: (async) iterable of { name, meta, data } where data is an (async) iterable of Buffers/strings.
export async function* writeArchive(entries) {
  yield MAGIC;
  for await (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const meta = Buffer.from(JSON.stringify(e.meta ?? {}), 'utf8');
    yield Buffer.concat([Buffer.from([1]), u32(name.length), name, u32(meta.length), meta]);
    if (e.data) {
      for await (let chunk of e.data) {
        if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
        if (!chunk.length) continue;
        for (let i = 0; i < chunk.length; i += MAX_FRAME) {
          const part = chunk.subarray(i, i + MAX_FRAME);
          yield Buffer.concat([u32(part.length), part]);
        }
      }
    }
    yield u32(0);
    // Lets the producer finish its bookkeeping (row counts, sizes) after the data is written.
    if (typeof e.after === 'function') {
      const extra = await e.after();
      if (extra) yield* writeArchiveEntriesOnly(extra);
    }
  }
  yield Buffer.from([0]);
}

async function* writeArchiveEntriesOnly(entries) {
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const meta = Buffer.from(JSON.stringify(e.meta ?? {}), 'utf8');
    yield Buffer.concat([Buffer.from([1]), u32(name.length), name, u32(meta.length), meta]);
    if (e.data) {
      for (let chunk of e.data) {
        if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
        if (chunk.length) yield Buffer.concat([u32(chunk.length), chunk]);
      }
    }
    yield u32(0);
  }
}

class ByteReader {
  constructor(source) {
    this.it = source[Symbol.asyncIterator] ? source[Symbol.asyncIterator]() : source[Symbol.iterator]();
    this.buf = Buffer.alloc(0);
    this.done = false;
  }
  async fill(n) {
    while (this.buf.length < n && !this.done) {
      const { value, done } = await this.it.next();
      if (done) this.done = true;
      else this.buf = this.buf.length ? Buffer.concat([this.buf, value]) : Buffer.from(value);
    }
  }
  async read(n) {
    await this.fill(n);
    if (this.buf.length < n) throw new SnapshotError('The backup ends in the middle of its contents.', { code: 'truncated' });
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
}

const bad = (what) => new SnapshotError(`The backup's contents are not in the expected format (${what}).`, { code: 'bad-archive' });

// Yields { name, meta, data } where data is an async iterable that must be consumed (or is drained) before the next entry.
export async function* readArchive(source) {
  const r = new ByteReader(source);
  const magic = await r.read(MAGIC.length);
  if (!magic.equals(MAGIC)) throw bad('header');
  for (;;) {
    const type = (await r.read(1))[0];
    if (type === 0) return;
    if (type !== 1) throw bad('entry type');
    const nl = (await r.read(4)).readUInt32BE();
    if (nl > MAX_NAME) throw bad('name length');
    const name = (await r.read(nl)).toString('utf8');
    const ml = (await r.read(4)).readUInt32BE();
    if (ml > MAX_META) throw bad('meta length');
    let meta;
    try {
      meta = JSON.parse((await r.read(ml)).toString('utf8'));
    } catch {
      throw bad('meta');
    }
    let finished = false;
    const data = {
      async *[Symbol.asyncIterator]() {
        while (!finished) {
          const len = (await r.read(4)).readUInt32BE();
          if (len === 0) {
            finished = true;
            return;
          }
          if (len > MAX_FRAME) throw bad('frame length');
          yield Buffer.from(await r.read(len));
        }
      },
    };
    yield { name, meta, data };
    if (!finished) for await (const _ of data); // drain what the consumer skipped
  }
}

export async function collect(iterable) {
  const parts = [];
  for await (const c of iterable) parts.push(c);
  return Buffer.concat(parts);
}
