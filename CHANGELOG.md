# Changelog

## 0.1.1 (25 December 2026)

- Fixed: an app whose policies or views read `auth.users` could never pass the restore test, though its backup was fine.
  The throwaway database now has empty stand-ins for Supabase's own tables.
- Fixed: a policy with several conditions (`a between 1 and 9 and b between 0 and 99`) was reported as changed, because
  PostgreSQL brackets it differently after a restore. Only brackets inside a chain of ANDs, or of ORs, are ignored.

## 0.1.0

First release.
