param(
  [ValidateSet('Start', 'Status', 'Stop')]
  [string]$Action = 'Status',
  [ValidateSet('simulated', 'owned')]
  [string]$Mode = 'simulated',
  [ValidateRange(5, 900)]
  [int]$StartupTimeoutSeconds = 180
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$linuxRepo = (& wsl.exe -d Ubuntu -- wslpath -u ($repo.Replace('\', '/')))
if ($LASTEXITCODE -ne 0 -or -not $linuxRepo) { throw 'Unable to resolve the worktree in WSL Ubuntu.' }
$linuxRepo = $linuxRepo.Trim()
$arguments = @('-d', 'Ubuntu', '--cd', $linuxRepo, '--', 'bash', 'scripts/local-lab/run.sh')
if ($Action -ne 'Start') {
  & wsl.exe @arguments $Action.ToLowerInvariant()
  exit $LASTEXITCODE
}

$url = 'http://127.0.0.1:18471'
$statusUrl = "$url/rovewire-connect/health"
$launchArguments = @($arguments | ForEach-Object {
  if ($_ -match '\s') { '"' + $_ + '"' } else { $_ }
}) + @('serve', $Mode)
$runner = Start-Process -FilePath 'wsl.exe' -ArgumentList $launchArguments -WindowStyle Hidden -PassThru
$startup = [Diagnostics.Stopwatch]::StartNew()
while ($startup.Elapsed.TotalSeconds -lt $StartupTimeoutSeconds) {
  $health = & curl.exe --noproxy '*' --fail --silent --max-time 1 $statusUrl
  if ($LASTEXITCODE -eq 0) {
    if ($runner.HasExited -and $runner.ExitCode -ne 0) { break }
    Write-Output "$url/ $health"
    exit 0
  }
  if ($runner.HasExited) { break }
  Start-Sleep -Milliseconds 250
}
$log = Join-Path $repo '.test-dist/rovewire-lab/dsh.log'
throw ('The local DSH lab did not become reachable on Windows. Inspect the isolated log at ' + $log)
