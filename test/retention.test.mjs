import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRetention, weekKey } from '../src/retention.mjs';
import { backupName } from '../src/names.mjs';

const at = (iso, sfx = '000000') => backupName(new Date(iso), sfx);
const days = (start, n, hour = 3) => Array.from({ length: n }, (_, i) => at(new Date(Date.parse(start) + i * 86400000 + hour * 3600000).toISOString()));

test('ISO weeks at year edges', () => {
  assert.equal(weekKey(new Date('2026-12-31T12:00:00Z')), '2026-W53'); // Thursday
  assert.equal(weekKey(new Date('2027-01-01T12:00:00Z')), '2026-W53'); // Friday, same ISO week
  assert.equal(weekKey(new Date('2027-01-04T00:00:00Z')), '2027-W01'); // Monday
  assert.equal(weekKey(new Date('2024-12-30T00:00:00Z')), '2025-W01');
  assert.equal(weekKey(new Date('2026-12-27T23:59:59Z')), '2026-W52'); // Sunday ends W52
});

test('90 daily backups, keep 7 daily / 4 weekly / 3 monthly', () => {
  const names = days('2026-09-24T00:00:00Z', 90); // 24 Sep .. 22 Dec 2026, 03:00 UTC
  const plan = planRetention(names, { daily: 7, weekly: 4, monthly: 3 });
  const keptDays = plan.keep.map((n) => n.slice(9, 17)).sort();
  // Daily: 16..22 Dec. Weekly (newest of each ISO week): W52 = 22 Dec (Tue), W51 = 20 Dec (Sun), W50 = 13 Dec, W49 = 6 Dec.
  // Monthly (newest of month): Dec = 22 Dec, Nov = 30 Nov, Oct = 31 Oct.
  assert.deepEqual(keptDays, ['20261031', '20261130', '20261206', '20261213', '20261216', '20261217', '20261218', '20261219', '20261220', '20261221', '20261222']);
  assert.equal(plan.keep.length + plan.remove.length, 90);
});

test('several backups in one day: only the newest of the day counts for that day', () => {
  const names = [at('2026-12-22T01:00:00Z', 'aaaaaa'), at('2026-12-22T13:00:00Z', 'bbbbbb'), at('2026-12-21T13:00:00Z', 'cccccc')];
  const plan = planRetention(names, { daily: 1, weekly: 0, monthly: 0 });
  assert.deepEqual(plan.keep, [at('2026-12-22T13:00:00Z', 'bbbbbb')]);
  assert.equal(plan.remove.length, 2);
});

test('a gap in backups does not push older copies out early (periods with a backup count)', () => {
  const names = [at('2026-12-22T03:00:00Z'), at('2026-12-01T03:00:00Z'), at('2026-11-30T03:00:00Z')];
  const plan = planRetention(names, { daily: 3, weekly: 0, monthly: 0 });
  assert.equal(plan.keep.length, 3);
});

test('the newest backup and the newest restore-tested backup are always kept', () => {
  const names = days('2026-10-01T00:00:00Z', 60);
  const tested = names[5];
  const plan = planRetention(names, { daily: 0, weekly: 0, monthly: 1, protect: [tested] });
  assert.ok(plan.keep.includes(names.at(-1)));
  assert.ok(plan.keep.includes(tested));
  assert.ok(plan.reasons[tested].includes('newest restore-tested'));
});

test('two backups in the same second sort by time, not by their random suffix', () => {
  const older = at('2026-12-22T03:00:00.100Z', 'ffffff');
  const newer = at('2026-12-22T03:00:00.900Z', '000000');
  assert.deepEqual(planRetention([older, newer], { daily: 1, weekly: 0, monthly: 0 }).keep, [newer]);
  // Names from before milliseconds were added are still read.
  assert.equal(planRetention(['snapshot-20261221T030000Z-abcdef.pbsnap', newer], { daily: 2 }).keep.length, 2);
});

test('all keep counts zero keeps everything; foreign file names are never touched', () => {
  const names = [...days('2026-12-01T00:00:00Z', 5), 'notes.txt', 'snapshot-bad.pbsnap'];
  const plan = planRetention(names, { daily: 0, weekly: 0, monthly: 0 });
  assert.equal(plan.remove.length, 0);
  assert.equal(plan.keep.length, 5);
  const plan2 = planRetention(names, { daily: 1, weekly: 0, monthly: 0 });
  assert.ok(!plan2.remove.includes('notes.txt'));
});
