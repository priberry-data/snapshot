// Fake pg_dump / psql for tests (not used on Windows, where programs must be .exe).
// Behaviour comes from FAKE_* variables; every call appends its argv and libpq env to FAKE_LOG.
import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

const prog = process.env.FAKE_PROG || basename(process.argv[1]).replace(/\.mjs$/, '');
// Snapshot gives child programs a minimal environment, so settings come from a file next to the wrapper.
const cfg = process.env.FAKE_CONFIG ? JSON.parse(readFileSync(process.env.FAKE_CONFIG, 'utf8')) : {};
for (const [k, v] of Object.entries(cfg)) process.env[k] = v;
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write(`${prog} (PostgreSQL) ${process.env.FAKE_PG_VERSION || '17.2'}\n`);
  process.exit(0);
}
if (process.env.FAKE_LOG) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('PG')));
  appendFileSync(process.env.FAKE_LOG, JSON.stringify({ prog, args, env }) + '\n');
}
if (process.env.FAKE_FAIL === prog) {
  // Like a real libpq error that echoes what it was given.
  process.stderr.write(`${prog}: error: connection to server failed: argv=${JSON.stringify(args)} env=${JSON.stringify(process.env)}\n`);
  process.stderr.write(`${prog}: error: could not connect to postgresql://${process.env.PGUSER}:${process.env.PGPASSWORD}@${process.env.PGHOST}:${process.env.PGPORT}/${process.env.PGDATABASE}\n`);
  process.exit(1);
}
if (prog === 'psql') {
  let input = '';
  try { input = readFileSync(0, 'utf8'); } catch {}
  if (input.includes('json_build_object')) {
    process.stdout.write(readFileSync(process.env.FAKE_CATALOG, 'utf8').trim() + '\n');
  }
  process.exit(0);
}
if (prog === 'pg_dump') {
  process.stdout.write(readFileSync(process.env.FAKE_DUMP, 'utf8'));
  process.exit(0);
}
process.exit(0);
