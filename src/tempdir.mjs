// A private temp folder per run: created 0700, files in it 0600, removed on exit, on Ctrl-C and on a crash.
// What can't be removed: a hard kill (kill -9, power loss). The folder name starts with "priberry-snapshot-"
// so `snapshot doctor` and the README can tell owners where to look.
import { mkdtempSync, rmSync, writeFileSync, chmodSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dirs = new Set();
const cleanups = new Set();
let hooked = false;

function cleanupAll() {
  for (const fn of [...cleanups]) {
    try {
      fn();
    } catch {}
  }
  cleanups.clear();
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
  dirs.clear();
}

function hook() {
  if (hooked) return;
  hooked = true;
  process.on('exit', cleanupAll);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      cleanupAll();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    });
  }
  // An uncaught exception still emits 'exit', so cleanupAll runs then too.
}

export function privateTempDir(label = 'run') {
  hook();
  const d = mkdtempSync(join(tmpdir(), `priberry-snapshot-${label}-`));
  try {
    chmodSync(d, 0o700);
  } catch {}
  dirs.add(d);
  return d;
}

export function writePrivateFile(path, content) {
  // Create with 0600 from the start (no window where it is world-readable), then write.
  const fd = openSync(path, 'wx', 0o600);
  closeSync(fd);
  writeFileSync(path, content, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {}
  return path;
}

export function removeTempDir(d) {
  try {
    rmSync(d, { recursive: true, force: true });
  } catch {}
  dirs.delete(d);
}

// Run fn on exit, crash or signal (for stopping a throwaway database).
export function onCleanup(fn) {
  hook();
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

export function runCleanupsForTests() {
  cleanupAll();
}
