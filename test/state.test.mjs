import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { testStatus, saveRecord, loadRecords, recordKey, forgetRecord } from '../src/state.mjs';
import { tmp, rm } from './helpers.mjs';

test('a backup without a record is "not tested", never good', () => {
  assert.equal(testStatus(undefined, { sha256: 'a' }).status, 'not tested');
  assert.equal(testStatus(null, { size: 10 }).status, 'not tested');
  assert.equal(testStatus({ result: 'pass' }, { size: 10 }).status, 'not tested'); // no hash recorded
  assert.equal(testStatus({ sha256: 'a', size: 1, result: 'pass' }, {}).status, 'not tested'); // nothing to compare
});

test('a passed record counts only for the same bytes', () => {
  const rec = { sha256: 'aa', size: 10, result: 'pass', at: '2026-12-22T00:00:00Z' };
  assert.equal(testStatus(rec, { sha256: 'aa' }).status, 'passed');
  assert.equal(testStatus(rec, { sha256: 'bb' }).status, 'not tested');
  assert.equal(testStatus(rec, { size: 10 }).status, 'passed');
  assert.equal(testStatus(rec, { size: 11 }).status, 'not tested');
  assert.equal(testStatus({ ...rec, result: 'fail' }, { sha256: 'aa' }).status, 'failed');
});

test('records are stored per destination and can be forgotten', () => {
  const d = tmp('state');
  const env = { SNAPSHOT_STATE_DIR: join(d, 's') };
  saveRecord('/a', 'n1', { sha256: 'x', size: 1, result: 'pass' }, env);
  saveRecord('/b', 'n1', { sha256: 'y', size: 1, result: 'fail' }, env);
  const r = loadRecords(env);
  assert.equal(r[recordKey('/a', 'n1')].result, 'pass');
  assert.equal(r[recordKey('/b', 'n1')].result, 'fail');
  forgetRecord('/a', 'n1', env);
  assert.equal(loadRecords(env)[recordKey('/a', 'n1')], undefined);
  rm(d);
});
