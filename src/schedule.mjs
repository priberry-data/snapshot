// snapshot schedule: prints setups to copy. It never installs or changes anything itself.
//
// A scheduler starts with almost nothing: PATH is /usr/bin:/bin under cron, the folder is the home folder, and nobody
// is watching. So the lines name the folders node and snapshot are in, make their own log folder, use full paths, and
// say so when a backup fails. test/schedule.test.mjs runs each line in exactly that kind of environment.
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { VERSION } from './version.mjs';

// The folders on this PATH that hold node and an installed snapshot (not npx's or a project's temporary copy).
export function programDirs(env = process.env) {
  const dirs = String(env.PATH || env.Path || '').split(delimiter).filter((d) => isAbsolute(d) && !/[\\/](_npx|node_modules)[\\/]/.test(d));
  const has = (name) => dirs.find((d) => existsSync(join(d, name)));
  const snapshot = has('snapshot');
  return { installed: !!snapshot || !!has('snapshot.cmd'), dirs: [...new Set([snapshot, has('node')].filter(Boolean))] };
}

// Inside double quotes in sh; and cron turns a bare % into a new line.
const shq = (v) => String(v).replace(/[\\"$`]/g, '\\$&');
const cronSafe = (line) => line.replace(/%/g, '\\%');

export function scheduleText({ to = 's3://my-bucket/backups', hour = 3, minute = 17, cmd = 'snapshot', env = process.env } = {}) {
  const s3 = to.startsWith('s3://');
  const where = s3 ? to : resolve(to);
  const { installed, dirs } = programDirs(env);
  const first = installed ? '' : '# First install Snapshot for good (npx alone is not enough here):   npm install -g @priberry/snapshot\n#   and print this again, so the lines below know where it is.\n';
  // A runner's own folder is deleted after the job, so a local folder here would look like a backup and keep nothing.
  const bucket = shq(s3 ? to : 's3://CHANGE-ME/backups');
  const notes = `# Give each database its own folder. Supabase: add --with-auth to the backup command, or a restore has none of your
# users' logins. Stored files are only copied with --with-storage.`;
  const gha = `# .github/workflows/snapshot-backup.yml
# A daily backup from GitHub Actions, with a restore test on Sundays. Put these in the repository's
# Settings > Secrets and variables > Actions:
#   SNAPSHOT_DATABASE_URL  the database's connection string. Supabase: the SESSION POOLER one (port 5432). The direct
#                          connection needs IPv6, which GitHub's runners don't have.
#   SNAPSHOT_KEY           the contents of your key file (snapshot keygen). GitHub then holds your key too;
#                          if that is not acceptable, run the backup on your own computer instead (crontab below).
#   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, SNAPSHOT_S3_REGION (the bucket region; auto for R2),
#   and for R2 or B2 SNAPSHOT_S3_ENDPOINT
${notes}
# Put this file on the default branch, then try it now: Actions > Database backup (Snapshot) > Run workflow.
# In a public repository GitHub switches schedules off after 60 days without activity, so check now and then that it runs.
name: Database backup (Snapshot)
on:
  schedule:
    - cron: "${minute} ${hour} * * *"
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: snapshot-backup
  cancel-in-progress: false
jobs:
  backup:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
      - name: Install Snapshot
        run: npm install -g @priberry/snapshot@${VERSION} --ignore-scripts
      - name: Newest PostgreSQL client, from apt.postgresql.org (pg_dump must be as new as the database)
        run: |
          sudo apt-get update
          sudo apt-get install -y postgresql-common
          sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
          sudo apt-get install -y postgresql-client
      - name: Back up, and test a restore on Sundays and when run by hand
        env:
          SNAPSHOT_DATABASE_URL: \${{ secrets.SNAPSHOT_DATABASE_URL }}
          SNAPSHOT_KEY: \${{ secrets.SNAPSHOT_KEY }}
          AWS_ACCESS_KEY_ID: \${{ secrets.AWS_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: \${{ secrets.AWS_SECRET_ACCESS_KEY }}
          SNAPSHOT_S3_ENDPOINT: \${{ secrets.SNAPSHOT_S3_ENDPOINT }}
          SNAPSHOT_S3_REGION: \${{ secrets.SNAPSHOT_S3_REGION }}
        run: |
          ${cmd} backup --to "${bucket}"
          if [ "$GITHUB_EVENT_NAME" = workflow_dispatch ] || [ "$(date -u +%u)" = 7 ]; then
            ${cmd} verify --from "${bucket}"
          fi
`;

  const path = dirs.length ? `PATH="${dirs.map(shq).join(':')}:$PATH"; ` : '';
  const log = '$HOME/.local/state/priberry-snapshot';
  const job = (what, args) => `mkdir -p "${log}" && { ${path}. "$HOME/.config/priberry-snapshot/env" && ${cmd} ${args} --key-file "$HOME/.config/priberry-snapshot/snapshot.key"; } >> "${log}/cron.log" 2>&1 || echo "Snapshot: the ${what} FAILED. See ${log}/cron.log"`;
  const backup = job('backup', `backup --to "${shq(where)}"`);
  const verify = job('restore test', `verify --from "${shq(where)}"`);
  const cron = `${first}${notes}
# Put the connection string and storage keys in a file only you can read (chmod 600), not in the crontab:
#   ~/.config/priberry-snapshot/env   with lines like   export SNAPSHOT_DATABASE_URL='postgresql://...'
# and your key file at ~/.config/priberry-snapshot/snapshot.key
#
# Try it now, with as little around it as cron gives it. No output means it worked:
env -i HOME="$HOME" PATH=/usr/bin:/bin /bin/sh -c '${backup.replace(/'/g, `'\\''`)}'
#
# Then crontab -e, and add these two lines. Every day at ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}, a backup:
${minute} ${hour} * * * ${cronSafe(backup)}
# Sundays, a restore test (needs Docker or a local PostgreSQL):
${(minute + 30) % 60} ${minute >= 30 ? (hour + 1) % 24 : hour} * * 0 ${cronSafe(verify)}
#
# The computer has to be on at that time. Look now and then: snapshot list --from "${shq(where)}"`;

  const psq = (v) => String(v).replace(/'/g, "''");
  const logWin = '%LOCALAPPDATA%\\priberry-snapshot';
  const winJob = (args) => psq(`/c mkdir "${logWin}" 2>nul & ${cmd} ${args} >> "${logWin}\\task.log" 2>&1`);
  const win = `${first}${notes}
# Windows Task Scheduler, from PowerShell. Set the variables once for your user first (they stay in your profile):
#   [Environment]::SetEnvironmentVariable('SNAPSHOT_DATABASE_URL', 'postgresql://...', 'User')
#   [Environment]::SetEnvironmentVariable('SNAPSHOT_KEY_FILE', "$env:USERPROFILE\\priberry-snapshot\\snapshot.key", 'User')
$action  = New-ScheduledTaskAction -Execute "cmd.exe" -Argument '${winJob(`backup --to "${where}"`)}'
$trigger = New-ScheduledTaskTrigger -Daily -At ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}
# If the computer was off or on battery at that time, it still runs:
$set     = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName "Priberry Snapshot backup" -Action $action -Trigger $trigger -Settings $set -Description "Daily database backup with Snapshot"
# Sundays, a restore test (needs Docker or a local PostgreSQL):
$test    = New-ScheduledTaskAction -Execute "cmd.exe" -Argument '${winJob(`verify --from "${where}"`)}'
$sunday  = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At ${String(minute >= 30 ? (hour + 1) % 24 : hour).padStart(2, '0')}:${String((minute + 30) % 60).padStart(2, '0')}
Register-ScheduledTask -TaskName "Priberry Snapshot restore test" -Action $test -Trigger $sunday -Settings $set -Description "Weekly restore test with Snapshot"
# Try it now, then read the log:
#   Start-ScheduledTask -TaskName "Priberry Snapshot backup"
#   Get-Content "$env:LOCALAPPDATA\\priberry-snapshot\\task.log" -Tail 20`;

  return { githubActions: gha, crontab: cron, windowsTaskScheduler: win };
}
