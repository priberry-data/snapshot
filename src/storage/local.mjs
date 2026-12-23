// A folder on this computer, or a mounted drive. Files are written as name.partial and renamed when complete,
// so a crash never leaves a half backup under a backup's name.
import { mkdirSync, createWriteStream, createReadStream, readdirSync, statSync, renameSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { SnapshotError } from '../redact.mjs';
import { isBackupName } from '../names.mjs';

export function localStore(dir) {
  const root = resolve(dir);
  const pathOf = (name) => {
    if (!isBackupName(name)) throw new SnapshotError('Refusing a file name that is not a Snapshot backup name.', { code: 'bad-name' });
    return join(root, name);
  };
  return {
    kind: 'local',
    where: root,
    describe: () => `folder ${root}`,
    async put(name, stream) {
      if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
      const final = pathOf(name);
      const partial = `${final}.partial`;
      const hash = createHash('sha256');
      let size = 0;
      const tap = new Transform({
        transform(c, _e, cb) {
          hash.update(c);
          size += c.length;
          cb(null, c);
        },
      });
      try {
        await pipeline(stream, tap, createWriteStream(partial, { mode: 0o600, flags: 'wx' }));
        try {
          chmodSync(partial, 0o600);
        } catch {}
        renameSync(partial, final);
      } catch (e) {
        rmSync(partial, { force: true });
        throw e;
      }
      return { size, sha256: hash.digest('hex') };
    },
    async get(name) {
      const p = pathOf(name);
      if (!existsSync(p)) throw new SnapshotError(`Backup ${name} is not in ${root}.`, { code: 'not-found' });
      return createReadStream(p);
    },
    async list() {
      if (!existsSync(root)) return [];
      return readdirSync(root)
        .filter(isBackupName)
        .map((name) => {
          const st = statSync(join(root, name));
          return { name, size: st.size, modified: st.mtime.toISOString() };
        });
    },
    async remove(name) {
      rmSync(pathOf(name), { force: true });
    },
  };
}
