# Contributing to Snapshot

Thanks for helping. You don't have to write code: the most useful thing you can send is a case where Snapshot got it wrong.

## Tell us about a wrong result

[Open an issue](https://github.com/priberry-data/snapshot/issues/new) with:

- the version and the command or page you used
- the kind of database, and the smallest made-up schema that shows it
- what it said, and what you think it should have said

Make the example up, or cut it down until nothing private is left. **Never post a real key, real personal data, or a problem in someone else's app.** Only check apps and code that are yours, or that you have permission to check.

If you found a security problem in Snapshot itself, don't open a public issue. See [SECURITY.md](SECURITY.md).

## Change the code

```bash
git clone https://github.com/priberry-data/snapshot
cd snapshot
npm test
```

You need Node 20 or later. There is nothing to install: Snapshot has no dependencies. CI runs the tests on Mac, Windows and Linux.

- Keep a pull request to one change, and say what was wrong before it.
- Add a test that fails without your change. For a check, also add an example it should stay quiet on: a false alarm costs people's trust.
- A backup that couldn't be tested must be reported as not tested, never as good.
- Use fake data only in tests: made-up names, `example.invalid` addresses, keys that are obviously fake.
- Write anything a user reads in short, plain sentences.

New here? Look at the [open issues](https://github.com/priberry-data/snapshot/issues), or open one first and ask. For anything bigger than a small fix, please ask before you build it.

## License

By contributing you agree that your work is licensed under Apache-2.0, like the rest of Snapshot.
