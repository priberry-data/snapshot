// Reads the source database's connection string from an environment variable or a file the owner names,
// registers every part of it for redaction, and turns it into libpq environment variables for pg_dump and psql.
// The connection string never goes on a command line (other users on the machine can read command lines).
import { readFileSync } from 'node:fs';
import { registerSecret, SnapshotError } from './redact.mjs';

export const DEFAULT_DB_ENV = 'SNAPSHOT_DATABASE_URL';

export function readConnectionString({ dbUrlFile, dbEnv, env = process.env } = {}) {
  let raw;
  if (dbUrlFile) {
    try {
      raw = readFileSync(dbUrlFile, 'utf8').trim();
    } catch (e) {
      throw new SnapshotError(`Could not read the connection-string file (${e.code || 'error'}).`, { code: 'no-db' });
    }
  } else {
    const name = dbEnv || DEFAULT_DB_ENV;
    raw = env[name];
    if (!raw) {
      throw new SnapshotError(`No database to back up. Put the connection string in the ${name} environment variable, or in a file and pass --db-url-file <file>.`, { code: 'no-db', exitCode: 2 });
    }
    raw = raw.trim();
  }
  registerSecret(raw);
  return parseConnectionString(raw);
}

export function parseConnectionString(raw) {
  registerSecret(raw);
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new SnapshotError('The connection string is not a postgres:// or postgresql:// URL.', { code: 'bad-db' });
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new SnapshotError('The connection string is not a postgres:// or postgresql:// URL.', { code: 'bad-db' });
  }
  const password = u.password ? safeDecode(u.password) : '';
  if (password) {
    registerSecret(password);
    registerSecret(u.password);
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = u.port || '5432';
  const user = safeDecode(u.username || '');
  const database = safeDecode((u.pathname || '/').slice(1)) || 'postgres';
  const params = Object.fromEntries(u.searchParams.entries());
  for (const k of Object.keys(params)) if (/pass|key|secret|token/i.test(k)) registerSecret(params[k]);
  const supabase = /\.supabase\.(co|com|net)$/i.test(host);
  const pooler = /pooler\.supabase\.com$/i.test(host);
  return { host, port, user, database, password, params, supabase, pooler, transactionPooler: pooler && port === '6543' };
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// Environment for a libpq child process. Starts from a minimal copy of the parent's environment (PATH and
// locale), never the parent's PG* variables, so nothing else leaks in.
export function libpqEnv(conn, { readOnly = true, base = process.env } = {}) {
  const env = {};
  for (const k of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']) {
    if (base[k] != null) env[k] = base[k];
  }
  env.PGHOST = conn.host;
  env.PGPORT = String(conn.port);
  if (conn.user) env.PGUSER = conn.user;
  env.PGDATABASE = conn.database;
  if (conn.password) env.PGPASSWORD = conn.password;
  env.PGCONNECT_TIMEOUT = '20';
  env.PGAPPNAME = 'priberry-snapshot';
  const ssl = conn.params?.sslmode || (conn.supabase ? 'require' : null);
  if (ssl) env.PGSSLMODE = ssl;
  if (conn.params?.sslrootcert) env.PGSSLROOTCERT = conn.params.sslrootcert;
  // No ~/.pgpass, no service file: only what the owner gave us.
  env.PGPASSFILE = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.PGSERVICEFILE = process.platform === 'win32' ? 'NUL' : '/dev/null';
  if (readOnly) env.PGOPTIONS = '-c default_transaction_read_only=on';
  return env;
}
