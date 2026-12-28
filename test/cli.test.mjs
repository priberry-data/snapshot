import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, rm, fakeBin, writeFakeConfig, baseEnv, runBin, runMain, here, isWin } from './helpers.mjs';
import { Readable } from 'node:stream';
import { scheduleText } from '../src/schedule.mjs';
import { runBackup } from '../src/backup.mjs';
import { localStore } from '../src/storage/local.mjs';

const PASSWORD = 'Pa$$w0rd/with@odd:chars';
const URL = `postgresql://postgres.abcdefgh:${encodeURIComponent(PASSWORD)}@db.abcdefgh.supabase.co:5432/postgres`;
const BANNED = /\b(safe|safely|safety|secure|securely|guarantee|guaranteed|guarantees)\b/i;

function setup(label) {
  const d = tmp(label);
  mkdirSync(join(d, 'pgbin'));
  const log = join(d, 'calls.log');
  const fake = { FAKE_LOG: log, FAKE_DUMP: join(here, 'fakes', 'sample-dump.sql'), FAKE_CATALOG: join(here, 'fakes', 'sample-catalog.json') };
  const bin = fakeBin(join(d, 'pgbin'), fake);
  const env = baseEnv({ SNAPSHOT_PG_BIN: bin, SNAPSHOT_STATE_DIR: join(d, 'state'), SNAPSHOT_DATABASE_URL: URL });
  return { d, env, log, bin, fake };
}

async function keygen(d, env) {
  const r = await runMain(['keygen', '--out', join(d, 'snapshot.key')], env);
  assert.equal(r.code, 0, r.stderr);
  return join(d, 'snapshot.key');
}

test('keygen writes a 0600 key file, never prints the key, and refuses to overwrite', async () => {
  const d = tmp('keygen');
  try {
    const r = await runMain(['keygen', '--out', join(d, 'k', 'snapshot.key')], baseEnv());
    assert.equal(r.code, 0);
    const text = readFileSync(join(d, 'k', 'snapshot.key'), 'utf8');
    const b64 = text.split('\n')[1];
    assert.ok(!r.stdout.includes(b64) && !r.stderr.includes(b64));
    if (!isWin) assert.equal(statSync(join(d, 'k', 'snapshot.key')).mode & 0o777, 0o600);
    const again = await runMain(['keygen', '--out', join(d, 'k', 'snapshot.key')], baseEnv());
    assert.equal(again.code, 2);
    assert.equal(readFileSync(join(d, 'k', 'snapshot.key'), 'utf8'), text);
  } finally {
    rm(d);
  }
});

test('pg_dump failing with the password in its output: nothing leaks, in words or JSON', { skip: isWin && 'fake programs are shell scripts' }, async () => {
  const { d, env, log, bin, fake } = setup('leak');
  writeFakeConfig(bin, { ...fake, FAKE_FAIL: 'pg_dump' });
  try {
    const key = await keygen(d, env);
    for (const json of [false, true]) {
      const r = runBin(['backup', '--to', join(d, 'out'), '--key-file', key, ...(json ? ['--json'] : [])], env);
      assert.equal(r.code, 1, r.stderr + r.stdout);
      const all = r.stdout + r.stderr;
      assert.match(all, /pg_dump/);
      for (const s of [PASSWORD, encodeURIComponent(PASSWORD), URL, 'abcdefgh:Pa']) assert.ok(!all.includes(s), `leaked ${s}:\n${all}`);
      if (json) assert.equal(JSON.parse(r.stdout).ok, false);
    }
    // The connection string never went on a command line; the password went only in PGPASSWORD.
    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(calls.length >= 2);
    for (const c of calls) {
      assert.ok(!JSON.stringify(c.args).includes(PASSWORD) && !JSON.stringify(c.args).includes('supabase.co'), JSON.stringify(c.args));
      assert.equal(c.env.PGPASSWORD, PASSWORD);
      assert.equal(c.env.PGOPTIONS, '-c default_transaction_read_only=on');
      assert.equal(c.env.PGSSLMODE, 'require');
    }
    // Nothing half-written is left.
    assert.deepEqual(existsSync(join(d, 'out')) ? readdirSync(join(d, 'out')) : [], []);
  } finally {
    rm(d);
  }
});

test('backup with fake pg programs: encrypted file, Supabase scope, not tested, then retention', { skip: isWin && 'fake programs are shell scripts' }, async () => {
  const { d, env, log } = setup('backup');
  try {
    const key = await keygen(d, env);
    const r = await runMain(['backup', '--to', join(d, 'out'), '--key-file', key, '--json'], env);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.restoreTest, 'not tested');
    assert.equal(j.rows, 5);
    assert.equal(j.supabase, true);
    const files = readdirSync(join(d, 'out'));
    assert.equal(files.length, 1);
    const bytes = readFileSync(join(d, 'out', files[0]));
    assert.ok(!bytes.includes(Buffer.from('carol')) && !bytes.includes(Buffer.from('orders')));
    if (!isWin) assert.equal(statSync(join(d, 'out', files[0])).mode & 0o777, 0o600);
    const dumpCall = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((c) => c.prog === 'pg_dump');
    assert.ok(dumpCall.args.includes('--exclude-schema=auth') && dumpCall.args.includes('--exclude-schema=storage'));
    assert.ok(dumpCall.args.includes('--no-subscriptions'));

    const words = await runMain(['list', '--from', join(d, 'out')], env);
    assert.match(words.stdout, /not tested/);
    assert.doesNotMatch(words.stdout, /passed|good|ok\b/i);

    const plain = await runMain(['backup', '--to', join(d, 'out'), '--key-file', key, '--keep-daily', '1', '--keep-weekly', '0', '--keep-monthly', '0'], env);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /Restore test: not tested/);
    assert.equal(readdirSync(join(d, 'out')).length, 1); // same day: the older copy was removed
    assert.doesNotMatch(plain.stdout + plain.stderr, BANNED);
  } finally {
    rm(d);
  }
});

test("Supabase's transaction pooler is refused with a plain explanation", async () => {
  const d = tmp('pooler');
  try {
    const env = baseEnv({ SNAPSHOT_DATABASE_URL: 'postgresql://postgres.ref:pw-pw-pw@aws-0-eu-west-1.pooler.supabase.com:6543/postgres' });
    const key = await keygen(d, env);
    const r = await runMain(['backup', '--to', join(d, 'o'), '--key-file', key], env);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /transaction pooler/);
    assert.ok(!r.stderr.includes('pw-pw-pw'));
  } finally {
    rm(d);
  }
});

test('verify with no backups, or with nothing to restore into, never says good', async () => {
  const d = tmp('verify');
  try {
    const env = baseEnv({ SNAPSHOT_STATE_DIR: join(d, 's') });
    const key = await keygen(d, env);
    mkdirSync(join(d, 'empty'));
    const r = await runMain(['verify', '--from', join(d, 'empty'), '--key-file', key, '--json'], env);
    assert.notEqual(r.code, 0);
    const j = JSON.parse(r.stdout);
    assert.notEqual(j.result, 'pass');
    const w = await runMain(['verify', '--from', join(d, 'empty'), '--key-file', key], env);
    assert.match(w.stderr, /Restore test: not tested/);
  } finally {
    rm(d);
  }
});

test('a wrong key on verify: a plain message, recorded as failed, never as passed', { skip: isWin && 'fake programs are shell scripts' }, async () => {
  const { d, env } = setup('wrongkey');
  try {
    const key = await keygen(d, env);
    assert.equal((await runMain(['backup', '--to', join(d, 'out'), '--key-file', key], env)).code, 0);
    writeFileSync(join(d, 'other.key'), readFileSync(key, 'utf8').replace(/\n(.)/, (m, c) => `\n${c === 'A' ? 'B' : 'A'}`));
    const r = await runMain(['verify', '--from', join(d, 'out'), '--key-file', join(d, 'other.key'), '--json'], env);
    const j = JSON.parse(r.stdout);
    assert.notEqual(j.result, 'pass');
    assert.match(JSON.stringify(j), /different key/);
    const l = await runMain(['list', '--from', join(d, 'out'), '--json'], env);
    assert.notEqual(JSON.parse(l.stdout).backups[0].restoreTest.status, 'passed');
  } finally {
    rm(d);
  }
});

test('no output uses the words safe, secure or guaranteed', async () => {
  const d = tmp('words');
  try {
    const env = baseEnv({ SNAPSHOT_STATE_DIR: join(d, 's') });
    const outputs = [];
    for (const args of [['--help'], ['schedule'], ['schedule', '--to', './b', '--at', '04:05'], ['schedule', '--json'], ['doctor'], ['backup'], ['backup', '--to', 'gdrive:x'], ['verify', '--from', join(d, 'none')], ['find'], ['nope'], ['keygen']]) {
      const r = await runMain(args, env);
      outputs.push(r.stdout + r.stderr);
    }
    const t = scheduleText({});
    outputs.push(t.githubActions, t.crontab, t.windowsTaskScheduler);
    for (const f of readdirSync(join(here, '..', 'src'), { recursive: true }).filter((f) => String(f).endsWith('.mjs'))) {
      // Every string literal a user could see.
      const src = readFileSync(join(here, '..', 'src', String(f)), 'utf8');
      for (const m of src.matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)) outputs.push(m[2]);
    }
    for (const o of outputs) assert.doesNotMatch(o, BANNED, o.slice(0, 300));
  } finally {
    rm(d);
  }
});

test('schedule prints and installs nothing', async () => {
  const r = await runMain(['schedule', '--to', 's3://bkt/app', '--json'], baseEnv());
  const j = JSON.parse(r.stdout);
  assert.equal(j.installed, false);
  assert.match(j.githubActions, /cron: "17 3 \* \* \*"/);
  assert.match(j.crontab, /^17 3 \* \* \* /m);
  assert.match(j.windowsTaskScheduler, /Register-ScheduledTask/);
  assert.match(j.githubActions, /cancel-in-progress: false/);
});

test('list, find and verify say so when the folder is not there, and an empty folder is still fine', async () => {
  const d = tmp('nofolder');
  try {
    const env = baseEnv({ SNAPSHOT_STATE_DIR: join(d, 'state') });
    const gone = join(d, 'typo');
    const file = join(d, 'file.txt');
    writeFileSync(file, 'x');
    for (const where of [gone, file]) for (const args of [['list'], ['list', '--json'], ['find', 'abc', '--key-file', file], ['verify', '--key-file', file]]) {
      const r = await runMain([...args, '--from', where], env);
      assert.equal(r.code, 2, `${args} ${r.stdout}${r.stderr}`);
      assert.match(r.stdout + r.stderr, /There is no folder at/);
    }
    const empty = await runMain(['list', '--from', d], env);
    assert.equal(empty.code, 0);
    assert.match(empty.stdout, /No backups in/);
  } finally {
    rm(d);
  }
});

test('two databases in one folder: neither pushes out the other\'s copies, and copies from before tags stay', { skip: isWin && 'fake programs are shell scripts' }, async () => {
  const { d, env } = setup('two');
  try {
    const keyFile = await keygen(d, env);
    const store = localStore(join(d, 'b'));
    const B = { ...env, SNAPSHOT_DATABASE_URL: 'postgresql://postgres:x@db.zyxwvuts.supabase.co:5432/postgres' };
    const old = 'snapshot-20261101T031700.000Z-abcdef.pbsnap';
    await store.put(old, Readable.from([Buffer.from('x')]));
    const mine = { a: [], b: [] };
    let last;
    for (let day = 1; day <= 12; day++) {
      mine.a.push((await runBackup({ keyFile }, { store, env, now: new Date(Date.UTC(2026, 11, day, 3, 17)) })).backup);
      last = await runBackup({ keyFile }, { store, env: B, now: new Date(Date.UTC(2026, 11, day, 3, 20)) });
      mine.b.push(last.backup);
    }
    const left = readdirSync(join(d, 'b'));
    // Each keeps the last 7 days and the end of the week before (Sunday 6 December is already one of the 7).
    for (const k of ['a', 'b']) assert.deepEqual(mine[k].filter((n) => left.includes(n)), mine[k].slice(-7), k);
    assert.ok(left.includes(old));
    assert.equal(last.pruned.otherDatabases, 7);
    assert.equal(last.pruned.unnamed, 1);
    const words = await runMain(['backup', '--to', join(d, 'b'), '--key-file', keyFile], env);
    assert.match(words.stdout, /7 backups of another database are in this folder.*\n.*1 backups made before Snapshot 0\.2\.4/);
  } finally { rm(d); }
});
