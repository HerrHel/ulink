# Run from the tested checkout. Keep the existing daily backup task and keys.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$rev = git -C $root rev-parse --short=12 HEAD
if ($LASTEXITCODE -or !$rev -or (git -C $root status --porcelain)) { throw 'Expected clean release' }
$base = Join-Path $HOME 'ulink-backups'
if (!(Test-Path (Join-Path $base 'public.pem'))) { throw 'Missing backup public key' }
$dest = Join-Path $base "continuity-$rev"
$node = (Get-Command node.exe).Source
$entry = Join-Path $dest 'scripts\pull-offsite-backup.mjs'
foreach ($sub in 'scripts','cloudbase\tests','node_modules\@electric-sql') {
  New-Item -ItemType Directory -Force -Path (Join-Path $dest $sub) | Out-Null
}
foreach ($name in 'pull-offsite-backup','checkpoint','offsite-drill','backup-tables','continuity') {
  Copy-Item -LiteralPath "$root\scripts\$name.mjs" -Destination "$dest\scripts"
}
Copy-Item -LiteralPath "$root\cloudbase\tests\cloudbase-stub.sql" -Destination "$dest\cloudbase\tests"
Copy-Item -LiteralPath "$root\cloudbase\migrations" -Destination "$dest\cloudbase" -Recurse -Force
Copy-Item -LiteralPath "$root\node_modules\@electric-sql\pglite" -Destination "$dest\node_modules\@electric-sql" -Recurse -Force
& $node --check $entry
if ($LASTEXITCODE) { throw 'Invalid backup entry' }
& $node --input-type=module -e "await import((await import('node:url')).pathToFileURL(process.argv[1]).href)" "$dest\scripts\offsite-drill.mjs"
if ($LASTEXITCODE) { throw 'Missing drill dependencies' }
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 45)
function Install-UlinkTask($name, $options, $trigger) {
  $action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $entry + '" ' + $options)
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force | Select-Object TaskName,State
}
Install-UlinkTask 'ulink-differential-backup' '--checkpoint' (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 15))
Install-UlinkTask 'ulink-weekly-restore' '--drill-latest --with-delta' (New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At '11:30')
