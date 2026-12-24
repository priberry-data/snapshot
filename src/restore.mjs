// Loads a backup's dump into a throwaway database. Every function here takes a throwaway handle and checks it
// with assertThrowaway() first; there is no way to pass a connection string or host.
import { spawn } from 'node:child_process';
import { assertThrowaway, throwawayEnv } from './throwaway.mjs';
import { run, failure } from './pgtools.mjs';
import { redact } from './redact.mjs';
import { catalogSql, rowCountSql } from './catalog.mjs';

// Roles every Supabase project has; dumps grant to them and set default privileges for them.
export const SUPABASE_ROLES = ['anon', 'authenticated', 'service_role', 'authenticator', 'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin', 'supabase_realtime_admin', 'supabase_replication_admin', 'supabase_read_only_user', 'dashboard_user', 'pgbouncer'];

// Supabase's own tables that policies and views in public often read. Without them, an app whose policy looks up
// auth.users could never pass a restore test. They are empty views with Supabase's column names, outside the
// checked schemas and never compared.
const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;
const cols = (type, names) => names.split(' ').map((n) => [n, type]);
export const STAND_INS = {
  'auth.users': [
    ...cols('uuid', 'instance_id id'), ...cols('varchar(255)', 'aud role email encrypted_password'), ...cols('timestamptz', 'email_confirmed_at invited_at'),
    ...cols('varchar(255)', 'confirmation_token'), ...cols('timestamptz', 'confirmation_sent_at'), ...cols('varchar(255)', 'recovery_token'), ...cols('timestamptz', 'recovery_sent_at'),
    ...cols('varchar(255)', 'email_change_token_new email_change'), ...cols('timestamptz', 'email_change_sent_at last_sign_in_at'), ...cols('jsonb', 'raw_app_meta_data raw_user_meta_data'),
    ...cols('boolean', 'is_super_admin'), ...cols('timestamptz', 'created_at updated_at'), ...cols('text', 'phone'), ...cols('timestamptz', 'phone_confirmed_at'), ...cols('text', 'phone_change'),
    ...cols('varchar(255)', 'phone_change_token'), ...cols('timestamptz', 'phone_change_sent_at confirmed_at'), ...cols('varchar(255)', 'email_change_token_current'), ...cols('smallint', 'email_change_confirm_status'),
    ...cols('timestamptz', 'banned_until'), ...cols('varchar(255)', 'reauthentication_token'), ...cols('timestamptz', 'reauthentication_sent_at'), ...cols('boolean', 'is_sso_user'), ...cols('timestamptz', 'deleted_at'), ...cols('boolean', 'is_anonymous'),
  ],
  'auth.identities': [...cols('text', 'provider_id'), ...cols('uuid', 'user_id'), ...cols('jsonb', 'identity_data'), ...cols('text', 'provider'), ...cols('timestamptz', 'last_sign_in_at created_at updated_at'), ...cols('text', 'email'), ...cols('uuid', 'id')],
  'auth.sessions': [...cols('uuid', 'id user_id'), ...cols('timestamptz', 'created_at updated_at'), ...cols('uuid', 'factor_id'), ...cols('timestamptz', 'not_after'), ...cols('timestamp', 'refreshed_at'), ...cols('text', 'user_agent'), ...cols('inet', 'ip'), ...cols('text', 'tag')],
  'storage.buckets': [...cols('text', 'id name'), ...cols('uuid', 'owner'), ...cols('timestamptz', 'created_at updated_at'), ...cols('boolean', 'public avif_autodetection'), ...cols('bigint', 'file_size_limit'), ...cols('text[]', 'allowed_mime_types'), ...cols('text', 'owner_id')],
  'storage.objects': [...cols('uuid', 'id'), ...cols('text', 'bucket_id name'), ...cols('uuid', 'owner'), ...cols('timestamptz', 'created_at updated_at last_accessed_at'), ...cols('jsonb', 'metadata'), ...cols('text[]', 'path_tokens'), ...cols('text', 'version owner_id'), ...cols('jsonb', 'user_metadata')],
};
const standInSql = () => Object.entries(STAND_INS).map(([name, list]) => `CREATE VIEW ${name} AS SELECT ${list.map(([c, t]) => `NULL::${t} AS ${qi(c)}`).join(', ')} WHERE false;`);

// Load errors a plain PostgreSQL is expected to give for a Supabase or extension-using dump. Anything else fails
// the restore test: a trigger, index or constraint of yours that didn't load is a backup problem.
export function classifyLoadErrors(errors, excludeSchemas = []) {
  const tolerated = [];
  const other = [];
  for (const e of errors) {
    // auth.users and the like are empty stand-in views in the throwaway database, and a foreign key can't point at a view.
    const fk = /^referenced relation "([^"]+)" is not a table$/.exec(e);
    if (fk && Object.keys(STAND_INS).some((n) => n.endsWith(`.${fk[1]}`) && excludeSchemas.includes(n.split('.')[0]))) {
      const t = Object.keys(STAND_INS).find((n) => n.endsWith(`.${fk[1]}`));
      tolerated.push(`foreign keys to ${t}`);
      continue;
    }
    const mentionsExcluded = excludeSchemas.some((s) => e.includes(`"${s}.`) || e.includes(` ${s}.`) || e.includes(`(${s}.`) || e.includes(`schema "${s}"`));
    const ok =
      mentionsExcluded ||
      /extension "[^"]+" (is not available|does not exist)|could not open extension control file|must be owner of extension|extension "[^"]+" has no installation script/.test(e) ||
      /^schema "(public|auth|extensions|storage)" already exists/.test(e) ||
      /^unrecognized configuration parameter "/.test(e) ||
      new RegExp(`^role "(${SUPABASE_ROLES.join('|')})" does not exist`).test(e);
    (ok ? tolerated : other).push(e);
  }
  return { tolerated, other };
}


// Roles the backup's grants, owners and policies name, created without passwords and without login.
// Supabase's auth helpers (auth.uid(), auth.role(), auth.jwt(), auth.email()) as stand-ins, so policies that
// call them can be created; they are outside the checked schemas and never compared.
export function prepareSql(manifest) {
  const lines = ['SET client_min_messages = warning;'];
  for (const r of manifest.roles || []) {
    const attrs = [r.inherit === false ? 'NOINHERIT' : 'INHERIT', r.createrole ? 'CREATEROLE' : '', r.createdb ? 'CREATEDB' : '', r.bypassrls ? 'BYPASSRLS' : '', 'NOLOGIN'].filter(Boolean).join(' ');
    lines.push(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${lit(r.name)}) THEN CREATE ROLE ${qi(r.name)} ${attrs}; END IF; END $$;`);
  }
  for (const r of manifest.roles || []) {
    for (const parent of r.member_of || []) lines.push(`DO $$ BEGIN GRANT ${qi(parent)} TO ${qi(r.name)}; EXCEPTION WHEN others THEN NULL; END $$;`);
  }
  if (manifest.supabase) {
    for (const r of SUPABASE_ROLES) lines.push(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${lit(r)}) THEN CREATE ROLE ${qi(r)} NOLOGIN; END IF; END $$;`);
    lines.push(
      'CREATE SCHEMA IF NOT EXISTS auth;',
      'CREATE SCHEMA IF NOT EXISTS extensions;',
      'CREATE SCHEMA IF NOT EXISTS storage;',
      `CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $f$;`,
      `CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('request.jwt.claim.role', true), '')::text $f$;`,
      `CREATE OR REPLACE FUNCTION auth.email() RETURNS text LANGUAGE sql STABLE AS $f$ SELECT nullif(current_setting('request.jwt.claim.email', true), '')::text $f$;`,
      `CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $f$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;`,
      `DO $$ BEGIN CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions; EXCEPTION WHEN others THEN NULL; END $$;`,
      `DO $$ BEGIN CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA extensions; EXCEPTION WHEN others THEN NULL; END $$;`,
    );
    // Only for schemas the backup leaves out: a stand-in must never sit where one of the backup's own tables goes.
    const out = manifest.scope?.excludeSchemas || [];
    lines.push(...standInSql().filter((_, i) => out.includes(Object.keys(STAND_INS)[i].split('.')[0])));
  }
  return lines.join('\n') + '\n';
}

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

export async function prepareThrowaway(handle, psql, manifest) {
  await assertThrowaway(handle, psql);
  const r = await run(psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=1'], { env: throwawayEnv(handle), input: prepareSql(manifest), timeoutMs: 120000 });
  if (r.code !== 0) throw failure('Preparing roles in the throwaway database', r);
}

// Streams the dump into psql. Statements that fail (for example extensions a plain Postgres doesn't have) are
// collected and reported; the comparison afterwards decides pass or fail.
export async function loadDump(handle, psql, dataIterable) {
  await assertThrowaway(handle, psql);
  const child = spawn(psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=0', '-f', '-'], { env: throwawayEnv(handle), stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    if (stderr.length < 2_000_000) stderr += d;
  });
  const closed = new Promise((resolve) => {
    child.on('error', (e) => resolve({ code: -1, spawnError: e }));
    child.on('close', (code) => resolve({ code }));
  });
  let feedError = null;
  let exited = false;
  child.on('exit', () => (exited = true));
  child.stdin.on('error', () => {}); // psql may stop reading early (EPIPE); its exit code says what happened
  try {
    for await (const chunk of dataIterable) {
      if (exited || child.stdin.destroyed) break;
      if (!child.stdin.write(chunk)) {
        await new Promise((r) => {
          child.stdin.once('drain', r);
          child.stdin.once('error', r);
          child.once('exit', r);
        });
      }
    }
  } catch (e) {
    feedError = e;
  }
  child.stdin.end();
  const r = await closed;
  if (feedError) {
    child.kill();
    throw feedError;
  }
  if (r.code !== 0 && r.code !== 3) throw failure('Loading the dump into the throwaway database', { ...r, stderr: redact(stderr) });
  const errors = [];
  for (const line of redact(stderr).split(/\r?\n/)) {
    const m = /ERROR:\s+(.*)$/.exec(line);
    if (m && !errors.includes(m[1])) errors.push(m[1]);
  }
  return { errors };
}

export async function readRestored(handle, psql, scope, sourceTables) {
  await assertThrowaway(handle, psql);
  const c = await run(psql, ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], { env: throwawayEnv(handle), input: catalogSql(scope), timeoutMs: 300000 });
  if (c.code !== 0) throw failure('Reading the restored catalog', c);
  const catalog = JSON.parse(c.stdout.split('\n').find((l) => l.trim().startsWith('{')));
  const present = new Set(catalog.tables.map((t) => `${t.schema}.${t.name}`));
  const countable = sourceTables.filter((t) => t.kind === 'r' && present.has(`${t.schema}.${t.name}`));
  const n = await run(psql, ['-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1'], { env: throwawayEnv(handle), input: rowCountSql(countable), timeoutMs: 1800000 });
  if (n.code !== 0) throw failure('Counting rows in the restored copy', n);
  const counts = JSON.parse(n.stdout.split('\n').find((l) => l.trim().startsWith('{')) || '{}');
  return { catalog, counts };
}
