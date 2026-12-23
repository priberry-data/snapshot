// The backup envelope. Standard parts only:
//   - AES-256-GCM (Node's crypto, OpenSSL underneath) as the AEAD.
//   - HKDF-SHA256 to derive a fresh key per backup from the owner's key and a random salt,
//     so two backups never share a (key, nonce) pair even if the random nonce prefix repeats.
//   - The STREAM construction (Hoang, Reyhanitabar, Rogaway, Vizar, "Online Authenticated-Encryption
//     and its Nonce-Reuse Misuse-Resistance", CRYPTO 2015), as used by age and Tink: the plaintext is cut
//     into 64 KiB chunks, chunk i is sealed with nonce = prefix(7) || i (4, big-endian) || last (1),
//     and the header is the associated data of every chunk. Reordering, dropping, swapping or
//     truncating chunks (also at a chunk boundary) fails authentication.
//
// File layout:
//   "PBSNAP1\n" (8) | key id (8) | salt (16) | nonce prefix (7) | sealed chunks (each <= 64 KiB + 16-byte tag)
//
// The key id is the first 8 bytes of SHA-256("priberry-snapshot key id v1" || key). It reveals nothing
// useful about the key and lets a wrong key fail with a plain message before any decryption.
import { randomBytes, createHash, createCipheriv, createDecipheriv, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Transform } from 'node:stream';
import { readFileSync, statSync } from 'node:fs';
import { registerSecret, SnapshotError } from './redact.mjs';

export const MAGIC = Buffer.from('PBSNAP1\n', 'latin1');
export const CHUNK = 64 * 1024;
const TAG = 16;
const HEADER_LEN = 8 + 8 + 16 + 7;
const KEY_FILE_LINE = 'PRIBERRY-SNAPSHOT-KEY-1';

export function generateKey() {
  return randomBytes(32);
}

export function formatKeyFile(key) {
  return `${KEY_FILE_LINE}\n${key.toString('base64')}\n`;
}

export function parseKeyText(text) {
  const lines = String(text).trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const b64 = lines[0] === KEY_FILE_LINE ? lines[1] : lines.length === 1 ? lines[0] : null;
  if (!b64 || !/^[A-Za-z0-9+/]{43}=$/.test(b64)) {
    throw new SnapshotError('The key is not a Snapshot key (expected the file made by `snapshot keygen`).', { code: 'bad-key' });
  }
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new SnapshotError('The key is not 32 bytes.', { code: 'bad-key' });
  registerSecret(key);
  registerSecret(b64);
  return key;
}

// Key sources, in order: --key-file, SNAPSHOT_KEY_FILE, SNAPSHOT_KEY (the key itself, for CI secrets).
export function loadKey({ keyFile, env = process.env } = {}) {
  const path = keyFile || env.SNAPSHOT_KEY_FILE;
  if (path) {
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      throw new SnapshotError(`Could not read the key file (${e.code || 'error'}).`, { code: 'no-key' });
    }
    const key = parseKeyText(text);
    key.openToOthers = keyFileIsOpen(path);
    return key;
  }
  if (env.SNAPSHOT_KEY) return parseKeyText(env.SNAPSHOT_KEY);
  throw new SnapshotError('No key. Make one with `snapshot keygen --out <file>`, keep a copy somewhere other than the backups, and pass --key-file <file> or set SNAPSHOT_KEY_FILE.', { code: 'no-key', exitCode: 2 });
}

export function keyFileIsOpen(path) {
  if (process.platform === 'win32') return false;
  try {
    return (statSync(path).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

export function keyId(key) {
  return createHash('sha256').update('priberry-snapshot key id v1').update(key).digest().subarray(0, 8);
}

function fileKey(key, salt) {
  return Buffer.from(hkdfSync('sha256', key, salt, Buffer.from('priberry-snapshot v1 payload'), 32));
}

function nonce(prefix, counter, last) {
  if (counter > 0xffffffff) throw new SnapshotError('Backup too large for one envelope.', { code: 'too-large' });
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(counter, 7);
  n[11] = last ? 1 : 0;
  return n;
}

function seal(k, prefix, counter, last, aad, plain) {
  const c = createCipheriv('aes-256-gcm', k, nonce(prefix, counter, last));
  c.setAAD(aad);
  const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  return out;
}

function open(k, prefix, counter, last, aad, sealed) {
  if (sealed.length < TAG) return null;
  const d = createDecipheriv('aes-256-gcm', k, nonce(prefix, counter, last));
  d.setAAD(aad);
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  try {
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
  } catch {
    return null;
  }
}

export function createEncryptStream(key) {
  const salt = randomBytes(16);
  const prefix = randomBytes(7);
  const header = Buffer.concat([MAGIC, keyId(key), salt, prefix]);
  const k = fileKey(key, salt);
  let counter = 0;
  let buf = Buffer.alloc(0);
  let headerSent = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        if (!headerSent) {
          this.push(header);
          headerSent = true;
        }
        buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
        // Keep at least one byte back so the final chunk is known only at flush.
        while (buf.length > CHUNK) {
          this.push(seal(k, prefix, counter++, false, header, buf.subarray(0, CHUNK)));
          buf = buf.subarray(CHUNK);
        }
        cb();
      } catch (e) {
        cb(e);
      }
    },
    flush(cb) {
      try {
        if (!headerSent) this.push(header);
        this.push(seal(k, prefix, counter++, true, header, buf));
        buf = Buffer.alloc(0);
        cb();
      } catch (e) {
        cb(e);
      }
    },
  });
}

export function readHeaderInfo(headerBytes) {
  if (headerBytes.length < HEADER_LEN || !headerBytes.subarray(0, 8).equals(MAGIC)) return null;
  return { keyId: headerBytes.subarray(8, 16), salt: headerBytes.subarray(16, 32), prefix: headerBytes.subarray(32, 39) };
}

const damaged = () =>
  new SnapshotError('This backup was changed or damaged after it was written (the encryption check failed). Do not trust its contents.', { code: 'tampered' });

export function createDecryptStream(key) {
  let header = null;
  let k = null;
  let prefix = null;
  let counter = 0;
  let buf = Buffer.alloc(0);
  const want = keyId(key);
  return new Transform({
    transform(chunk, _enc, cb) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
      if (!header) {
        if (buf.length < HEADER_LEN) return cb();
        const h = buf.subarray(0, HEADER_LEN);
        const info = readHeaderInfo(h);
        if (!info) return cb(new SnapshotError('This file is not a Snapshot backup.', { code: 'not-a-backup' }));
        if (!timingSafeEqual(info.keyId, want)) {
          return cb(new SnapshotError('This backup was made with a different key. Use the key file that was used for the backup.', { code: 'wrong-key' }));
        }
        header = Buffer.from(h);
        prefix = Buffer.from(info.prefix);
        k = fileKey(key, info.salt);
        buf = buf.subarray(HEADER_LEN);
      }
      // A full chunk followed by at least one more byte can't be the last chunk.
      while (buf.length > CHUNK + TAG) {
        const plain = open(k, prefix, counter++, false, header, buf.subarray(0, CHUNK + TAG));
        if (!plain) return cb(damaged());
        this.push(plain);
        buf = buf.subarray(CHUNK + TAG);
      }
      cb();
    },
    flush(cb) {
      if (!header) {
        const n = Math.min(8, buf.length);
        const looksLikeOurs = buf.subarray(0, n).equals(MAGIC.subarray(0, n));
        return cb(looksLikeOurs
          ? new SnapshotError('This backup is cut short (no complete header).', { code: 'truncated' })
          : new SnapshotError('This file is not a Snapshot backup.', { code: 'not-a-backup' }));
      }
      const plain = open(k, prefix, counter++, true, header, buf);
      if (!plain) return cb(damaged());
      this.push(plain);
      cb();
    },
  });
}
