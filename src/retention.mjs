// Which backups to keep: the newest backup of each of the last N days that have a backup, of the last M ISO
// weeks, and of the last K calendar months (all in UTC). Periods count only when they have a backup, so a
// week without backups never pushes older copies out early. Three more rules on top:
//   - the newest backup is always kept;
//   - the newest backup that passed a restore test is always kept;
//   - nothing is deleted when keep counts are all zero (that is a mistake, not a policy).
import { backupTime, isBackupName } from './names.mjs';

export function dayKey(d) {
  return d.toISOString().slice(0, 10);
}

export function monthKey(d) {
  return d.toISOString().slice(0, 7);
}

// ISO 8601 week, e.g. 2026-W52. Monday is the first day; week 1 has the year's first Thursday.
export function weekKey(d) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function planRetention(names, { daily = 7, weekly = 4, monthly = 6, protect = [] } = {}) {
  const list = names
    .filter(isBackupName)
    .map((name) => ({ name, time: backupTime(name) }))
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0)); // newest first
  const reasons = new Map(list.map((b) => [b.name, []]));
  if (!list.length) return { keep: [], remove: [], reasons: {} };

  const rule = (count, keyFn, label) => {
    if (!(count > 0)) return;
    const seen = new Set();
    for (const b of list) {
      const k = keyFn(b.time);
      if (seen.has(k)) continue;
      if (seen.size >= count) break;
      seen.add(k);
      reasons.get(b.name).push(`${label} ${k}`);
    }
  };
  rule(daily, dayKey, 'daily');
  rule(weekly, weekKey, 'weekly');
  rule(monthly, monthKey, 'monthly');
  reasons.get(list[0].name).push('newest');
  for (const p of protect) if (reasons.has(p)) reasons.get(p).push('newest restore-tested');

  const nothingConfigured = !(daily > 0) && !(weekly > 0) && !(monthly > 0);
  const keep = list.filter((b) => nothingConfigured || reasons.get(b.name).length).map((b) => b.name);
  const remove = list.filter((b) => !keep.includes(b.name)).map((b) => b.name);
  return { keep, remove, reasons: Object.fromEntries(reasons) };
}
