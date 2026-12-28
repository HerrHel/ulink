param(
  [ValidateSet('primary','secondary')][string]$NodeName='primary',
  [string]$PublicKey,
  [string]$Fingerprint
)
# Run from the tested checkout. Keep the existing daily backup task and keys.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$rev = git -C $root rev-parse --short=12 HEAD
if ($LASTEXITCODE -or !$rev -or (git -C $root status --porcelain)) { throw 'Expected clean release' }
$base = Join-Path $HOME 'ulink-backups'
$keyFile = Join-Path $base 'public.pem'
if ($NodeName -eq 'secondary' -and (!$Fingerprint -or (Test-Path "$base\private.pem"))) {
  throw 'Secondary needs an independently checked public fingerprint and must not contain private.pem'
}
if ($PublicKey) {
  if ((Get-FileHash -LiteralPath $PublicKey).Hash -ne $Fingerprint) { throw 'Unexpected public key' }
  if ((Get-Content -LiteralPath $PublicKey -Raw) -notmatch '^-----BEGIN PUBLIC KEY-----' -or (Select-String -LiteralPath $PublicKey -Pattern 'PRIVATE KEY')) { throw 'Invalid public key file' }
  New-Item -ItemType Directory -Force -Path $base | Out-Null
  if (!(Test-Path $keyFile)) { Copy-Item -LiteralPath $PublicKey -Destination $keyFile }
}
$pin = (Get-FileHash -LiteralPath $keyFile).Hash.ToLowerInvariant()
if ($Fingerprint -and $pin -ne $Fingerprint) { throw 'Different public key installed' }
if ($env:ULINK_BACKUP_DIR -and $env:ULINK_BACKUP_DIR -ne $base) { throw 'Unexpected backup directory' }
$dest = Join-Path $base "continuity-$rev"
$node = (Get-Command node.exe).Source
$entry = Join-Path $dest 'scripts\pull-offsite-backup.mjs'
foreach ($sub in 'scripts','cloudbase\tests','node_modules\@electric-sql') {
  New-Item -ItemType Directory -Force -Path (Join-Path $dest $sub) | Out-Null
}
foreach ($name in 'pull-offsite-backup','sync-observer','checkpoint','backup-node','offsite-drill','backup-tables','continuity') {
  Copy-Item -LiteralPath "$root\scripts\$name.mjs" -Destination "$dest\scripts"
}
Copy-Item -LiteralPath "$root\cloudbase\tests\cloudbase-stub.sql" -Destination "$dest\cloudbase\tests"
Copy-Item -LiteralPath "$root\cloudbase\migrations" -Destination "$dest\cloudbase" -Recurse -Force
Copy-Item -LiteralPath "$root\node_modules\@electric-sql\pglite" -Destination "$dest\node_modules\@electric-sql" -Recurse -Force
& $node --check $entry
if ($LASTEXITCODE) { throw 'Invalid backup entry' }
& $node --input-type=module -e "await import((await import('node:url')).pathToFileURL(process.argv[1]).href)" "$dest\scripts\offsite-drill.mjs"
if ($LASTEXITCODE) { throw 'Missing drill dependencies' }
& $node $entry --node-preflight --node $NodeName --pin $pin
if ($LASTEXITCODE) { throw 'Backup source unavailable' }
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 45)
function Install-UlinkTask($name, $options, $trigger) {
  $action = New-ScheduledTaskAction -Execute $node -Argument ('"' + $entry + '" ' + $options + ' --node ' + $NodeName + ' --pin ' + $pin)
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Force | Select-Object TaskName,State
}
Install-UlinkTask 'ulink-differential-backup' '--checkpoint' (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes 15))
Install-UlinkTask 'ulink-weekly-restore' '--drill-latest --with-delta' (New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At '11:30')
Start-ScheduledTask -TaskName 'ulink-weekly-restore'
Start-ScheduledTask -TaskName 'ulink-differential-backup'
