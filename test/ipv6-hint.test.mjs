// Supabase's direct host has only an IPv6 address. On a network without IPv6 psql's own words don't say what to do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { readCatalog, scopeFor } from '../src/backup.mjs';
import { readConnectionString } from '../src/pgconn.mjs';
import { tmp, rm, isWin } from './helpers.mjs';

test('no IPv6: the message names the session pooler, only for the direct Supabase host', { skip: isWin ? 'uses a shell script as psql' : false }, async () => {
  const d = tmp('ipv6');
  const psql = join(d, 'psql');
  const say = (m) => { writeFileSync(psql, `#!/bin/sh\ncat >/dev/null\necho '${m}' >&2\nexit 2\n`); chmodSync(psql, 0o755); };
  const fail = async (url) => {
    const conn = readConnectionString({ env: { SNAPSHOT_DATABASE_URL: url } });
    return readCatalog({ psql, conn, scope: scopeFor(conn, {}), env: process.env }).then(() => assert.fail('it should fail'), (e) => e);
  };
  try {
    const direct = 'postgresql://postgres:fake@db.abcdefghijklmnopqrst.supabase.co:5432/postgres';
    say('connection to server at "db.x.supabase.co" (2600::1), port 5432 failed: Network is unreachable');
    assert.match((await fail(direct)).hint, /session pooler/);
    assert.equal((await fail('postgresql://u:fake@db.example.com:5432/x')).hint, undefined);
    say('password authentication failed');
    assert.equal((await fail(direct)).hint, undefined);
  } finally { rm(d); }
});
