#!/usr/bin/env node
// Priberry Snapshot. See ../README.md.
import { main } from '../src/cli.mjs';
import { redact } from '../src/redact.mjs';

const [major] = process.versions.node.split('.').map(Number);
if (major < 20) {
  process.stderr.write(`Snapshot needs Node 20 or newer (this is ${process.version}).\n`);
  process.exit(2);
}

process.on('uncaughtException', (e) => {
  process.stderr.write(redact(`Error: ${e?.message ?? e}`) + '\n');
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  process.stderr.write(redact(`Error: ${e?.message ?? e}`) + '\n');
  process.exit(1);
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(redact(`Error: ${e?.message ?? e}`) + '\n');
    process.exitCode = 1;
  },
);
