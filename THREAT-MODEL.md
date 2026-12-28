# Snapshot threat model

_27 Dec 2026, version 0.2.1._

Snapshot runs on the owner's computer or in the owner's CI. It reads one database, writes encrypted files to
storage the owner chooses, and starts throwaway databases for restore tests. Priberry runs nothing and receives
nothing.

## 1. Assets

| # | Asset | Where it lives | Why it matters |
| --- | --- | --- | --- |
| S1 | The source database's connection string and password | env var or a file the owner names; the child's `PGPASSWORD` | Full access to the app's data |
| S2 | The backup key | the owner's key file, or `SNAPSHOT_KEY` in CI | Opens every backup |
| S3 | Storage credentials (S3, R2, B2; Supabase service-role key) | env vars | Read, replace or delete every backup; the service-role key skips all row-level security |
| S4 | The backup contents (rows, users with `--with-auth`, files) | encrypted at rest; plaintext only in memory or in a child's pipe | The app's whole data set |
| S5 | The source database itself | the owner's provider | Must never be changed by a backup tool |
| S6 | Restore-test records | `restore-tests.json` in the state folder, 0600 | A false "passed" would make an owner trust a broken backup |

## 2. Threats and what stops them

| ID | Threat | Control | Test |
| --- | --- | --- | --- |
| T1 | The connection string or password shows up in output, logs, `--json`, errors or a child's error text | Read only from env or a named file; registered for redaction on read (raw, URL-encoded, decoded; keys also as hex and base64); patterns for URLs with passwords, `password=`, JWTs, `sb_secret_`, AWS key ids, SigV4 signatures; children's stderr is never inherited, always collected and redacted; every printed line and every JSON string passes through `redact()` | `cli.test.mjs`: a fake `pg_dump` prints its argv, its whole environment and a rebuilt URL on failure; nothing leaks in words or JSON. `redact.test.mjs`. Both fail with redaction turned off (checked by mutation) |
| T2 | The connection string on a command line (visible to other users in `ps`) | libpq environment variables only, built from a minimal environment; `PGPASSFILE` and `PGSERVICEFILE` point at the null device | The fake logs argv: no password or host in it. A mutation that adds `--dbname=<url>` fails the test |
| T3 | The backup writes to the source | `PGOPTIONS=-c default_transaction_read_only=on`, the catalog read inside `BEGIN ... READ ONLY`, `pg_dump`'s own read-only snapshot; if a pooler refuses startup options, the explicit read-only transaction still holds and the output says so | Integration: a write with the backup's settings fails with "read-only transaction"; the source is unchanged after backup, verify and find |
| T4 | A restore lands on a real database | No flag or setting names a restore target. Restore functions accept only a handle from `startThrowaway()` (a `WeakSet` of this process's handles), on 127.0.0.1, not stopped, whose server answers with a random 128-bit marker set in this run; checked before every write | `restore-guard.test.mjs`: URLs, look-alike objects, remote hosts, null all refused before any program runs; the CLI's options have no target flag. Fails when the guard is mutated to accept |
| T5 | Someone with access to the storage reads a backup | AES-256-GCM, per-backup key from HKDF-SHA256 with a random salt; manifest, dump, row counts and files all inside the envelope | `crypto.test.mjs`; the integration test checks the stored file doesn't contain a known row |
| T6 | A backup is changed, cut short, reordered or swapped for an older one with different content | STREAM construction: counter nonces, last-chunk flag, header as associated data; any failure stops with "changed or damaged" | Flipped bytes in salt, nonce prefix, chunks and tag; truncation at a chunk boundary, mid-chunk and to the header; swapped chunks; appended bytes. Mutations removing the flag or the AAD fail the tests |
| T7 | Decrypted data is acted on before the whole file is authenticated | `find` shows matches only after the whole file passes; `verify` loads into the throwaway (which is discarded) and records FAIL on any error | `find.test.mjs`: a backup damaged after a matching row shows no matches. Fails when matches are kept early |
| T8 | A wrong key gives confusing errors or partial output | 8-byte key id in the header, compared before decryption: "made with a different key" | `crypto.test.mjs`, `cli.test.mjs`; mutation without the check fails |
| T9 | An untested or changed backup reads as good | Records are tied to the SHA-256 of the exact encrypted bytes; no record, a different hash, or a different size means "not tested"; records live on the owner's computer, not with the backups, so a backup can't vouch for itself; no output says "safe", "secure" or "guaranteed" | `state.test.mjs`, `cli.test.mjs` (word scan of all output and every string literal in `src/`), integration (tampered copy) |
| T10 | Retention deletes the wrong files, or everything | Deletes only names matching Snapshot's pattern that carry this database's own tag (a short hash of its address, so someone who can list the folder could confirm a guess at which database it is), only after the new backup is stored; always keeps the newest and the newest restore-tested; all-zero counts delete nothing | `retention.test.mjs` (ISO week edges, gaps, several per day); off-by-one and non-ISO-week mutations fail |
| T11 | Plaintext left in temp files | The dump streams from `pg_dump` into the cipher; no plaintext file is written, except by `export` (T18), whose job that is. Temp folders are 0700, files 0600 (created exclusively), removed on exit, uncaught errors, SIGINT, SIGTERM, SIGHUP. Throwaway servers are stopped on the same events, and a Docker one is removed with its data volume (before 0.2.1 the volume stayed) | `tempdir.test.mjs` (modes; removal on exit, throw, SIGTERM). Not covered: `kill -9` and power loss (the folders start with `priberry-snapshot-`) |
| T12 | S3 credentials leak or requests are altered in transit | SigV4 with the payload's SHA-256 signed; HTTPS only (plain http only to localhost); refusals show the S3 error code, never the response body | `sigv4.test.mjs` (AWS's four published examples); `s3.test.mjs` (a fake S3 that checks every signature and hash; a 403 whose body contains the secret doesn't leak it) |
| T13 | A malicious or broken archive inside a valid envelope | Only the key holder can make one. The reader still caps name, meta and frame sizes | `archive.test.mjs` |
| T14 | Storage download follows a redirect to another host with the service-role key | `redirect: 'error'` on every Storage request; https only | not tested against real Supabase |
| T16 | A restore test passes although parts of the backup didn't load | Load errors are classified: only ones naming Supabase's own schemas, unavailable extensions, newer-server settings or Supabase's built-in roles are expected; any other failed statement fails the test | `restore-guard.test.mjs`; a mutation that tolerates everything fails it. Integration: a foreign key to `auth.users` is listed as expected and the test still passes. A foreign key to a stand-in view is expected only when that schema is left out of the backup |
| T17 | Owner-written objects on Supabase's own tables (policies on `storage.objects`, triggers on `auth.users`) silently missing from backups | Listed by name in the manifest, the backup output and the verify output as NOT IN THIS BACKUP | Integration (a policy on `storage.objects`, the sign-up trigger on `auth.users`) |
| T18 | `export` writes decrypted data where others can read it, over other files, outside its folder, or from a damaged backup | Only to a new or empty folder the owner names; folders 0700 and files 0600, created exclusively; a `.gitignore` of `*`; written under a temporary name and renamed only after the whole backup is authenticated, removed on any error or signal; a stored file's path is used only if every part is an ordinary name, otherwise it gets a number; it opens no connection and says the files are not encrypted. Windows keeps the parent folder's permissions | `export.test.mjs`: modes, `..`, absolute, backslash and reserved names, collisions, damaged, cut-short and incomplete backups, a folder with files in it. Integration: the written steps restore an identical database |
| T15 | The key is lost | Can't be mitigated by Snapshot; `keygen` says to keep a second copy, never overwrites a key file, and warns when the key file is readable by others | `cli.test.mjs` (0600, no overwrite, key never printed) |

## 3. Out of scope, and known gaps

- A compromised owner computer or CI runner: it has the key and the connection string.
- The `SNAPSHOT_KEY` CI path puts the key in the CI provider's secret store; `schedule` says so.
- The backup's own size and timing are visible to whoever holds the storage.
- Throwaway servers bind 127.0.0.1 with a random password; another local user could try to connect while it runs.
- The Docker path pulls `postgres:<major>-alpine` by tag, not digest (there is no digest for "the latest of every
  major"). The local-programs path is preferred when available.
- Restore-test records can be edited by anyone who can write the owner's state folder.
- Not yet run: a real Supabase project (pooler behaviour, `sb_secret_` keys for Storage).
