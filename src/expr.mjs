// PostgreSQL prints a policy's condition from its parse tree, and a dump and restore can change only how it brackets a
// chain: "(a AND b) AND c" comes back as "a AND b AND c". Both mean the same. This removes brackets inside a chain of
// one operator (AND in AND, OR in OR) and nothing else, so "(a OR b) AND c" keeps its brackets and any real change shows.

function tokens(s) {
  const out = [];
  const re = /\s+|E?'(?:[^'\\]|''|\\.)*'|"(?:[^"]|"")*"|[A-Za-z_][\w$]*|\d[\w.]*|./gsy;
  for (const m of s.matchAll(re)) if (m[0].trim()) out.push(m[0]);
  return out;
}

export function canonicalCondition(text) {
  if (text === null || text === undefined) return null;
  const t = tokens(String(text));
  let i = 0;
  const parse = () => {
    const list = [];
    while (i < t.length) {
      const x = t[i++];
      if (x === '(') list.push(parse());
      else if (x === ')') return list;
      else list.push(x);
    }
    return list;
  };
  const root = parse();
  if (i < t.length) return t.join(' ');
  // The one operator that joins this level, or null if it is anything else.
  const joins = (l) => {
    const words = l.filter((x) => typeof x === 'string').map((x) => (/^[a-z]+$/i.test(x) ? x.toUpperCase() : x));
    if (words.some((w) => ['NOT', 'CASE', 'WHEN', 'SELECT', 'WHERE', ',', 'BETWEEN'].includes(w))) return null;
    const and = words.includes('AND');
    const or = words.includes('OR');
    return and === or ? null : and ? 'AND' : 'OR';
  };
  const isOp = (x, op) => x === undefined || (typeof x === 'string' && x.toUpperCase() === op);
  const flat = (l) => {
    let list = l.map((x) => (Array.isArray(x) ? flat(x) : x));
    while (list.length === 1 && Array.isArray(list[0])) list = list[0];
    const op = joins(list);
    return op ? list.flatMap((x, k) => (Array.isArray(x) && joins(x) === op && isOp(list[k - 1], op) && isOp(list[k + 1], op) ? x : [x])) : list;
  };
  const show = (l) => l.map((x) => (Array.isArray(x) ? `( ${show(x)} )` : x)).join(' ');
  return show(flat(root));
}
