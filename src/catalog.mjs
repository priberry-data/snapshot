// What a backup is checked against: the source database's tables, row-level security flags, policies,
// grants, functions and the roles they name. Read inside a READ ONLY transaction, stored encrypted in the
// backup ("manifest.json"), and compared with the same reading of the restored copy.

import { canonicalCondition } from './expr.mjs';

// Schemas Supabase runs for you. Snapshot doesn't back them up by default: they come with every Supabase
// project and can't be restored into one anyway. (auth.users is the exception owners care about; see --with-auth.)
export const SUPABASE_MANAGED_SCHEMAS = [
  'auth', 'storage', 'realtime', '_realtime', 'extensions', 'graphql', 'graphql_public', 'pgbouncer', 'vault',
  'pgsodium', 'pgsodium_masks', 'supabase_functions', 'supabase_migrations', 'net', 'cron', '_analytics',
  'pgtle', 'pgmq', '_supavisor', 'supabase_admin', 'topology', 'tiger', 'tiger_data',
];

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const arr = (list) => `ARRAY[${list.map(lit).join(',')}]::text[]`;

export function catalogSql({ excludeSchemas = [], onlySchemas = null } = {}) {
  const only = onlySchemas && onlySchemas.length ? `and n.nspname = any(${arr(onlySchemas)})` : '';
  return `
with s as (
  select n.oid, n.nspname::text as nspname from pg_namespace n
  where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    and n.nspname <> all(${arr(excludeSchemas.length ? excludeSchemas : ['-'])})
    ${only}
    and not exists (select 1 from pg_depend d where d.classid = 'pg_namespace'::regclass and d.objid = n.oid and d.deptype = 'e')
),
t as (
  select c.oid, s.nspname as schema, c.relname::text as name, c.relkind::text as kind, c.relrowsecurity as rls,
         c.relforcerowsecurity as force_rls, c.relacl, c.relowner, pg_get_userbyid(c.relowner)::text as owner
  from pg_class c join s on s.oid = c.relnamespace
  where c.relkind in ('r','p','v','m','f')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
),
g as (
  select t.schema, t.name, case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end as grantee,
         a.privilege_type::text as privilege, a.is_grantable as grantable
  from t, aclexplode(coalesce(t.relacl, acldefault('r', t.relowner))) a
),
p as (
  select pol.schemaname::text as schema, pol.tablename::text as tbl, pol.policyname::text as name, pol.permissive::text as permissive,
         (select coalesce(json_agg(r::text order by r::text), '[]'::json) from unnest(pol.roles) r) as roles,
         pol.cmd::text as cmd, pol.qual::text as qual, pol.with_check::text as with_check
  from pg_policies pol where pol.schemaname in (select nspname from s)
),
f as (
  select s.nspname as schema, pr.proname::text as name, pg_get_function_identity_arguments(pr.oid)::text as args,
         pr.prokind::text as kind, pr.prosecdef as security_definer, md5(coalesce(pr.prosrc, '')) as body_md5,
         pg_get_userbyid(pr.proowner)::text as owner
  from pg_proc pr join s on s.oid = pr.pronamespace
  where not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = pr.oid and d.deptype = 'e')
),
fg as (
  select f.schema, f.name || '(' || f.args || ')' as name, case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end as grantee,
         a.privilege_type::text as privilege, a.is_grantable as grantable, f.owner
  from (select s.nspname as schema, pr.proname::text as name, pg_get_function_identity_arguments(pr.oid)::text as args, pr.proacl, pr.proowner,
               pg_get_userbyid(pr.proowner)::text as owner
        from pg_proc pr join s on s.oid = pr.pronamespace
        where not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = pr.oid and d.deptype = 'e')) f,
       aclexplode(coalesce(f.proacl, acldefault('f', f.proowner))) a
),
sg as (
  select n.nspname::text as schema, case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end as grantee,
         a.privilege_type::text as privilege, a.is_grantable as grantable, pg_get_userbyid(n.nspowner)::text as owner
  from pg_namespace n join s on s.oid = n.oid, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
),
rn as (
  select grantee as rolname from g where grantee <> 'PUBLIC'
  union select owner from t
  union select owner from f
  union select json_array_elements_text(roles) from p
  union select grantee from fg where grantee <> 'PUBLIC'
  union select grantee from sg where grantee <> 'PUBLIC'
),
r as (
  select ro.rolname::text as name, ro.rolsuper as super, ro.rolinherit as inherit, ro.rolcreaterole as createrole,
         ro.rolcreatedb as createdb, ro.rolcanlogin as login, ro.rolbypassrls as bypassrls,
         (select coalesce(json_agg(pg_get_userbyid(m.roleid)::text order by 1), '[]'::json) from pg_auth_members m
            where m.member = ro.oid and pg_get_userbyid(m.roleid) in (select rolname from rn)) as member_of
  from pg_roles ro where ro.rolname in (select rolname from rn) and ro.rolname !~ '^pg_'
)
select json_build_object(
  'server_version_num', current_setting('server_version_num')::int,
  'server_version', current_setting('server_version'),
  'database', current_database(),
  'schemas', (select coalesce(json_agg(nspname order by nspname), '[]'::json) from s),
  'tables', (select coalesce(json_agg(json_build_object('schema', schema, 'name', name, 'kind', kind, 'rls', rls, 'force_rls', force_rls, 'owner', owner) order by schema, name), '[]'::json) from t),
  'policies', (select coalesce(json_agg(json_build_object('schema', schema, 'table', tbl, 'name', name, 'permissive', permissive, 'roles', roles, 'cmd', cmd, 'qual', qual, 'with_check', with_check) order by schema, tbl, name), '[]'::json) from p),
  'grants', (select coalesce(json_agg(json_build_object('schema', schema, 'table', name, 'grantee', grantee, 'privilege', privilege, 'grantable', grantable) order by schema, name, grantee, privilege), '[]'::json) from g),
  'functions', (select coalesce(json_agg(json_build_object('schema', schema, 'name', name, 'args', args, 'kind', kind, 'security_definer', security_definer, 'body_md5', body_md5, 'owner', owner) order by schema, name, args), '[]'::json) from f),
  'routine_grants', (select coalesce(json_agg(json_build_object('schema', schema, 'name', name, 'grantee', grantee, 'privilege', privilege, 'grantable', grantable, 'owner', owner) order by schema, name, grantee, privilege), '[]'::json) from fg),
  'schema_grants', (select coalesce(json_agg(json_build_object('schema', schema, 'grantee', grantee, 'privilege', privilege, 'grantable', grantable, 'owner', owner) order by schema, grantee, privilege), '[]'::json) from sg),
  'outside', json_build_object(
    'policies', (select coalesce(json_agg(json_build_object('schema', pol.schemaname::text, 'table', pol.tablename::text, 'name', pol.policyname::text) order by 1), '[]'::json)
                 from pg_policies pol where pol.schemaname = any(${arr(excludeSchemas.length ? excludeSchemas : ['-'])})),
    'triggers', (select coalesce(json_agg(json_build_object('schema', n.nspname::text, 'table', c.relname::text, 'name', tg.tgname::text, 'function', pn.nspname::text || '.' || p.proname::text) order by 1), '[]'::json)
                 from pg_trigger tg join pg_class c on c.oid = tg.tgrelid join pg_namespace n on n.oid = c.relnamespace
                 join pg_proc p on p.oid = tg.tgfoid join pg_namespace pn on pn.oid = p.pronamespace
                 where not tg.tgisinternal and n.nspname = any(${arr(excludeSchemas.length ? excludeSchemas : ['-'])})
                   and pn.nspname <> all(${arr(excludeSchemas.length ? excludeSchemas : ['-'])}))
  ),
  'roles', (select coalesce(json_agg(json_build_object('name', name, 'super', super, 'inherit', inherit, 'createrole', createrole, 'createdb', createdb, 'login', login, 'bypassrls', bypassrls, 'member_of', member_of) order by name), '[]'::json) from r)
);`;
}

const qi = (s) => `"${String(s).replace(/"/g, '""')}"`;

// Exact row counts for the restored copy (only ever run against the throwaway database).
export function rowCountSql(tables) {
  const plain = tables.filter((t) => t.kind === 'r');
  if (!plain.length) return `select '{}'::json;`;
  const parts = plain.map((t) => `select ${lit(`${t.schema}.${t.name}`)} as k, count(*)::bigint as n from ${qi(t.schema)}.${qi(t.name)}`);
  return `select coalesce(json_object_agg(k, n), '{}'::json) from (${parts.join('\nunion all\n')}) x;`;
}

// Counts the rows pg_dump wrote, table by table, while the dump streams past. These are exactly the rows the
// backup holds (pg_dump reads one consistent snapshot), so drift on a busy database can't cause a false failure.
export class DumpRowCounter {
  constructor() {
    this.counts = {};
    this.current = null;
    this.partial = '';
  }
  push(chunk) {
    const text = this.partial + chunk.toString('utf8');
    const lines = text.split('\n');
    this.partial = lines.pop();
    for (const line of lines) this.line(line);
  }
  end() {
    if (this.partial) this.line(this.partial);
    this.partial = '';
    return this.counts;
  }
  line(line) {
    if (line.endsWith('\r')) line = line.slice(0, -1); // COPY data escapes CR, so a trailing one is a line ending
    if (this.current) {
      if (line === '\\.') this.current = null;
      else this.counts[this.current]++;
      return;
    }
    if (line.startsWith('COPY ') && / FROM stdin;$/.test(line)) {
      const name = parseQualifiedName(line.slice(5));
      if (name) {
        this.current = `${name.schema}.${name.name}`;
        this.counts[this.current] = this.counts[this.current] || 0;
      }
    }
  }
}

// Parses `schema.table` or `"Sch""ema"."Ta.ble"` at the start of s.
export function parseQualifiedName(s) {
  let i = 0;
  const ident = () => {
    if (s[i] === '"') {
      let out = '';
      i++;
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') {
            out += '"';
            i += 2;
            continue;
          }
          i++;
          return out;
        }
        out += s[i++];
      }
      return null;
    }
    const m = /^[A-Za-z0-9_$]+/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    return m[0];
  };
  const a = ident();
  if (a == null) return null;
  if (s[i] !== '.') return { schema: 'public', name: a };
  i++;
  const b = ident();
  if (b == null) return null;
  return { schema: a, name: b };
}

const norm = (s) => (s == null ? null : String(s).replace(/\s+/g, ' ').trim());
const key = (t) => `${t.schema}.${t.name}`;

// Compares the source manifest with the restored copy. Returns plain-words checks; any failure fails the test.
export function compareManifests(source, restored, { dumpCounts = {}, restoredCounts = {} } = {}) {
  const checks = [];
  const add = (name, ok, detail, items = []) => checks.push({ name, ok, detail, items });

  const rTables = new Map(restored.tables.map((t) => [key(t), t]));
  const missingTables = source.tables.filter((t) => !rTables.has(key(t))).map(key);
  add('tables', missingTables.length === 0,
    missingTables.length ? `${missingTables.length} of ${source.tables.length} tables and views are missing after the restore` : `all ${source.tables.length} tables and views are there`,
    missingTables);

  const plain = source.tables.filter((t) => t.kind === 'r');
  const wrongCounts = [];
  let totalRows = 0;
  for (const t of plain) {
    const want = Number(dumpCounts[key(t)] ?? 0);
    const got = restoredCounts[key(t)];
    totalRows += want;
    if (got == null || Number(got) !== want) wrongCounts.push(`${key(t)}: backup has ${want}, restored ${got == null ? 'none' : got}`);
  }
  add('rows', wrongCounts.length === 0,
    wrongCounts.length ? `row counts differ in ${wrongCounts.length} of ${plain.length} tables` : `row counts match in all ${plain.length} tables (${totalRows} rows)`,
    wrongCounts);

  const rlsLost = [];
  for (const t of source.tables) {
    const r = rTables.get(key(t));
    if (!r) continue;
    if (t.rls && !r.rls) rlsLost.push(`${key(t)}: row-level security was on, is off after the restore`);
    if (t.force_rls && !r.force_rls) rlsLost.push(`${key(t)}: FORCE row-level security was on, is off after the restore`);
  }
  const rlsOn = source.tables.filter((t) => t.rls).length;
  add('rls', rlsLost.length === 0,
    rlsLost.length ? `row-level security is off on ${rlsLost.length} tables where the source had it on` : `row-level security is still on for all ${rlsOn} tables that had it`,
    rlsLost);

  const pol = (p) => JSON.stringify([p.schema, p.table, p.name, p.permissive, [...(p.roles || [])].sort(), p.cmd, canonicalCondition(p.qual), canonicalCondition(p.with_check)]);
  const diff = (a, b, f) => {
    const sb = new Set(b.map(f));
    return a.filter((x) => !sb.has(f(x)));
  };
  const polMissing = diff(source.policies, restored.policies, pol).map((p) => `missing or changed: policy "${p.name}" on ${p.schema}.${p.table}`);
  const polExtra = diff(restored.policies, source.policies, pol)
    .filter((p) => source.tables.some((t) => t.schema === p.schema && t.name === p.table))
    .map((p) => `not in the source: policy "${p.name}" on ${p.schema}.${p.table}`);
  add('policies', polMissing.length + polExtra.length === 0,
    polMissing.length + polExtra.length ? `${polMissing.length + polExtra.length} policy differences` : `all ${source.policies.length} policies match`,
    [...polMissing, ...polExtra]);

  const gr = (g) => JSON.stringify([g.schema, g.table, g.grantee, g.privilege, !!g.grantable]);
  const inSource = (g) => source.tables.some((t) => t.schema === g.schema && t.name === g.table);
  const grMissing = diff(source.grants, restored.grants, gr).map((g) => `missing: ${g.privilege} on ${g.schema}.${g.table} to ${g.grantee}`);
  const grExtra = diff(restored.grants.filter(inSource), source.grants, gr).map((g) => `not in the source: ${g.privilege} on ${g.schema}.${g.table} to ${g.grantee}`);
  add('grants', grMissing.length + grExtra.length === 0,
    grMissing.length + grExtra.length ? `${grMissing.length + grExtra.length} grant differences` : `all ${source.grants.length} table grants match`,
    [...grMissing, ...grExtra]);

  // Function EXECUTE and schema USAGE/CREATE grants. The owner's own implicit rights are left out: ownership of a
  // schema like public can differ between servers without changing who else may use it.
  const notOwner = (g) => g.grantee !== g.owner;
  const rg = (g) => JSON.stringify([g.schema, g.name, g.grantee, g.privilege, !!g.grantable]);
  const sgk = (g) => JSON.stringify([g.schema, g.grantee, g.privilege, !!g.grantable]);
  const srcR = (source.routine_grants || []).filter(notOwner);
  const resR = (restored.routine_grants || []).filter(notOwner).filter((g) => (source.functions || []).some((f) => f.schema === g.schema && `${f.name}(${f.args})` === g.name));
  const srcS = (source.schema_grants || []).filter(notOwner);
  const resS = (restored.schema_grants || []).filter(notOwner).filter((g) => (source.schemas || []).includes(g.schema));
  const otherDiff = [
    ...diff(srcR, resR, rg).map((g) => `missing: ${g.privilege} on function ${g.schema}.${g.name} to ${g.grantee}`),
    ...diff(resR, srcR, rg).map((g) => `not in the source: ${g.privilege} on function ${g.schema}.${g.name} to ${g.grantee}`),
    ...diff(srcS, resS, sgk).map((g) => `missing: ${g.privilege} on schema ${g.schema} to ${g.grantee}`),
    ...diff(resS, srcS, sgk).map((g) => `not in the source: ${g.privilege} on schema ${g.schema} to ${g.grantee}`),
  ];
  add('other-grants', otherDiff.length === 0,
    otherDiff.length ? `${otherDiff.length} function or schema grant differences` : `all ${srcR.length} function and ${srcS.length} schema grants match`,
    otherDiff);

  const fn = (f) => JSON.stringify([f.schema, f.name, f.args, f.kind, !!f.security_definer, f.body_md5]);
  const fnMissing = diff(source.functions, restored.functions, fn).map((f) => `missing or changed: ${f.schema}.${f.name}(${f.args})`);
  add('functions', fnMissing.length === 0,
    fnMissing.length ? `${fnMissing.length} of ${source.functions.length} functions are missing or changed` : `all ${source.functions.length} functions are there and unchanged`,
    fnMissing);

  return { pass: checks.every((c) => c.ok), checks };
}
