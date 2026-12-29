# Snapshot

**Backups of your app's database that you can open, search and restore, and a restore test that tells you whether they actually load.**

```bash
npx @priberry/snapshot doctor     # what it can find on this computer
```

The examples below say `snapshot`. Install it once with `npm install -g @priberry/snapshot`, or write
`npx @priberry/snapshot` instead.

Snapshot dumps a Postgres database (Supabase or plain Postgres) with the official `pg_dump`, encrypts it on your
computer with a key only you hold, and writes it to storage you own: a folder, AWS S3, Cloudflare R2 or Backblaze B2.
Then `snapshot verify` restores it into a throwaway Postgres and checks that the tables, rows, row-level security,
policies, grants and functions all came back. A backup that has never been restored is reported as **not tested**.

No account and no telemetry. Snapshot doesn't send anything to Priberry. It has no npm dependencies, and runs on
Node 20 or newer on Mac, Windows and Linux.

## Why

Apps made with Lovable, Bolt, v0, Replit, Cursor or Claude Code usually sit on a Supabase or Postgres database
that nobody has ever restored. Supabase's own docs (read 22 Dec 2026):

- **Free plan: no automatic backups.** Supabase backs up Pro, Team and Enterprise projects daily. The docs tell
  Free projects to export their data regularly with the CLI's `db dump` command and keep off-site copies.
  ([Database Backups](https://supabase.com/docs/guides/platform/backups); the pricing page lists automatic backups
  as not included on Free: [supabase.com/pricing](https://supabase.com/pricing))
- **Paid plans:** daily backups are kept 7 days on Pro and 14 on Team, and are restored from the dashboard. The
  page doesn't say they can be downloaded. Point-in-time recovery is a paid add-on. (same page)
- **Storage files are not in database backups.** Only their metadata is, so a restore doesn't bring back files
  deleted since. (same page)
- **Custom roles' passwords are not in daily backups.** They have to be reset after a restore. (same page)

So an owner on Free has nothing unless they set something up. On paid plans, the docs describe restoring from the
dashboard, not a copy the owner keeps. Snapshot makes that copy, and tests it.

## Quick start for Supabase

You need `pg_dump` and `psql` from PostgreSQL, the same major version as your database or newer (the project's
Postgres version is shown in the Supabase dashboard; Snapshot also tells you if yours is too old). Snapshot finds them on PATH, in Homebrew's folders, Postgres.app, `/usr/lib/postgresql/*`
and `C:\Program Files\PostgreSQL\*`, or in `SNAPSHOT_PG_BIN`. `snapshot doctor` shows what it found.

```
Mac:      brew install libpq
Ubuntu:   sudo apt-get install postgresql-client   (the newest, from apt.postgresql.org)
Windows:  the installer from postgresql.org/download/windows ("Command Line Tools")
```

1. **Make a key.** Keep a copy somewhere other than the backups: a password manager or a USB stick. Without it,
   nobody can open the backups, including you and Priberry.

   ```
   snapshot keygen --out ~/.config/priberry-snapshot/snapshot.key
   export SNAPSHOT_KEY_FILE=~/.config/priberry-snapshot/snapshot.key
   ```

2. **Give it the connection string.** Copy the project's **session pooler** connection string (port 5432)
   from the dashboard. The direct one works too, but only on a network with IPv6. The transaction pooler (port 6543) can't run `pg_dump`, and Snapshot
   says so. Put it in an environment variable, or in a file only you can read:

   ```
   export SNAPSHOT_DATABASE_URL='postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres'
   # or: snapshot backup --db-url-file ~/.config/priberry-snapshot/db-url ...
   ```

3. **Back up, then test the backup.**

   ```
   snapshot backup --to ./backups
   snapshot verify --from ./backups
   ```

Real output from this Mac (the source was a local PostgreSQL 18 run as `--supabase`):

```
$ snapshot backup --to ./backups --supabase
Backup written: snapshot-20261222T090946Z-6897df.pbsnap
  where:    folder ./backups
  size:     12.3 KB, encrypted with AES-256-GCM before it left this computer (key id ...)
  source:   PostgreSQL 18.4 (Supabase): 2 tables and views, 2 with row-level security, 2 policies, 0 functions, 240 rows
  skipped:  Supabase's own schemas (auth, storage, realtime, _realtime, extensions, graphql, ...); sign-in users were not copied (add --with-auth)
  old copies: none removed, 1 kept

Restore test: not tested. A backup is only known to work once it has been restored.
Run: snapshot verify --from ./backups

$ snapshot verify --from ./backups
Restore test of snapshot-20261222T090946Z-6897df.pbsnap: PASS
  restored into a throwaway PostgreSQL 18 (local programs), then deleted
  ok    every statement of yours loaded
  ok    all 2 tables and views are there
  ok    row counts match in all 2 tables (240 rows)
  ok    row-level security is still on for all 2 tables that had it
  ok    all 2 policies match
  ok    all 18 table grants match
  ok    all 0 function and 1 schema grants match
  ok    all 0 functions are there and unchanged

This backup loads, and the checks above match the source at backup time. It says nothing about data the backup never held.
```

Every command also takes `--json`.

### What a Supabase backup holds

- **Your schemas** (`public` and any you made): tables, data, views, functions, triggers, row-level security
  flags, policies and grants, plus the roles those name (without passwords).
- **Not Supabase's own schemas** (`auth`, `storage`, `realtime`, `extensions`, `graphql`, `vault` and the rest).
  They come with every project. `--schema` and `--exclude-schema` change the scope.
- **Not what you wrote on Supabase's own tables.** Policies on `storage.objects` and triggers on `auth.users` (the
  usual "create a profile on sign-up" trigger) live in those schemas, so they are not in the dump. Snapshot lists
  them by name in the backup and verify output ("NOT IN THIS BACKUP") so you know to keep them in your migrations.
  The functions they call, if they are in your schemas, are backed up.
- **Sign-in users, if you ask:** `--with-auth` also copies `auth.users` and `auth.identities` (data only). They
  are not part of the restore test, and the verify output says so.
- **Storage files, if you ask:** `--with-storage` copies every bucket's file list and the files themselves, up to
  `--storage-max-mb` (1024 by default). It needs `SUPABASE_URL` and `SUPABASE_SECRET_KEY` (an `sb_secret_` key), or the
  older `SUPABASE_SERVICE_ROLE_KEY`. Files over the cap are listed and not copied, and the backup says how many. It only lists and downloads.

For plain Postgres (Neon, Railway, RDS, your own server), the same commands work. Snapshot treats a host ending
in `supabase.co` or `supabase.com` as Supabase; `--supabase` forces that.

## Where backups go

| `--to` | What you need |
| --- | --- |
| `./backups`, `/Volumes/USB/backups`, `D:\backups` | nothing; files are written as `name.partial` and renamed when complete |
| `s3://bucket/folder` (AWS S3) | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` |
| `s3://bucket/folder` (Cloudflare R2) | the same two keys (an R2 API token), `SNAPSHOT_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com`, `SNAPSHOT_S3_REGION=auto` |
| `s3://bucket/folder` (Backblaze B2) | an application key as the two keys, `SNAPSHOT_S3_ENDPOINT=https://s3.<region>.backblazeb2.com` |

Google Drive is not built yet.

Each backup is one file, `snapshot-<UTC time>-<random>.pbsnap`. It is encrypted before it is written anywhere.
The plain dump goes straight from `pg_dump` into the cipher and is never written to disk. For S3, the
*encrypted* file is staged in a private temp folder so it can be signed, then deleted.

**Old copies.** After each backup, Snapshot keeps the newest backup of each of the last 7 days, 4 ISO weeks and
6 months that have one (`--keep-daily`, `--keep-weekly`, `--keep-monthly`), and deletes the rest. It also always
keeps the newest backup, and the newest one that passed a restore test. `--no-prune` turns deletion off. Snapshot
only ever deletes files with its own backup names, and only after the new backup is stored.

**One folder for each database.** Since 0.2.4 a backup's name says which database it is of (as a short hash), and Snapshot only
deletes older copies of that same one. Up to 0.2.3 it could not tell them apart: two databases sharing a folder pushed out each
other's copies. Backups made before 0.2.4 are never deleted for you. Use separate folders for backups with different options
too, such as one with `--schema` and one without.

**The key.** AES-256-GCM through Node's crypto (OpenSSL), with a fresh key per backup derived by HKDF-SHA256. The
file is cut into 64 KiB chunks sealed in the STREAM construction that age and Tink use, so a changed, reordered or
cut-short backup is detected. A wrong key is named as a wrong key. In CI, `SNAPSHOT_KEY` can hold the key itself.

## Get your data back

```
snapshot export --from ./backups --out ./my-data
```

This opens the newest backup (or `--backup <name>`) and writes ordinary files to a new folder: `database.sql` (what
`pg_dump` wrote, unchanged), `roles.sql`, `auth-data.sql` if the backup has sign-in users, your stored files, and
`HOW-TO-RESTORE.txt` with the exact `psql` commands in order. After that you don't need Snapshot.

- **It connects to no database.** You run the commands, into a new, empty database. Check the data there before you
  point your app at it.
- **These files are not encrypted.** Only you can read the folder on a Mac or Linux, and git ignores it. Delete it when you are done.
- **All or nothing.** The folder appears only after the whole backup was read and checked. If any part is damaged,
  nothing is left behind. It never overwrites a folder that has something in it.

Try it once before you need it. Our tests follow `HOW-TO-RESTORE.txt` word for word on a second PostgreSQL and compare
the rows, row-level security, policies, functions and constraints with the original. It has not been tried on a real
Supabase project yet.

## Restore test

`snapshot verify --from <where>` takes the newest backup (or `--backup <name>`) and:

1. checks the encryption as it reads;
2. starts a **throwaway** PostgreSQL: local server programs of the same major version if you have them (otherwise
   the closest newer one, with a note), else Docker (`postgres:<major>-alpine`, container labelled `priberry.snapshot=throwaway`). It listens on 127.0.0.1
   with a random password and lives in a private temp folder;
3. creates the roles the backup names (no passwords, no login), and for Supabase stand-ins for `auth.uid()`,
   `auth.role()`, `auth.jwt()` and `auth.email()`, so policies that call them can be created;
4. loads the dump with `psql`;
5. compares with what the source had at backup time: every statement of yours loaded; every table and view is
   there; row counts equal the rows the backup holds; row-level security (and FORCE) is still on wherever it was;
   policies, table grants, function EXECUTE grants, schema grants and functions match;
6. stops and deletes the throwaway database, and records the result against the backup's SHA-256 on this
   computer.

Some statements are expected to fail in a plain PostgreSQL: ones that need Supabase's own schemas (a foreign key to
`auth.users`, for example), Supabase-only extensions, or settings from a newer server. They are listed as expected.
Any other statement that fails to load (one of your triggers, indexes or constraints) fails the restore test.
`snapshot list` shows each backup as **restore test passed**, **restore test FAILED**, or **not tested**. A
backup whose bytes changed after its test goes back to not tested.

Snapshot never restores anywhere else. There is no option to name a target: restore code accepts only a handle
from the throwaway starter, and checks before every write that the server answers with a random marker set for
this run.

## Search

```
$ snapshot find 123 --from ./backups --table orders --column id
Found table orders, column id = "123" in 1 of 1 backup:
  snapshot-20261222T090946Z-6897df.pbsnap:
      public.orders row: id="123", user_id=NULL, item="item 123", total="307.5"

Nothing decrypted was written to disk.
```

Without `--column` it matches text anywhere in a row, or in the schema (a function's code, a policy). Backups are
searched newest first (`--limit` to stop early), decrypted as a stream in memory. Matches from a backup are shown
only after the whole file passes its encryption check.

## Schedule

`snapshot schedule --to s3://bucket/app` prints a GitHub Actions workflow, a crontab line and a Windows Task
Scheduler command to copy, each with a way to try it on the spot. Install Snapshot first (`npm install -g @priberry/snapshot`):
a scheduled job can't rely on `npx`. On Supabase, add `--with-auth` to the backup command, or a restore has none of your users' logins. Each one also tests a restore once a week. Snapshot never installs any of them itself. The GitHub workflow puts your key in a
GitHub secret, so GitHub holds it too. If that isn't acceptable, run the backup on your own computer.

## What it can't do

- **It is not point-in-time recovery.** A backup is the database at one moment. Anything written after it is not
  in it.
- **It doesn't restore into your live project.** That is on purpose. `snapshot export` writes the files and the steps;
  you run them with `psql`, into a new database.
- **Roles come back without passwords.** Logins for custom roles have to be set again.
- **The restore test is a plain PostgreSQL, not Supabase.** Supabase's own schemas, extensions like `pg_graphql`
  and `pgsodium`, and `auth` itself are not in it. Sign-in users copied with `--with-auth` are not restore-tested.
- **The checks cover what they name.** Load errors, tables, row counts, row-level security, policies, table,
  function and schema grants, and functions. Column-level grants, triggers, sequences' current values, indexes,
  constraints and default privileges are restored (a failure to load them fails the test) but not compared.
- **Foreign keys to `auth.users` are not restore-tested**: the throwaway database has only an empty stand-in for it (and
  for `auth.identities`, `auth.sessions`, `storage.buckets` and `storage.objects`), so policies and views that read them load.
- **S3 uploads are one request**, so one encrypted backup can be at most 5 GB. Multipart upload is not built.
- **Storage files** over the size cap are listed, not copied. Both kinds of key, `sb_secret_` and the older
  `service_role`, are sent the way Supabase's docs say, and tested only against a stand-in for Storage.
- **Not tried against a real Supabase project yet**, including the pooler's handling of the read-only session
  setting (Snapshot retries without it if refused; the catalog and `pg_dump` still read in read-only transactions).
- **Not built yet:** Google Drive, `age` or
  `openssl` as other ciphers, multipart upload.
- **If you lose the key, the backups can't be opened.** Nobody can recover it.

## Commands

```
snapshot keygen --out <file>
snapshot backup --to <where> [--with-storage] [--with-auth] [--schema s] [--exclude-schema s] [--keep-daily 7 --keep-weekly 4 --keep-monthly 6 | --no-prune]
snapshot verify --from <where> [--backup <name>] [--engine docker|local]
snapshot list   --from <where>
snapshot find   <text> --from <where> [--table t] [--column c] [--backup name] [--limit n] [--max n] [--case-sensitive]
snapshot export --from <where> --out <new folder> [--backup <name>]
snapshot schedule --to <where> [--at 03:17]
snapshot doctor
```

Exit codes: 0 done or passed, 1 failed, 2 usage, 3 a needed program is missing (not tested), 4 refused target.

## Tests

`npm test` (Node's built-in runner, no dependencies). Each run gets a temporary HOME, USERPROFILE, XDG folders
and git config. `test/integration.test.mjs` needs real PostgreSQL programs (local server programs, or Docker with
`SNAPSHOT_TEST_DOCKER=1`) and is skipped, with the reason, without them. The rest use fake `pg_dump` and `psql`
(shell scripts, so those tests are skipped on Windows), a fake S3 that checks every signature, and AWS's published
SigV4 examples.

Security notes: [THREAT-MODEL.md](THREAT-MODEL.md).
