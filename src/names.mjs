// Backup names carry their time, so retention and "newest" never depend on a storage service's clock.
//   snapshot-20261222T031500.123Z-a1b2c3.pbsnap   (milliseconds, so two backups in one second still sort by time)
import { randomBytes } from 'node:crypto';

const RE = /^snapshot-(\d{8}T\d{6}(?:\.\d{3})?Z)-([0-9a-f]{6})\.pbsnap$/;

export function backupName(date = new Date(), suffix = randomBytes(3).toString('hex')) {
  const t = date.toISOString().replace(/[-:]/g, '');
  return `snapshot-${t}-${suffix}.pbsnap`;
}

export function isBackupName(name) {
  return RE.test(name);
}

export function backupTime(name) {
  const m = RE.exec(name);
  if (!m) return null;
  const s = m[1];
  const ms = s.length > 16 ? s.slice(15, 19) : '';
  return new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}${ms}Z`);
}

export function newestFirst(names) {
  return [...names].filter(isBackupName).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}
