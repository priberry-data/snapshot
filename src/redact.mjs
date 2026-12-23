// Everything the tool prints, logs or throws passes through redact().
// Secrets are registered as soon as they are read (connection strings, passwords, keys, S3 secrets),
// and every spelling of them is removed: raw, URL-encoded, and for binary keys hex and base64.
// Patterns catch secrets we were never told about, such as a connection string inside a child's error.

const known = new Set();

export function registerSecret(value) {
  if (value == null) return;
  if (Buffer.isBuffer(value)) {
    if (value.length === 0) return;
    for (const v of [value.toString('hex'), value.toString('base64'), value.toString('base64url')]) add(v);
    return;
  }
  const s = String(value);
  if (s.length < 4) {
    // Too short to replace without mangling ordinary words; the URL pattern still covers it in connection strings.
    return;
  }
  add(s);
}

function add(s) {
  known.add(s);
  try {
    const enc = encodeURIComponent(s);
    if (enc !== s) known.add(enc);
  } catch {}
  try {
    const dec = decodeURIComponent(s);
    if (dec !== s && dec.length >= 4) known.add(dec);
  } catch {}
}

export function clearSecretsForTests() {
  known.clear();
}

const PATTERNS = [
  // postgres://user:password@host, postgresql://..., any scheme with userinfo
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^:@\/\s]+):([^@\s]+)@/gi, (_m, scheme, user) => `${scheme}${user}:[redacted]@`],
  // password=... in libpq keyword strings
  [/\b(password|passwd|pwd)\s*=\s*('[^']*'|"[^"]*"|\S+)/gi, (_m, k) => `${k}=[redacted]`],
  // JWTs (Supabase anon and service_role keys)
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, () => '[redacted-jwt]'],
  // Supabase secret keys (sb_secret_...)
  [/\bsb_secret_[A-Za-z0-9_-]{8,}/g, () => '[redacted-key]'],
  // AWS-style access key ids
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, () => '[redacted-access-key]'],
  // Authorization headers and signatures
  [/(Authorization:\s*)(\S+\s+)?\S+/gi, (_m, h) => `${h}[redacted]`],
  [/(Signature=)[0-9a-f]{64}/gi, (_m, h) => `${h}[redacted]`],
  [/(X-Amz-Security-Token[=:]\s*)\S+/gi, (_m, h) => `${h}[redacted]`],
];

export function redact(input) {
  if (input == null) return input;
  let s = typeof input === 'string' ? input : String(input);
  // Longest first, so a password inside a longer registered URL doesn't leave the rest behind.
  const list = [...known].sort((a, b) => b.length - a.length);
  for (const secret of list) {
    if (s.includes(secret)) s = s.split(secret).join('[redacted]');
  }
  for (const [re, fn] of PATTERNS) s = s.replace(re, fn);
  return s;
}

// Deep-redacts any JSON-able value (for --json output).
export function redactDeep(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v);
    return out;
  }
  return value;
}

// An error whose message is meant for the owner. The message is redacted when it is created and again on output.
export class SnapshotError extends Error {
  constructor(message, { code = 'error', hint, exitCode = 1 } = {}) {
    super(redact(message));
    this.code = code;
    this.hint = hint ? redact(hint) : undefined;
    this.exitCode = exitCode;
  }
}
