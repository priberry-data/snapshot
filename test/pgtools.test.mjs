import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { requireProgram } from '../src/pgtools.mjs';
import { tmp, rm, isWin } from './helpers.mjs';

test('a program that is there but slow is not called missing', { skip: isWin ? 'uses a shell script' : false }, () => {
  const d = tmp('slow');
  try {
    const p = join(d, 'pg_other');
    writeFileSync(p, '#!/bin/sh\nexec sleep 20\n');
    chmodSync(p, 0o755);
    const env = { PATH: d };
    assert.throws(() => requireProgram('pg_other', { env, timeoutMs: 300 }), (e) => e.message.includes(`pg_other is installed (${p})`) && /busy/.test(e.hint) && e.exitCode === 3);
    assert.throws(() => requireProgram('pg_missing', { env, timeoutMs: 300 }), /pg_missing was not found/);
    writeFileSync(p, '#!/bin/sh\necho "pg_other (PostgreSQL) 18.4"\n');
    assert.equal(requireProgram('pg_other', { env }).major, 18);
  } finally { rm(d); }
});
