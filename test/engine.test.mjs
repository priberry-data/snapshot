import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { localServers, chooseEngine } from '../src/throwaway.mjs';
import { tmp, rm, isWin } from './helpers.mjs';

function fakeServer(dir, major, { server = true } = {}) {
  mkdirSync(dir, { recursive: true });
  for (const p of ['initdb', 'pg_ctl', ...(server ? ['postgres'] : [])]) {
    writeFileSync(join(dir, p), `#!/bin/sh\necho "${p} (PostgreSQL) ${major}.1"\n`);
    chmodSync(join(dir, p), 0o755);
  }
}

test('restore engine: same major first, then the closest newer; client-only folders are not servers', { skip: isWin && 'shell-script fakes' }, () => {
  const d = tmp('engine');
  try {
    fakeServer(join(d, '15'), 15);
    fakeServer(join(d, '16'), 16);
    fakeServer(join(d, '18'), 18);
    fakeServer(join(d, 'libpq'), 19, { server: false }); // like Homebrew's libpq: initdb and pg_ctl, no postgres
    const env = { PATH: [join(d, '18'), join(d, 'libpq'), join(d, '15'), join(d, '16')].join(':') };
    // Only the fakes (the runner may have its own PostgreSQL in /usr/lib/postgresql, which Snapshot also looks in).
    assert.deepEqual(localServers(env).filter((l) => l.dir.startsWith(d)).map((l) => l.major).sort(), [15, 16, 18]);
    assert.equal(chooseEngine({ sourceMajor: 15, env }).major, 15);
    assert.equal(chooseEngine({ sourceMajor: 17, env }).major, 18);
    const older = chooseEngine({ sourceMajor: 19, prefer: 'local', env });
    assert.equal(older.major, 18);
    assert.equal(older.older, true);
  } finally {
    rm(d);
  }
});
