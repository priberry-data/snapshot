// End to end against a real PostgreSQL: backup -> verify -> list -> find -> tamper -> verify.
// Needs the official pg_dump and psql, and either local server programs (initdb, pg_ctl) or Docker
// (set SNAPSHOT_TEST_DOCKER=1 to allow Docker). Skipped, with the reason, when they are not there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { findProgram, run } from '../src/pgtools.mjs';
import { localServers, dockerAvailable, startThrowaway, throwawayEnv, chooseEngine, RESTORE_DB } from '../src/throwaway.mjs';
import { libpqEnv, parseConnectionString } from '../src/pgconn.mjs';
import { backupName } from '../src/names.mjs';
import { tmp, rm, baseEnv, runMain, isWin } from './helpers.mjs';

const env0 = process.env;
const pgDump = findProgram('pg_dump', { env: env0 });
const psql = findProgram('psql', { env: env0 });
const locals = localServers(env0);
const docker = env0.SNAPSHOT_TEST_DOCKER === '1' && dockerAvailable();
// SNAPSHOT_TEST_ENGINE=docker runs the source and every restore in Docker, as an owner without a local server does.
const prefer = env0.SNAPSHOT_TEST_ENGINE || (locals.length ? 'local' : 'docker');
const dockerList = (...args) => String(spawnSync('docker', args, { encoding: 'utf8' }).stdout || '').split(/\s+/).filter(Boolean).sort();
const why = !pgDump || !psql ? 'needs pg_dump and psql (none found)' : !locals.length && !docker ? 'needs local PostgreSQL server programs, or Docker with SNAPSHOT_TEST_DOCKER=1' : false;

const SETUP = `
CREATE ROLE app_user NOLOGIN;
CREATE ROLE app_admin NOLOGIN;
CREATE ROLE "équipe" NOLOGIN;
GRANT app_user TO app_admin;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email varchar(255));
CREATE SCHEMA storage;
CREATE TABLE storage.objects (id int, owner uuid);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE POLICY "users upload" ON storage.objects FOR INSERT TO app_user WITH CHECK (true);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE TABLE public.orders (id int PRIMARY KEY, customer text, total numeric, owner uuid);
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY "own orders" ON public.orders FOR SELECT TO app_user USING (owner = auth.uid());
CREATE POLICY "admins" ON public.orders FOR ALL TO app_admin USING (true) WITH CHECK (total >= 0);
CREATE POLICY "sane orders" ON public.orders FOR INSERT TO app_user WITH CHECK (id BETWEEN 1 AND 9 AND total BETWEEN 0 AND 99 AND (customer IS NULL OR length(customer) < 50));
CREATE POLICY "known people" ON public.orders FOR DELETE TO app_user USING (EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid() AND u.email LIKE '%@example.com'));
CREATE VIEW public.people AS SELECT u.id, u.email FROM auth.users u;
REVOKE ALL ON public.orders FROM PUBLIC;
GRANT SELECT ON public.orders TO "équipe";
GRANT SELECT ON public.orders TO app_user;
GRANT SELECT, INSERT, UPDATE ON public.orders TO app_admin;
CREATE TABLE public.notes (id serial PRIMARY KEY, body text);
INSERT INTO public.notes (body) SELECT 'note ' || g FROM generate_series(1, 2500) g;
INSERT INTO public.orders SELECT g, 'customer ' || g, g * 1.5, NULL FROM generate_series(1, 300) g;
CREATE SCHEMA "Mixed Case";
CREATE TABLE "Mixed Case"."Odd ""Name""" (v text);
INSERT INTO "Mixed Case"."Odd ""Name""" VALUES (E'tab\\there'), (E'new\\nline');
CREATE FUNCTION public.order_total(o int) RETURNS numeric LANGUAGE sql STABLE AS $$ SELECT total FROM public.orders WHERE id = o $$;
CREATE VIEW public.big_orders AS SELECT * FROM public.orders WHERE total > 100;
CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users (id), name text);
CREATE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN INSERT INTO public.profiles (id) VALUES (new.id); RETURN new; END $$;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
INSERT INTO auth.users VALUES ('11111111-1111-1111-1111-111111111111', 'a@example.com');
CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN new; END $$;
CREATE TRIGGER orders_touch BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.touch();
REVOKE EXECUTE ON FUNCTION public.order_total(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.order_total(int) TO app_user;
GRANT USAGE ON SCHEMA public TO app_user;
`;

test('real PostgreSQL: backup, restore test, find, tamper', { skip: why, timeout: 900000 }, async (t) => {
  const d = tmp('e2e');
  const volumes = prefer === 'docker' ? dockerList('volume', 'ls', '-q') : [];
  const engine = chooseEngine({ sourceMajor: pgDump.major, prefer, env: env0 });
  const source = await startThrowaway({ engine, psql: psql.path });
  try {
    const s = await run(psql.path, ['-X', '-q', '-v', 'ON_ERROR_STOP=1'], { env: throwawayEnv(source), input: SETUP, timeoutMs: 120000 });
    assert.equal(s.code, 0, s.stderr);
    const url = `postgresql://postgres:${encodeURIComponent(source.password)}@127.0.0.1:${source.port}/${RESTORE_DB}`;
    const env = baseEnv({ SNAPSHOT_DATABASE_URL: url, SNAPSHOT_STATE_DIR: join(d, 'state'), ...(env0.SNAPSHOT_PG_BIN ? { SNAPSHOT_PG_BIN: env0.SNAPSHOT_PG_BIN } : {}) });
    const key = join(d, 'k');
    assert.equal((await runMain(['keygen', '--out', key], env)).code, 0);
    const out = join(d, 'backups');

    await t.test('the backup session is read-only', async () => {
      const r = await run(psql.path, ['-X', '-q', '-c', 'CREATE TABLE public.should_not_exist (x int)'], { env: libpqEnv(parseConnectionString(url)) });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /read-only transaction/);
    });

    let first;
    await t.test('backup', async () => {
      const r = await runMain(['backup', '--to', out, '--key-file', key, '--supabase', '--json'], env);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      const j = JSON.parse(r.stdout);
      first = j.backup;
      assert.equal(j.rows, 2803);
      assert.deepEqual(j.outside, { policies: [{ schema: 'storage', table: 'objects', name: 'users upload' }], triggers: [{ schema: 'auth', table: 'users', name: 'on_auth_user_created', function: 'public.handle_new_user' }] });
      const words = await runMain(['list', '--from', out], env);
      assert.match(words.stdout, /not tested/);
      assert.equal(j.rlsTables, 1);
      assert.equal(j.policies, 4);
      assert.equal(j.restoreTest, 'not tested');
      assert.ok(!r.stdout.includes(source.password));
      const bytes = readFileSync(join(out, first));
      assert.ok(!bytes.includes(Buffer.from('customer 150')));
    });

    await t.test('verify passes and says what it checked', async () => {
      const r = await runMain(['verify', '--from', out, '--key-file', key, '--engine', prefer, '--json'], env);
      const j = JSON.parse(r.stdout);
      assert.equal(j.result, 'pass', JSON.stringify(j, null, 1));
      assert.equal(j.engine.kind, prefer);
      assert.equal(r.code, 0);
      assert.deepEqual(j.checks.map((c) => [c.name, c.ok]), [['load', true], ['tables', true], ['rows', true], ['rls', true], ['policies', true], ['grants', true], ['other-grants', true], ['functions', true]]);
      assert.ok(j.loadErrors.some((e) => e.includes('auth.users')), JSON.stringify(j.loadErrors)); // the profiles foreign key: expected, listed
      assert.match(j.checks.find((c) => c.name === 'other-grants').detail, /[1-9]\d* function and [1-9]\d* schema grants match/);
      assert.ok(j.notes.some((n) => /on_auth_user_created/.test(n)));
      const words = await runMain(['list', '--from', out], env);
      assert.match(words.stdout, /restore test passed/);
    });

    await t.test('find the orders row with id 150', async () => {
      const r = await runMain(['find', '150', '--from', out, '--key-file', key, '--table', 'orders', '--column', 'id', '--json'], env);
      const j = JSON.parse(r.stdout);
      assert.equal(j.results[0].found, true);
      assert.deepEqual(j.results[0].matches[0].row, { id: '150', customer: 'customer 150', total: '225.0', owner: null });
      const tab = await runMain(['find', 'tab', '--from', out, '--key-file', key, '--table', 'Mixed Case.Odd "Name"', '--json'], env);
      assert.equal(JSON.parse(tab.stdout).results[0].matches[0].row.v, 'tab\there');
    });

    await t.test('a tampered copy fails its restore test and is never reported as passed', async () => {
      const tampered = backupName(new Date(), 'eeeeee');
      copyFileSync(join(out, first), join(out, tampered));
      const b = readFileSync(join(out, tampered));
      b[Math.floor(b.length / 2)] ^= 1;
      writeFileSync(join(out, tampered), b);
      const r = await runMain(['verify', '--from', out, '--key-file', key, '--backup', tampered, '--json'], env);
      const j = JSON.parse(r.stdout);
      assert.equal(j.result, 'fail');
      assert.equal(j.error.code, 'tampered');
      assert.equal(r.code, 1);
      const l = JSON.parse((await runMain(['list', '--from', out, '--json'], env)).stdout);
      assert.equal(l.backups.find((x) => x.name === tampered).restoreTest.status, 'not tested');
      assert.equal(l.backups.find((x) => x.name === first).restoreTest.status, 'passed');
    });

    // The proof that matters: follow HOW-TO-RESTORE.txt word for word on a second, empty database, without Snapshot.
    for (const mode of ['plain', 'supabase']) {
      await t.test(`export, then restore by the instructions into a new database (${mode})`, async () => {
        const where = join(d, `for-export-${mode}`);
        const mine = join(d, `mine-${mode}`);
        const flags = mode === 'supabase' ? ['--supabase', '--with-auth'] : [];
        const b = await runMain(['backup', '--to', where, '--key-file', key, ...flags, '--json'], env);
        assert.equal(b.code, 0, b.stdout + b.stderr);
        const x = await runMain(['export', '--from', where, '--key-file', key, '--out', mine, '--json'], env);
        assert.equal(x.code, 0, x.stdout + x.stderr);
        const target = await startThrowaway({ engine, psql: psql.path });
        try {
          const sql = async (h, q) => {
            const r = await run(psql.path, ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], { env: throwawayEnv(h), input: q });
            assert.equal(r.code, 0, r.stderr);
            return r.stdout.trim();
          };
          // What a new Supabase project already has, as far as this app uses it.
          if (mode === 'supabase') await sql(target, "CREATE SCHEMA auth; CREATE TABLE auth.users (id uuid PRIMARY KEY, email varchar(255)); CREATE TABLE auth.identities (id uuid); CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;");
          // The older Supabase default, the harder case: every new table and function goes to these roles. The dump
          // can't say that orders and order_total() were closed to them, so roles.sql has to switch it off.
          const CLOSED = "SELECT has_table_privilege('anon', 'public.orders', 'SELECT') OR has_function_privilege('anon', 'public.order_total(int)', 'EXECUTE')";
          if (mode === 'supabase') {
            await sql(target, "DO $$ DECLARE r text; k text; BEGIN FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF; FOREACH k IN ARRAY ARRAY['TABLES', 'SEQUENCES', 'FUNCTIONS'] LOOP EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON %s TO %I', k, r); END LOOP; END LOOP; END $$;");
            assert.equal(await sql(target, "CREATE TABLE public.control (id int); SELECT has_table_privilege('anon', 'public.control', 'SELECT'); DROP TABLE public.control;"), 't');
          }
          const steps = readFileSync(join(mine, 'HOW-TO-RESTORE.txt'), 'utf8').split('\n').filter((l) => l.startsWith('     psql ')).map((l) => l.trim());
          assert.deepEqual(steps.map((l) => /-f (\S+)/.exec(l)[1]), mode === 'supabase' ? ['roles.sql', 'auth-data.sql', 'database.sql'] : ['roles.sql', 'database.sql']);
          const url2 = `postgresql://postgres:${encodeURIComponent(target.password)}@127.0.0.1:${target.port}/${RESTORE_DB}`;
          for (const line of steps) {
            const dirs = [dirname(psql.path), env0.PATH || env0.Path].join(delimiter);
            const r = isWin
              ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Set-Location -LiteralPath $env:MINE; $NEW_DATABASE_URL=$env:URL2; ${line}; exit $LASTEXITCODE`], { env: { ...baseEnv(), MINE: mine, URL2: url2, PATH: dirs, Path: dirs }, timeoutMs: 120000 })
              : await run('/bin/sh', ['-c', `cd "$MINE" && ${line}`], { env: baseEnv({ MINE: mine, NEW_DATABASE_URL: url2, PATH: dirs }), timeoutMs: 120000 });
            assert.equal(r.code, 0, `${line}\n${r.stderr}`);
          }
          if (mode === 'supabase') {
            // Windows PowerShell writes UTF-16 and wraps long lines, so compare without white space.
            const raw = readFileSync(join(mine, 'errors.txt'));
            const text = raw.toString(raw[0] === 0xff && raw[1] === 0xfe ? 'utf16le' : 'utf8');
            const flat = text.replace(/\s+/g, '');
            assert.equal((flat.match(/ERROR:/g) || []).length, (flat.match(/ERROR:schema"public"alreadyexists/g) || []).length, text);
          }
          if (mode === 'supabase') assert.equal(await sql(target, CLOSED), 'f', 'what was closed to visitors came back open');
          // Same rows, same rules, same functions, and the rows themselves are identical.
          const inScope = "n.nspname NOT IN ('pg_catalog','information_schema','auth','storage') AND n.nspname !~ '^pg_'";
          for (const q of [
            "SELECT has_table_privilege('équipe', 'public.orders', 'SELECT') || ' for équipe'",
            'SELECT md5(string_agg(o::text, chr(10) ORDER BY id)), count(*) FROM public.orders o',
            `SELECT n.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${inScope} AND c.relkind IN ('r','v','S','i') ORDER BY 1,2`,
            "SELECT schemaname, tablename, policyname, cmd, roles::text FROM pg_policies WHERE schemaname NOT IN ('auth','storage') ORDER BY 1,2,3",
            `SELECT n.nspname, p.proname, md5(p.prosrc) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${inScope} ORDER BY 1,2`,
            `SELECT n.nspname, k.conname, k.contype FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace WHERE ${inScope} ORDER BY 1,2`,
          ]) {
            const want = await sql(source, q);
            assert.ok(want.length > 5, q);
            assert.equal(await sql(target, q), want, q);
          }
        } finally {
          await target.stop();
        }
      });
    }

    await t.test('the source was not changed', async () => {
      const r = await run(psql.path, ['-X', '-A', '-t', '-q', '-c', "select count(*) from pg_tables where schemaname not in ('pg_catalog','information_schema')"], { env: throwawayEnv(source) });
      assert.equal(r.stdout.trim(), '6');
      assert.deepEqual(readdirSync(out).length, 2);
    });
  } finally {
    await source.stop();
    rm(d);
  }
  // The restored data was in a container and its volume: neither may be left.
  if (prefer === 'docker') {
    assert.deepEqual(dockerList('ps', '-a', '-q', '--filter', 'label=priberry.snapshot=throwaway'), []);
    assert.deepEqual(dockerList('volume', 'ls', '-q').filter((v) => !volumes.includes(v)), []);
  }
});

test('which engine the restore test would use here', () => {
  const e = pgDump ? chooseEngine({ sourceMajor: pgDump.major, env: env0 }) : null;
  // Informational: shows in the test output what this machine can do.
  console.log(`restore engine here: ${e ? `${e.kind} ${e.major}` : 'none'}; pg_dump: ${pgDump ? pgDump.text : 'none'}; skip reason: ${why || 'not skipped'}`);
});
