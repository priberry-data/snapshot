# Changelog

## Unreleased

- **Fixed: the daily backup that `snapshot schedule` prints often never ran.** Cron couldn't find `node` or `snapshot`, and on
  every system the line stopped if its log folder didn't exist. If you set up a daily backup with an earlier version,
  check it with `snapshot list`, then print the setup again. It now comes with a line to try it on the spot, reports a
  failure, uses full paths, and the GitHub Actions setup installs this version and passes the bucket's region.
- Fixed: a restore test in Docker removed its container but could leave the container's data volume, with the restored data in
  it, on the computer. The volume now goes too. To see volumes left by earlier versions: `docker volume ls -f dangling=true`
  (other programs' volumes show there as well, so look before you remove any).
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
