import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { privateTempDir, writePrivateFile, removeTempDir } from '../src/tempdir.mjs';
import { isWin, root } from './helpers.mjs';

test('private temp folders are 0700 and files 0600', { skip: isWin && 'POSIX modes' }, () => {
  const d = privateTempDir('t');
  try {
    assert.equal(statSync(d).mode & 0o777, 0o700);
    const f = writePrivateFile(join(d, 'x'), 'secret');
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.throws(() => writePrivateFile(f, 'again'), /EEXIST/);
  } finally {
    removeTempDir(d);
  }
});

for (const how of ['exit', 'throw', 'SIGTERM']) {
  test(`temp folders are removed on ${how}`, { skip: isWin && how === 'SIGTERM' && 'no POSIX signals' }, () => {
    const code = `
      import { privateTempDir, writePrivateFile } from ${JSON.stringify(pathToFileURL(join(root, 'src', 'tempdir.mjs')).href)};
      const d = privateTempDir('crash');
      writePrivateFile(d + '/f', 'x');
      process.stdout.write(d + '\\n');
      ${how === 'exit' ? 'process.exit(0);' : how === 'throw' ? 'setTimeout(() => { throw new Error("boom"); }, 10);' : 'setTimeout(() => process.kill(process.pid, "SIGTERM"), 10); setTimeout(() => {}, 5000);'}
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    const dir = r.stdout.trim();
    assert.ok(dir.includes('priberry-snapshot-crash-'), r.stderr);
    assert.equal(existsSync(dir), false, `${how} left ${dir}`);
  });
}
