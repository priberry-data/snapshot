import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertThrowaway, isThrowawayHandle } from '../src/throwaway.mjs';
import { loadDump, prepareThrowaway, readRestored, classifyLoadErrors, prepareSql } from '../src/restore.mjs';
import { run } from '../src/pgtools.mjs';
import { SUPABASE_MANAGED_SCHEMAS } from '../src/catalog.mjs';

const psql = '/nonexistent/psql-should-never-run';

test('restore refuses anything that is not a throwaway handle from this run', async () => {
  const targets = [
    'postgresql://postgres:pw@db.abcd.supabase.co:5432/postgres',
    { host: '127.0.0.1', port: 5432, user: 'postgres', password: 'x', token: 'y', kind: 'local', dir: '/tmp' },
    { host: 'db.abcd.supabase.co', port: 5432 },
    null,
    undefined,
    42,
  ];
  for (const t of targets) {
    await assert.rejects(assertThrowaway(t, psql), (e) => e.code === 'refused-target' && e.exitCode === 4, String(t));
    await assert.rejects(loadDump(t, psql, ['SELECT 1;']), { code: 'refused-target' });
    await assert.rejects(prepareThrowaway(t, psql, { roles: [] }), { code: 'refused-target' });
    await assert.rejects(readRestored(t, psql, {}, []), { code: 'refused-target' });
    assert.equal(isThrowawayHandle(t), false);
  }
});

test('the refusal message names the rule and leaks no connection details', async () => {
  try {
    await assertThrowaway('postgresql://postgres:hunter2pass@db.abcd.supabase.co:5432/postgres', psql);
    assert.fail('should refuse');
  } catch (e) {
    assert.match(e.message, /only restores into a throwaway database it started itself/);
    assert.ok(!e.message.includes('hunter2pass'));
  }
});

test('the CLI has no flag that names a restore target', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/cli.mjs', import.meta.url), 'utf8');
  const opts = src.slice(src.indexOf('const OPTIONS'), src.indexOf('};', src.indexOf('const OPTIONS')));
  for (const bad of ['target', 'restore-url', 'restore-to', 'into', 'host', 'port']) assert.ok(!opts.includes(`'${bad}'`) && !opts.includes(`${bad}:`), bad);
});

test('load errors: Supabase-platform ones are expected, anything of yours fails the test', () => {
  const { tolerated, other } = classifyLoadErrors([
    'relation "auth.users" does not exist',
    'extension "pg_graphql" is not available',
    'schema "graphql" does not exist',
    'function extensions.grant_pg_cron_access() does not exist',
    'unrecognized configuration parameter "transaction_timeout"',
    'role "supabase_admin" does not exist',
    'relation "public.orders" does not exist',
    'syntax error at or near "PROCEDURE"',
    'role "app_user" does not exist',
  ], SUPABASE_MANAGED_SCHEMAS);
  assert.equal(tolerated.length, 6);
  assert.deepEqual(other, ['relation "public.orders" does not exist', 'syntax error at or near "PROCEDURE"', 'role "app_user" does not exist']);
});

test('the Supabase stand-ins: roles and auth helpers, no passwords, no logins', () => {
  const sql = prepareSql({ supabase: true, roles: [{ name: 'app_user', login: true, bypassrls: false, member_of: ['authenticated'] }] });
  assert.match(sql, /CREATE ROLE "anon" NOLOGIN/);
  assert.match(sql, /CREATE ROLE "app_user" INHERIT NOLOGIN/);
  assert.match(sql, /auth\.uid\(\) RETURNS uuid/);
  assert.doesNotMatch(sql, /PASSWORD|\bLOGIN\b(?<!NOLOGIN)/);
});

test('a child that exits without reading its input does not crash the run (EPIPE)', async () => {
  const r = await run(process.execPath, ['-e', 'process.exit(3)'], { input: Buffer.alloc(8 * 1024 * 1024, 65) });
  assert.equal(r.code, 3);
});

test('a foreign key to a stand-in for one of Supabase\'s own tables is expected, to any other view it is not', () => {
  const { tolerated, other } = classifyLoadErrors(['referenced relation "users" is not a table', 'referenced relation "orders" is not a table'], SUPABASE_MANAGED_SCHEMAS);
  assert.deepEqual(tolerated, ['foreign keys to auth.users']);
  assert.deepEqual(other, ['referenced relation "orders" is not a table']);
  assert.deepEqual(classifyLoadErrors(['referenced relation "users" is not a table'], []).tolerated, [], 'auth is in the backup, so its tables are yours');
});

test('stand-ins are made only for schemas the backup leaves out', () => {
  assert.match(prepareSql({ roles: [], supabase: true, scope: { excludeSchemas: SUPABASE_MANAGED_SCHEMAS } }), /CREATE VIEW auth\.users AS/);
  assert.doesNotMatch(prepareSql({ roles: [], supabase: true, scope: { excludeSchemas: ['storage'] } }), /CREATE VIEW auth\./);
  assert.doesNotMatch(prepareSql({ roles: [], supabase: false, scope: { excludeSchemas: [] } }), /CREATE VIEW/);
});
