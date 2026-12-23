// snapshot find: searches inside encrypted backups without writing anything decrypted to disk. Each backup is
// decrypted as a stream in memory and read line by line. Matches are shown only after the whole backup has
// passed its encryption check, so a changed or damaged backup never produces results.
import { openBackup } from './verify.mjs';
import { loadKey } from './crypto.mjs';
import { parseQualifiedName } from './catalog.mjs';
import { newestFirst } from './names.mjs';
import { SnapshotError } from './redact.mjs';

// Splits COPY's column list: (id, "Customer Name", total)
export function parseCopyColumns(line) {
  const open = line.indexOf('(');
  const close = line.lastIndexOf(') FROM stdin;');
  if (open < 0 || close < 0) return null;
  const s = line.slice(open + 1, close);
  const cols = [];
  let i = 0;
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === ',') i++;
    if (i >= s.length) break;
    if (s[i] === '"') {
      let out = '';
      i++;
      while (i < s.length) {
        if (s[i] === '"' && s[i + 1] === '"') {
          out += '"';
          i += 2;
        } else if (s[i] === '"') {
          i++;
          break;
        } else out += s[i++];
      }
      cols.push(out);
    } else {
      const m = /^[^,\s]+/.exec(s.slice(i));
      cols.push(m[0]);
      i += m[0].length;
    }
  }
  return cols;
}

// COPY text format escapes, for showing values.
export function copyValue(v) {
  if (v === '\\N') return null;
  return v.replace(/\\(.)/g, (_m, c) => ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '\\': '\\' })[c] ?? c);
}

export function tableMatches(filter, schema, name) {
  if (!filter) return true;
  const f = filter.toLowerCase();
  return f === name.toLowerCase() || f === `${schema}.${name}`.toLowerCase();
}

// Searches one dump stream. Returns matches: { table, row: {col: value} } for data, { line, text } for schema text.
export class DumpSearcher {
  constructor({ text, table, column, ignoreCase = true, max = 20 }) {
    this.text = String(text);
    this.needle = ignoreCase ? this.text.toLowerCase() : this.text;
    this.ignoreCase = ignoreCase;
    this.table = table;
    this.column = column;
    this.max = max;
    this.matches = [];
    this.more = 0;
    this.partial = '';
    this.lineNo = 0;
    this.copy = null;
  }
  push(chunk) {
    const t = this.partial + chunk.toString('utf8');
    const lines = t.split('\n');
    this.partial = lines.pop();
    for (const l of lines) this.line(l);
  }
  end() {
    if (this.partial) this.line(this.partial);
    this.partial = '';
  }
  hit(m) {
    if (this.matches.length < this.max) this.matches.push(m);
    else this.more++;
  }
  line(l) {
    this.lineNo++;
    if (l.endsWith('\r')) l = l.slice(0, -1);
    if (this.copy) {
      if (l === '\\.') {
        this.copy = null;
        return;
      }
      if (!this.copy.wanted) return;
      const vals = l.split('\t');
      if (this.column) {
        const idx = this.copy.cols.findIndex((c) => c.toLowerCase() === this.column.toLowerCase());
        if (idx < 0) return;
        const v = copyValue(vals[idx] ?? '\\N');
        if (v == null) return;
        if (this.ignoreCase ? v.toLowerCase() !== this.needle : v !== this.text) return;
      } else {
        const hay = this.ignoreCase ? l.toLowerCase() : l;
        if (!hay.includes(this.needle)) return;
      }
      const row = {};
      this.copy.cols.forEach((c, i) => (row[c] = copyValue(vals[i] ?? '\\N')));
      this.hit({ table: this.copy.table, row });
      return;
    }
    if (l.startsWith('COPY ') && l.endsWith(' FROM stdin;')) {
      const n = parseQualifiedName(l.slice(5));
      this.copy = { table: n ? `${n.schema}.${n.name}` : '?', cols: parseCopyColumns(l) || [], wanted: n ? tableMatches(this.table, n.schema, n.name) : !this.table };
      return;
    }
    if (this.table || this.column) return;
    const hay = this.ignoreCase ? l.toLowerCase() : l;
    if (hay.includes(this.needle)) this.hit({ line: this.lineNo, text: l.length > 300 ? `${l.slice(0, 300)}...` : l });
  }
}

export async function runFind(opts, { store, env = process.env, log = () => {} } = {}) {
  if (!opts.text) throw new SnapshotError('Say what to look for: snapshot find <text>.', { code: 'usage', exitCode: 2 });
  const key = loadKey({ keyFile: opts.keyFile, env });
  const list = await store.list();
  let names = newestFirst(list.map((b) => b.name));
  if (opts.backup) names = names.filter((n) => n === opts.backup);
  if (opts.limit) names = names.slice(0, opts.limit);
  if (!names.length) throw new SnapshotError(`No backups to search in ${store.describe()}.`, { code: 'no-backups' });
  const results = [];
  for (const name of names) {
    log(`searching ${name}`);
    const s = new DumpSearcher({ text: opts.text, table: opts.table, column: opts.column, ignoreCase: !opts.caseSensitive, max: opts.max ?? 20 });
    const files = [];
    const r = { backup: name, status: 'searched', matches: [], storageFiles: [] };
    let opened = null;
    try {
      opened = await openBackup(store, name, key);
      const { entries } = opened;
      for await (const e of entries) {
        if (e.name === 'dump.sql' || e.name === 'auth-data.sql') {
          for await (const c of e.data) s.push(c);
          s.end();
        } else if (e.name.startsWith('storage/objects/')) {
          const p = `${e.meta.bucket}/${e.meta.path}`;
          if (!opts.table && !opts.column && p.toLowerCase().includes(opts.text.toLowerCase())) files.push(p);
          for await (const _ of e.data);
        } else {
          for await (const _ of e.data);
        }
      }
      r.matches = s.matches;
      r.more = s.more;
      r.storageFiles = files;
      r.found = s.matches.length + files.length > 0;
    } catch (e) {
      r.status = e.code === 'wrong-key' ? 'wrong key' : e.code === 'tampered' || e.code === 'truncated' ? 'damaged' : 'error';
      r.error = e.message;
      r.found = false;
    } finally {
      await opened?.close();
    }
    results.push(r);
  }
  return { command: 'find', text: opts.text, table: opts.table || null, column: opts.column || null, where: store.describe(), results };
}
