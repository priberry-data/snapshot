import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redact, redactDeep, registerSecret, SnapshotError } from '../src/redact.mjs';
import { parseConnectionString } from '../src/pgconn.mjs';

test('a registered connection string and its password are removed in every spelling', () => {
  const url = 'postgresql://postgres.abcd:p%40ss%2Fw0rd!x@aws-0-eu-west-1.pooler.supabase.com:5432/postgres';
  parseConnectionString(url);
  const text = `failed for ${url}; password p@ss/w0rd!x; encoded p%40ss%2Fw0rd!x`;
  const out = redact(text);
  assert.ok(!out.includes('p@ss/w0rd!x'), out);
  assert.ok(!out.includes('p%40ss%2Fw0rd!x'), out);
  assert.ok(!out.includes(url), out);
});

test('connection strings nobody registered are still redacted by pattern', () => {
  const out = redact('could not connect to postgres://alice:hunter2hunter2@db.example.com:5432/app');
  assert.equal(out, 'could not connect to postgres://alice:[redacted]@db.example.com:5432/app');
  assert.match(redact('host=x password=sw0rdfish user=y'), /password=\[redacted\]/);
  assert.ok(!redact("password='with space'").includes('with space'));
});

test('JWTs, Supabase secret keys, AWS key ids and signatures are redacted', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJlc2lnbmF0dXJl';
  assert.ok(!redact(`key ${jwt}`).includes(jwt));
  assert.ok(!redact('sb_secret_abcdefghijklmnop').includes('abcdefghijklmnop'));
  assert.ok(!redact('AKIAIOSFODNN7EXAMPLE').includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!redact('Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41').includes('f0e8bdb8'));
});

test('binary keys are redacted as hex and base64', () => {
  const key = Buffer.from('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', 'hex');
  registerSecret(key);
  assert.ok(!redact(`k=${key.toString('hex')}`).includes(key.toString('hex')));
  assert.ok(!redact(`k=${key.toString('base64')}`).includes(key.toString('base64')));
});

test('redactDeep cleans nested JSON and SnapshotError cleans its own message', () => {
  registerSecret('deep-secret-value');
  assert.deepEqual(redactDeep({ a: ['x deep-secret-value'], b: { c: 'deep-secret-value' } }), { a: ['x [redacted]'], b: { c: '[redacted]' } });
  const e = new SnapshotError('oops deep-secret-value', { hint: 'try deep-secret-value' });
  assert.ok(!e.message.includes('deep-secret-value'));
  assert.ok(!e.hint.includes('deep-secret-value'));
});
