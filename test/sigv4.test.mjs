// The worked examples from https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signRequest, sha256Hex, uriEncode } from '../src/sigv4.mjs';

const base = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', date: new Date('2013-05-24T00:00:00Z'), host: 'examplebucket.s3.amazonaws.com' };

test('GET object', () => {
  assert.equal(signRequest({ ...base, method: 'GET', path: '/test.txt', headers: { Range: 'bytes=0-9' } }).signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});
test('PUT object', () => {
  assert.equal(signRequest({ ...base, method: 'PUT', path: '/test$file.text', headers: { Date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, payloadHash: sha256Hex('Welcome to Amazon S3.') }).signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});
test('GET bucket lifecycle', () => {
  assert.equal(signRequest({ ...base, method: 'GET', path: '/', query: { lifecycle: '' } }).signature, 'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543');
});
test('GET bucket (list objects)', () => {
  assert.equal(signRequest({ ...base, method: 'GET', path: '/', query: { 'max-keys': '2', prefix: 'J' } }).signature, '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});
test('URI encoding', () => {
  assert.equal(uriEncode('a b/c~d*', false), 'a%20b/c~d%2A');
  assert.equal(uriEncode('é'), '%C3%A9');
});
