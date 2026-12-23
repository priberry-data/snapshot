import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { createEncryptStream, createDecryptStream, generateKey, CHUNK, parseKeyText, formatKeyFile, MAGIC } from '../src/crypto.mjs';

const HEADER = 39;
const SEALED = CHUNK + 16;

async function enc(key, plain) {
  const parts = [];
  for await (const c of Readable.from([plain]).pipe(createEncryptStream(key))) parts.push(c);
  return Buffer.concat(parts);
}
async function dec(key, cipher, split = 7777) {
  const parts = [];
  const pieces = [];
  for (let i = 0; i < cipher.length; i += split) pieces.push(cipher.subarray(i, i + split));
  if (!pieces.length) pieces.push(Buffer.alloc(0));
  for await (const c of Readable.from(pieces).pipe(createDecryptStream(key))) parts.push(c);
  return Buffer.concat(parts);
}
async function decErr(key, cipher) {
  const got = [];
  try {
    const d = createDecryptStream(key);
    const r = Readable.from([cipher]).pipe(d);
    for await (const c of r) got.push(c);
  } catch (e) {
    return { e, got: Buffer.concat(got) };
  }
  return { e: null, got: Buffer.concat(got) };
}

test('round trip at every chunk edge', async () => {
  const key = generateKey();
  for (const n of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 3 * CHUNK + 5]) {
    const plain = randomBytes(n);
    const c = await enc(key, plain);
    assert.ok(c.subarray(0, 8).equals(MAGIC));
    assert.equal(c.length, HEADER + Math.max(1, Math.ceil(n / CHUNK)) * 16 + n);
    assert.ok((await dec(key, c)).equals(plain), `size ${n}`);
  }
});

test('the ciphertext does not contain the plaintext and two runs differ', async () => {
  const key = generateKey();
  const plain = Buffer.from('COPY public.orders (id) FROM stdin;\n123\n'.repeat(50));
  const a = await enc(key, plain);
  const b = await enc(key, plain);
  assert.ok(!a.includes(Buffer.from('orders')));
  assert.ok(!a.equals(b));
});

test('a wrong key fails cleanly before any plaintext, with a plain message', async () => {
  const c = await enc(generateKey(), Buffer.from('secret rows'));
  const { e, got } = await decErr(generateKey(), c);
  assert.equal(e?.code, 'wrong-key');
  assert.match(e.message, /different key/);
  assert.equal(got.length, 0);
});

test('a flipped byte in any chunk, header field or tag is detected', async () => {
  const key = generateKey();
  const c = await enc(key, randomBytes(2 * CHUNK + 100));
  for (const pos of [20 /* salt */, 35 /* nonce prefix */, HEADER + 5, HEADER + SEALED + 9, c.length - 1]) {
    const t = Buffer.from(c);
    t[pos] ^= 0x01;
    const { e } = await decErr(key, t);
    assert.equal(e?.code, 'tampered', `byte ${pos}`);
  }
});

test('truncation at a chunk boundary, mid-chunk, and to the header is detected', async () => {
  const key = generateKey();
  const c = await enc(key, randomBytes(3 * CHUNK + 10));
  for (const len of [HEADER + SEALED, HEADER + 2 * SEALED, HEADER + SEALED + 100, HEADER]) {
    const { e } = await decErr(key, c.subarray(0, len));
    assert.equal(e?.code, 'tampered', `length ${len}`);
  }
  const { e } = await decErr(key, c.subarray(0, 20));
  assert.equal(e?.code, 'truncated');
});

test('swapping two chunks or appending data is detected', async () => {
  const key = generateKey();
  const c = await enc(key, randomBytes(3 * CHUNK + 10));
  const a = c.subarray(HEADER, HEADER + SEALED);
  const b = c.subarray(HEADER + SEALED, HEADER + 2 * SEALED);
  const swapped = Buffer.concat([c.subarray(0, HEADER), b, a, c.subarray(HEADER + 2 * SEALED)]);
  assert.equal((await decErr(key, swapped)).e?.code, 'tampered');
  assert.equal((await decErr(key, Buffer.concat([c, Buffer.from('x')]))).e?.code, 'tampered');
});

test('a file that is not a backup is named as such', async () => {
  const { e } = await decErr(generateKey(), Buffer.from('PK\u0003\u0004 this is a zip file, not a backup at all......'));
  assert.equal(e?.code, 'not-a-backup');
});

test('key files: written format parses; junk is refused', () => {
  const k = generateKey();
  assert.ok(parseKeyText(formatKeyFile(k)).equals(k));
  assert.ok(parseKeyText(k.toString('base64')).equals(k));
  assert.throws(() => parseKeyText('hello'), /not a Snapshot key/);
});
