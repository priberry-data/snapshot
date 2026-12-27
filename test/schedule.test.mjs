// Runs the printed setups the way a scheduler would: almost no environment, and nothing made beforehand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scheduleText, programDirs } from '../src/schedule.mjs';
import { VERSION } from '../src/version.mjs';
import { tmp, rm, isWin, BIN } from './helpers.mjs';

function setup() {
  const d = tmp("sched ule'%x"); // a space, a quote and a percent sign: each breaks a careless line
  const bin = join(d, 'npm bin');
  const home = join(d, 'home');
  mkdirSync(bin);
  mkdirSync(join(home, '.config', 'priberry-snapshot'), { recursive: true });
  return { d, bin, home };
}

test('cron: the printed line finds snapshot, makes its log folder and says when it fails', { skip: isWin ? 'cron is for Mac and Linux' : false }, () => {
  const { d, bin, home } = setup();
  try {
    writeFileSync(join(bin, 'snapshot'), `#!/bin/sh\necho "ran: $*"\necho "url: $SNAPSHOT_DATABASE_URL"\nexit \${FAIL:-0}\n`);
    chmodSync(join(bin, 'snapshot'), 0o755);
    writeFileSync(join(home, '.config', 'priberry-snapshot', 'env'), "export SNAPSHOT_DATABASE_URL='postgresql://x'\n");
    const t = scheduleText({ to: join(d, 'my backups'), hour: 23, minute: 45, env: { PATH: `${bin}:${dirname(process.execPath)}` } }).crontab;
    const lines = t.split('\n').filter((l) => /^\d+ \d+ \* \* [*0] /.test(l));
    assert.deepEqual(lines.map((l) => l.split(' ').slice(0, 5).join(' ')), ['45 23 * * *', '15 0 * * 0']);
    // cron itself turns \% into %; an unescaped % would cut the line.
    const asCron = (l) => { const c = l.split(' ').slice(5).join(' '); assert.doesNotMatch(c, /(^|[^\\])%/); return c.replace(/\\%/g, '%'); };
    const sh = (c, extra = {}) => spawnSync('/bin/sh', ['-c', c], { cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin', ...extra }, encoding: 'utf8' });
    const log = join(home, '.local/state/priberry-snapshot/cron.log');
    assert.ok(!existsSync(log));
    const ok = sh(asCron(lines[0]));
    assert.equal(ok.stdout + ok.stderr, '');
    assert.equal(readFileSync(log, 'utf8'), `ran: backup --to ${join(d, 'my backups')} --key-file ${home}/.config/priberry-snapshot/snapshot.key\nurl: postgresql://x\n`);
    assert.match(sh(asCron(lines[1])).stdout + readFileSync(log, 'utf8'), /ran: verify --from /);
    assert.match(sh(asCron(lines[0]), { FAIL: '1' }).stdout, /the backup FAILED\. See .*cron\.log/);
    // The line to try by hand does the same thing.
    const before = readFileSync(log, 'utf8').length;
    const now = sh(t.split('\n').find((l) => l.startsWith('env -i ')));
    assert.equal(now.stdout + now.stderr, '');
    assert.ok(readFileSync(log, 'utf8').length > before);
  } finally { rm(d); }
});

test('Windows: the printed task runs snapshot and makes its log folder', { skip: isWin ? false : 'needs cmd.exe and PowerShell' }, () => {
  const { d, bin, home } = setup();
  try {
    writeFileSync(join(bin, 'snapshot.cmd'), '@echo ran: %*\r\n');
    const t = scheduleText({ to: join(home, 'my backups'), env: { Path: bin } }).windowsTaskScheduler;
    const env = { ...process.env, LOCALAPPDATA: join(home, 'local app'), Path: `${bin};${process.env.Path || process.env.PATH}` };
    delete env.PATH;
    // Only the $action line: it is built by PowerShell and run by cmd.exe as the scheduler does. Nothing is registered.
    const line = t.split('\n').find((l) => l.startsWith('$action'));
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${line}; Start-Process -FilePath $action.Execute -ArgumentList $action.Arguments -Wait -NoNewWindow`], { env, encoding: 'utf8' });
    const log = join(home, 'local app', 'priberry-snapshot', 'task.log');
    assert.ok(existsSync(log), ps.stdout + ps.stderr);
    assert.match(readFileSync(log, 'utf8'), /ran: backup --to ".*my backups"/);
  } finally { rm(d); }
});

test('GitHub Actions installs this version and passes the region; without an install it says to install', () => {
  const t = scheduleText({ env: { PATH: '' } });
  assert.ok(t.githubActions.includes(`@priberry/snapshot@${VERSION} `));
  assert.match(t.githubActions, /SNAPSHOT_S3_REGION: \$\{\{ secrets\.SNAPSHOT_S3_REGION \}\}/);
  assert.match(t.crontab, /npm install -g @priberry\/snapshot/);
  assert.deepEqual(programDirs({ PATH: resolve(dirname(BIN), '..', 'node_modules', '.bin') }), { installed: false, dirs: [] });
});

test('the GitHub file says what works there: session pooler, newest client, a restore test, never a local folder', () => {
  const g = scheduleText({ to: 's3://bkt/my app', env: { PATH: '' } }).githubActions;
  assert.match(g, /SESSION POOLER/);
  assert.doesNotMatch(g, /postgresql-client-\d/);
  assert.match(g, /snapshot backup --to "s3:\/\/bkt\/my app"\n/);
  assert.match(g, /snapshot verify --from "s3:\/\/bkt\/my app"\n/);
  const local = scheduleText({ to: './backups', env: { PATH: '' } }).githubActions;
  assert.match(local, /backup --to "s3:\/\/CHANGE-ME\/backups"/);
  assert.match(local, /AWS_ACCESS_KEY_ID: /);
});
