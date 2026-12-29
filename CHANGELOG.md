# Changelog

## 0.2.5

- **`--with-storage` takes Supabase's new secret keys** (`sb_secret_…`), from `SUPABASE_SECRET_KEY`. They are sent in the `apikey` header only, as
  Supabase asks. The older `SUPABASE_SERVICE_ROLE_KEY` still works. Tested against a stand-in for Storage, not a real project.
- A publishable key is refused: with it, files would be missing from the backup and nothing would say so.

## 0.2.4 (28 December 2026)

- **Fixed: two databases backed up to one folder deleted each other's backups.** Old copies were removed by age alone, and the file
  name didn't say which database a copy was of. In a test with two databases, each backed up once a day, every copy of the first was gone.
  Names now say which database they belong to, and only older copies of the same one are removed. **If you back up
  more than one database to the same folder, update now, check that each still has its copies, and give each its own folder.**
- Copies made before this version are never deleted automatically, because nobody can tell whose they are. `backup` says how many there are.
- `verify` and `export` stop and ask when a folder holds more than one database, instead of taking the newest of any.
  If `SNAPSHOT_DATABASE_URL` is set, they take that database's newest.
- The restore steps say what a Supabase backup never holds (live updates, scheduled jobs, Vault secrets, sign-in settings, Edge
  Functions), which buckets to make private, and that without `--with-auth` people must sign up again.
- The restore steps for other databases say what to do when the load stops on a setting or a role the new database doesn't have.

## 0.2.3 (28 December 2026)

- **Fixed: following `HOW-TO-RESTORE.txt` could reopen a table or function you had closed.** On Supabase projects that give
  every new table and function to visitors, one that your app had closed only by taking those grants away came back open to
  them, because a database dump never records a missing grant. `roles.sql` now switches that setting off before your tables
  load. If your old database had it, `database.sql` turns it on again afterwards. If you exported a backup with an older
  version, export it again before you restore it.
- **If you already restored one that way, check that database.** Exporting again doesn't repair it. Look at who may use each table
  and function. Row Level Security rules came back as they were, but a table, column or function closed only by its
  grants could be open now.
- `HOW-TO-RESTORE.txt` now says what to do when part of the load fails: fix the cause and start again in another new project.
  Running `database.sql` a second time could load rows twice and reopen what was closed.
- Tested by restoring on real PostgreSQL in Docker, on Linux, set up like a Supabase project with the older default. Not yet tried on
  Supabase itself.

## 0.2.2 (27 December 2026)

- **Fixed: the GitHub Actions setup that `snapshot schedule` prints failed with Supabase's direct connection string.** It
  said that string would work, but it needs IPv6 and GitHub's runners have none. It now says to use the session
  pooler, and a backup that fails for this reason says so, on any computer.
- **Fixed: the same setup could not back up PostgreSQL 19**, because it installed the tools of version 17. It now installs the
  newest. If you copied it before, print it again.
- The GitHub and Windows setups now test a restore every Sunday, as the crontab already did. The GitHub one also does it when
  you run it by hand.
- Missing or refused storage keys are reported before the database is dumped, not after, and without a second, confusing error.
- Our own tests now run the printed GitHub file, step by step, against real PostgreSQL 17 and 19
  databases, and register and start the printed Windows task in the real Task Scheduler.

## 0.2.1 (27 December 2026)

- **Fixed: the daily backup that `snapshot schedule` prints often never ran.** Cron couldn't find `node` or `snapshot`, and on
  every system the line stopped if its log folder didn't exist. If you set up a daily backup with an earlier version,
  check it with `snapshot list`, then print the setup again. It now comes with a line to try it on the spot, reports a
  failure, uses full paths, and the GitHub Actions setup installs this version and passes the bucket's region.
- **Fixed: a restore test in Docker left the restored data on the computer.** It removed its container but not the container's
  data volume, a readable copy of your database. The volume now goes too, and a test checks that nothing is left. If you ran
  `snapshot verify` through Docker with an earlier version, list the unused volumes with `docker volume ls -f dangling=true`
  and remove the ones made when you ran it (`docker volume rm <name>`). Other programs' volumes show there too, so check first.
- The restore steps work in Windows PowerShell exactly as written, and are tested there.
- Fixed: in a Windows terminal, `roles.sql` could garble role names with accents.
- Fixed: on a very busy computer, `pg_dump` or `psql` could be reported as not found when it was only slow to answer.

## 0.2.0 (26 December 2026)

- New: `snapshot export --from <where> --out <new folder>` gets your data back. It writes the backup as plain SQL files
  with step-by-step `psql` commands. Until now Snapshot could test and search a backup but had no way to hand it over.
- package.json has search words for npm.

## 0.1.1 (25 December 2026)

- Fixed: an app whose policies or views read `auth.users` could never pass the restore test, though its backup was fine.
  The throwaway database now has empty stand-ins for Supabase's own tables.
- Fixed: a policy with several conditions (`a between 1 and 9 and b between 0 and 99`) was reported as changed, because
  PostgreSQL brackets it differently after a restore. Only brackets inside a chain of ANDs, or of ORs, are ignored.

## 0.1.0

First release.
