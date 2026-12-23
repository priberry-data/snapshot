# Security policy

Snapshot is a security tool, so a bug that loses, exposes or wrongly passes a backup is a security bug. We want to hear
about it.

## How to report

Please report privately. Don't open a public issue for a security problem.

- Report through this repository's Security tab ("Report a vulnerability"), which uses GitHub private vulnerability
  reporting. See also [priberry.com/security](https://priberry.com/security/).

Please include what you ran (version, command, operating system), what happened, and what you expected. A small
made-up project that shows the problem helps most. Please don't send real customer data, real keys or someone
else's code.

## What's in scope

- **A false pass:** a backup reported as passing its restore test when it wouldn't restore, or when it was changed.
- **Exposure:** any way to read a backup without its key, or a key, password or row written to a log, error or temporary
  file that is left behind.
- **The source database:** any way a backup writes to it, or a restore test reaches it.
- **The package and release:** anything that would let a published version differ from the source, or run code at
  install time.

## What's out of scope

- Losing the key. Without it a backup can't be opened, by design.
- The limits listed in the README.
- Reports from automated scanners with no working example.
- Social engineering, physical attacks, and denial of service against Priberry's websites.

## Response times (targets, not promises)

We are a small team, so these are targets:
- First reply within **3 business days**.
- An assessment (confirmed or not, and how serious) within **10 business days**.
- A fix or a documented workaround for a confirmed serious issue within **30 days**, sooner for a wrong answer.

We'll keep you posted, and credit you in the release notes if you'd like.

## Safe harbor

If you act in good faith under this policy, we won't pursue legal action against you, and we'll treat your
research as authorized. Good faith means:
- you test against your own projects, your own copies of Snapshot, or made-up projects;
- you don't access, change or keep anyone else's data, and you stop as soon as you've shown the problem;
- you give us a reasonable time to fix it before telling anyone else.

This covers Snapshot itself. It doesn't authorize testing anyone else's app or Priberry's hosted services.

## Bounty

There's no bug bounty yet. We say thank you and give credit.

## Supported versions

Only the latest published version is supported.
