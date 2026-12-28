// Backup names carry their time, so retention and "newest" never depend on a storage service's clock.
//   snapshot-20261222T031500.123Z-a1b2c3-0f1e2d3c.pbsnap   (milliseconds, so two backups in one second still sort by time)
// The last part says which database it is a copy of, as a short hash. Without it, two databases backed up to one
// folder would share one retention plan, and the copies of one would push out the copies of the other.
// Backups made before 0.2.4 don't have it.
import { createHash, randomBytes } from 'node:crypto';

const RE = /^snapshot-(\d{8}T\d{6}(?:\.\d{3})?Z)-([0-9a-f]{6})(?:-([0-9a-f]{8}))?\.pbsnap$/;

export function backupName(date = new Date(), suffix = randomBytes(3).toString('hex'), tag = null) {
  const t = date.toISOString().replace(/[-:]/g, '');
  return `snapshot-${t}-${suffix}${tag ? `-${tag}` : ''}.pbsnap`;
}

// The database a backup is of, or null for one made before 0.2.4.
export function backupTag(name) {
  return RE.exec(name)?.[3] ?? null;
}

// Same database, same tag, however it is reached: Supabase's direct and pooler addresses share the project's ref, and
// Neon's pooled address only adds "-pooler". If an address changes in a way we don't know, the tag changes too, and
// the older copies are then left alone, never deleted.
export function databaseTag({ host, port, user, database }) {
  const h = String(host).toLowerCase();
  const direct = /^db\.([a-z0-9]+)\.supabase\./.exec(h);
  const pooled = /pooler\.supabase\.com$/.test(h) && /\.([a-z0-9]+)$/.exec(String(user));
  const ref = direct?.[1] ?? pooled?.[1];
  const id = ref ? `supabase:${ref}/${database}` : `${h.replace(/^(ep-[a-z0-9-]+?)-pooler\./, '$1.')}:${port}/${database}`;
  return createHash('sha256').update(id).digest('hex').slice(0, 8);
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
