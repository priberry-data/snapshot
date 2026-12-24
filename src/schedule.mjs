// snapshot schedule: prints setups to copy. It never installs or changes anything itself.

export function scheduleText({ to = 's3://my-bucket/backups', hour = 3, minute = 17, cmd = 'snapshot' } = {}) {
  const s3 = to.startsWith('s3://');
  const gha = `# .github/workflows/snapshot-backup.yml
# A daily backup from GitHub Actions. Put these in the repository's Settings > Secrets and variables > Actions:
#   SNAPSHOT_DATABASE_URL  the database's connection string (Supabase: the session pooler or direct connection, port 5432)
#   SNAPSHOT_KEY           the contents of your key file (snapshot keygen). GitHub then holds your key too;
#                          if that is not acceptable, run the backup on your own computer instead (crontab below).
${s3 ? '#   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, and for R2 or B2 SNAPSHOT_S3_ENDPOINT\n' : ''}name: Database backup (Snapshot)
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
          node-version: 22
      - name: Install Snapshot
        run: npm install -g @priberry/snapshot@0.1.1 --ignore-scripts
      - name: PostgreSQL client from apt.postgresql.org (pg_dump must be as new as the database)
        run: |
          sudo apt-get install -y postgresql-common
          sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
          sudo apt-get install -y postgresql-client-17
      - name: Back up
        env:
          SNAPSHOT_DATABASE_URL: \${{ secrets.SNAPSHOT_DATABASE_URL }}
          SNAPSHOT_KEY: \${{ secrets.SNAPSHOT_KEY }}
${s3 ? `          AWS_ACCESS_KEY_ID: \${{ secrets.AWS_ACCESS_KEY_ID }}
          AWS_SECRET_ACCESS_KEY: \${{ secrets.AWS_SECRET_ACCESS_KEY }}
          SNAPSHOT_S3_ENDPOINT: \${{ secrets.SNAPSHOT_S3_ENDPOINT }}
` : ''}        run: ${cmd} backup --to ${s3 ? to : 's3://CHANGE-ME/backups'}  # a runner's own folder is deleted after the job, so use S3, R2 or B2 here
`;

  const cron = `# crontab -e, then add this line (every day at ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}).
# Put the connection string and storage keys in a file only you can read (chmod 600), not in the crontab:
#   ~/.config/priberry-snapshot/env   with lines like   export SNAPSHOT_DATABASE_URL='postgresql://...'
${minute} ${hour} * * * . "$HOME/.config/priberry-snapshot/env" && ${cmd} backup --to ${to} --key-file "$HOME/.config/priberry-snapshot/snapshot.key" >> "$HOME/.local/state/priberry-snapshot/cron.log" 2>&1
# Weekly restore test, Sundays (needs Docker or a local PostgreSQL):
${(minute + 30) % 60} ${hour} * * 0 . "$HOME/.config/priberry-snapshot/env" && ${cmd} verify --from ${to} --key-file "$HOME/.config/priberry-snapshot/snapshot.key" >> "$HOME/.local/state/priberry-snapshot/cron.log" 2>&1`;

  const win = `# Windows Task Scheduler, from PowerShell. Set the variables once for your user first (they stay in your profile):
#   [Environment]::SetEnvironmentVariable('SNAPSHOT_DATABASE_URL', 'postgresql://...', 'User')
#   [Environment]::SetEnvironmentVariable('SNAPSHOT_KEY_FILE', "$env:USERPROFILE\\priberry-snapshot\\snapshot.key", 'User')
$action  = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c ${cmd} backup --to ${to} >> %LOCALAPPDATA%\\priberry-snapshot\\task.log 2>&1"
$trigger = New-ScheduledTaskTrigger -Daily -At ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}
Register-ScheduledTask -TaskName "Priberry Snapshot backup" -Action $action -Trigger $trigger -Description "Daily database backup with Snapshot"`;

  return { githubActions: gha, crontab: cron, windowsTaskScheduler: win };
}
