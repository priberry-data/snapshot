import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DumpRowCounter, parseQualifiedName, compareManifests, rowCountSql, catalogSql } from '../src/catalog.mjs';
import { here } from './helpers.mjs';

const dump = readFileSync(join(here, 'fakes', 'sample-dump.sql'));
const catalog = JSON.parse(readFileSync(join(here, 'fakes', 'sample-catalog.json'), 'utf8'));

test('row counts come from the dump itself, across chunk splits', () => {
  for (const size of [3, 17, 4096]) {
    const c = new DumpRowCounter();
    for (let i = 0; i < dump.length; i += size) c.push(dump.subarray(i, i + size));
    assert.deepEqual(c.end(), { 'public.orders': 3, 'My Schema.Line "Items"': 2, 'public.empty_table': 0 });
  }
});

test('qualified names with quotes', () => {
  assert.deepEqual(parseQualifiedName('public.orders (id)'), { schema: 'public', name: 'orders' });
  assert.deepEqual(parseQualifiedName('"My Schema"."Line ""Items""" (id)'), { schema: 'My Schema', name: 'Line "Items"' });
  assert.deepEqual(parseQualifiedName('orders'), { schema: 'public', name: 'orders' });
});

const counts = { 'public.orders': 3, 'My Schema.Line "Items"': 2, 'public.empty_table': 0 };
const clone = () => JSON.parse(JSON.stringify(catalog));

test('an identical restore passes every check', () => {
  const r = compareManifests(catalog, clone(), { dumpCounts: counts, restoredCounts: { ...counts } });
  assert.equal(r.pass, true, JSON.stringify(r.checks));
  assert.deepEqual(r.checks.map((c) => c.name), ['tables', 'rows', 'rls', 'policies', 'grants', 'other-grants', 'functions']);
});

test('lost RLS, a changed policy, a missing grant, a missing table, a row difference and a changed function each fail', () => {
  const cases = {
    rls: (m) => { m.tables.find((t) => t.name === 'orders').rls = false; },
    policies: (m) => { m.policies[0].qual = '(true)'; },
    grants: (m) => { m.grants = m.grants.filter((g) => g.grantee !== 'app_user'); },
    tables: (m) => { m.tables = m.tables.filter((t) => t.name !== 'empty_table'); },
    functions: (m) => { m.functions[0].body_md5 = 'changed'; },
  };
  for (const [check, mutate] of Object.entries(cases)) {
    const restored = clone();
    mutate(restored);
    const r = compareManifests(catalog, restored, { dumpCounts: counts, restoredCounts: { ...counts } });
    assert.equal(r.pass, false, check);
    assert.equal(r.checks.find((c) => c.name === check).ok, false, check);
  }
  const r = compareManifests(catalog, clone(), { dumpCounts: counts, restoredCounts: { ...counts, 'public.orders': 2 } });
  assert.equal(r.checks.find((c) => c.name === 'rows').ok, false);
  const extra = clone();
  extra.grants.push({ schema: 'public', table: 'orders', grantee: 'PUBLIC', privilege: 'DELETE', grantable: false });
  assert.equal(compareManifests(catalog, extra, { dumpCounts: counts, restoredCounts: counts }).checks.find((c) => c.name === 'grants').ok, false);
});

test('CRLF line endings count the same', () => {
  const c = new DumpRowCounter();
  c.push(Buffer.from(dump.toString('utf8').replace(/\n/g, '\r\n')));
  assert.deepEqual(c.end(), counts);
});

test('function and schema grants are compared; the owner\'s own rights are not', () => {
  const src = clone();
  src.schemas = ['public'];
  src.routine_grants = [
    { schema: 'public', name: 'order_total(o integer)', grantee: 'app_user', privilege: 'EXECUTE', grantable: false, owner: 'postgres' },
    { schema: 'public', name: 'order_total(o integer)', grantee: 'postgres', privilege: 'EXECUTE', grantable: false, owner: 'postgres' },
  ];
  src.schema_grants = [
    { schema: 'public', grantee: 'app_user', privilege: 'USAGE', grantable: false, owner: 'postgres' },
    { schema: 'public', grantee: 'postgres', privilege: 'CREATE', grantable: false, owner: 'postgres' },
  ];
  const same = JSON.parse(JSON.stringify(src));
  same.schema_grants[1] = { schema: 'public', grantee: 'pg_database_owner', privilege: 'CREATE', grantable: false, owner: 'pg_database_owner' };
  assert.equal(compareManifests(src, same, { dumpCounts: counts, restoredCounts: counts }).pass, true);
  const lost = JSON.parse(JSON.stringify(src));
  lost.routine_grants = lost.routine_grants.filter((g) => g.grantee !== 'app_user');
  lost.schema_grants.push({ schema: 'public', grantee: 'PUBLIC', privilege: 'CREATE', grantable: false, owner: 'postgres' });
  const r = compareManifests(src, lost, { dumpCounts: counts, restoredCounts: counts });
  const c = r.checks.find((x) => x.name === 'other-grants');
  assert.equal(c.ok, false);
  assert.equal(c.items.length, 2);
});

test('SQL builders quote names', () => {
  assert.match(rowCountSql([{ schema: 'My Schema', name: 'Line "Items"', kind: 'r' }]), /"My Schema"\."Line ""Items"""/);
  assert.match(catalogSql({ excludeSchemas: ["o'brien"] }), /'o''brien'/);
});
