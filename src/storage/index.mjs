import { localStore } from './local.mjs';
import { s3Store } from './s3.mjs';
import { SnapshotError } from '../redact.mjs';

// --to ./backups | --to /mnt/drive/backups | --to s3://bucket/folder
export function openStore(dest, opts = {}) {
  if (!dest) throw new SnapshotError('Say where backups go: --to <folder> or --to s3://bucket/folder.', { code: 'no-dest', exitCode: 2 });
  if (/^s3:\/\//i.test(dest)) return s3Store(dest, opts);
  if (/^(gdrive|gs|drive):/i.test(dest)) throw new SnapshotError('Google Drive is not built yet. Use a folder or S3-compatible storage (AWS S3, Cloudflare R2, Backblaze B2).', { code: 'bad-dest', exitCode: 2 });
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(dest)) throw new SnapshotError('Unknown destination. Use a folder or s3://bucket/folder.', { code: 'bad-dest', exitCode: 2 });
  return localStore(dest);
}
