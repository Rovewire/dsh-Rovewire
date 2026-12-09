param(
  [ValidateSet('Prepare', 'Start', 'Status', 'Stop', 'Regression')]
  [string]$Action = 'Status',
  [ValidateRange(1024, 65535)]
  [int]$Port = 18472,
  [ValidateRange(5, 900)]
  [int]$StartupTimeoutSeconds = 180,
  [string]$Scenario = ''
)

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$state = Join-Path $repo '.test-dist/rovewire-lab/windows'
$runtime = Join-Path $state 'runtime'
$dshHome = Join-Path $state 'dsh-home'
$profileDir = Join-Path $dshHome 'profiles/rovewire-lab'
$stdout = Join-Path $state 'dsh.out.log'
$stderr = Join-Path $state 'dsh.err.log'
$pidfile = Join-Path $state 'dsh.pid'
$url = "http://127.0.0.1:$Port"
$health = "$url/rovewire-connect/health"

function Assert-Isolated {
  $fullState = [IO.Path]::GetFullPath($state)
  $fullRepo = [IO.Path]::GetFullPath($repo)
  if (-not $fullState.StartsWith($fullRepo, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to use a state directory outside the worktree: $fullState"
  }
  if (-not $fullState.Contains('.test-dist')) {
    throw "Refusing to use a state directory outside .test-dist: $fullState"
  }
  $defaultDsh = Join-Path $env:USERPROFILE '.dsh'
  if ([IO.Path]::GetFullPath($dshHome).Equals([IO.Path]::GetFullPath($defaultDsh), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Refusing to use the user DSH profile; this harness requires a disposable DSH_HOME.'
  }
}

function Get-Health {
  param([string]$Target)
  $body = & curl.exe --noproxy '*' --fail --silent --max-time 1 $Target 2>$null
  if ($LASTEXITCODE -eq 0) { return $body }
  return $null
}

function Get-DshProcess {
  param([int]$ProcessId)
  if ($ProcessId -le 0) { return $null }
  $process = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
  if ($null -eq $process) { return $null }
  if ($process.CommandLine -notmatch 'deepseek-ai[\\/]dsh' -or $process.CommandLine -notmatch 'rovewire-lab') {
    return $null
  }
  return $process
}

function Write-IsolationNote {
  Write-Output "state:       $state"
  Write-Output "DSH_HOME:    $dshHome (disposable)"
  Write-Output "runtime:     $runtime"
  Write-Output "logs:        $stdout, $stderr"
}

function Invoke-Prepare {
  Assert-Isolated
  New-Item -ItemType Directory -Force -Path $state, $dshHome, $profileDir, (Join-Path $profileDir 'node_modules'), (Join-Path $state 'fixture') | Out-Null

  $bin = Join-Path $runtime 'node_modules/@deepseek-ai/dsh/lib/bin.js'
  if (-not (Test-Path $bin)) {
    Write-Output "Installing @deepseek-ai/dsh@0.2.2-rc.3 into the isolated runtime..."
    & npm.cmd install --prefix $runtime --ignore-scripts --no-audit --no-fund '@deepseek-ai/dsh@0.2.2-rc.3'
    if ($LASTEXITCODE -ne 0) { throw "The pinned DSH runtime could not be installed into $runtime." }
  }
  if (-not (Test-Path $bin)) { throw "The pinned DSH package did not produce $bin." }
  $version = (Get-Content (Join-Path $runtime 'node_modules/@deepseek-ai/dsh/package.json') -Raw | ConvertFrom-Json).version
  if ($version -ne '0.2.2-rc.3') { throw "Expected DSH 0.2.2-rc.3, found $version." }

  Write-Output 'Applying the version-pinned external presentation-binding overlay...'
  & node.exe (Join-Path $repo 'scripts/local-lab/prepare-native-host.mjs') $runtime
  if ($LASTEXITCODE -ne 0) { throw 'The DSH Session Controller overlay did not apply to this runtime.' }

  if (-not (Test-Path (Join-Path $repo 'dist/index.js'))) {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'npm run build failed.' }
  }
  if (-not (Test-Path (Join-Path $repo '.test-dist/tests/fixtures/fake-gateway.js'))) {
    & (Join-Path $repo 'node_modules/.bin/tsc.cmd') -p (Join-Path $repo 'tsconfig.test.json')
    if ($LASTEXITCODE -ne 0) { throw 'Test compilation failed.' }
  }

  $profileDirPackage = @{
    name = 'rovewire-lab-windows-profile'
    private = $true
    dependencies = @{ 'dsh-rovewire-local-lab' = 'file:local-lab' }
    dsh = @{ profile = @{ bundles = @(
      '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-rovewire-local-lab'
    ) } }
  } | ConvertTo-Json -Depth 10
  [IO.File]::WriteAllText((Join-Path $profileDir 'package.json'), $profileDirPackage + "`n", (New-Object Text.UTF8Encoding($false)))
  [IO.File]::WriteAllText((Join-Path $profileDir 'cordis.patch.yml'), "[]`n", (New-Object Text.UTF8Encoding($false)))

  $link = Join-Path $profileDir 'node_modules/dsh-rovewire-local-lab'
  if (-not (Test-Path $link)) {
    New-Item -ItemType Junction -Path $link -Target (Join-Path $repo 'scripts/local-lab') | Out-Null
  }
  Write-Output 'Prepared the isolated Windows DSH Web profile.'
}

function Invoke-Start {
  Assert-Isolated
  Invoke-Prepare
  if ($null -ne (Get-Health $health)) { throw "Port $Port already serves $health." }
  $existingPid = if (Test-Path $pidfile) { [int](Get-Content $pidfile -Raw) } else { 0 }
  if ($null -ne (Get-DshProcess $existingPid)) { throw "The harness is already running (PID $existingPid)." }

  # Select the host-session scenario: a bare name resolves to scenarios/host-<name>.json,
  # 'none' clears host mode, and any other value is treated as a file path.
  if ($Scenario -ne '') {
    $scenarioTarget = Join-Path $state 'scenario.json'
    if ($Scenario -eq 'none') {
      Remove-Item $scenarioTarget -Force -ErrorAction SilentlyContinue
    } else {
      $scenarioPath = if ($Scenario -notmatch '[\\/]') { Join-Path $PSScriptRoot ("scenarios/host-" + $Scenario + ".json") } else { $Scenario }
      if (-not (Test-Path $scenarioPath)) { throw "Scenario file not found: $scenarioPath" }
      Copy-Item -Force $scenarioPath $scenarioTarget
      # Host mode keeps its own replica; start each run from a clean one so the
      # simulator's re-seeded native log is not compared against a stale cursor.
      $hostReplica = Join-Path $state 'replica-host'
      if (Test-Path $hostReplica) { Remove-Item -Recurse -Force $hostReplica }
    }
  }

  $bin = Join-Path $runtime 'node_modules/@deepseek-ai/dsh/lib/bin.js'
  $saved = @{}
  foreach ($name in 'DSH_HOME', 'ROVEWIRE_LAB_STATE', 'ROVEWIRE_LAB_MODE', 'DSH_TELEMETRY_DISABLED') {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
  }
  try {
    $env:DSH_HOME = $dshHome
    $env:ROVEWIRE_LAB_STATE = $state
    $env:ROVEWIRE_LAB_MODE = 'simulated'
    $env:DSH_TELEMETRY_DISABLED = '1'
    Set-Content -Path $stdout -Value '' -NoNewline
    Set-Content -Path $stderr -Value '' -NoNewline
    $process = Start-Process -FilePath 'node.exe' -ArgumentList @('--expose-internals', $bin, '--profile', 'rovewire-lab', '--host', '127.0.0.1', '--port', "$Port", '--no-open') -WorkingDirectory $repo -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -WindowStyle Hidden
  } finally {
    foreach ($name in $saved.Keys) {
      [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process')
    }
  }
  Set-Content -Path $pidfile -Value $process.Id -NoNewline

  $deadline = (Get-Date).AddSeconds($StartupTimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    $body = Get-Health $health
    if ($null -ne $body) {
      Write-IsolationNote
      Write-Output "DSH Web lab ready: $url/$body"
      Write-Output "PID $($process.Id). Read the authenticated startup URL from $stdout."
      return
    }
    if ($process.HasExited) { break }
    Start-Sleep -Milliseconds 250
  }

  $tail = @()
  foreach ($path in $stdout, $stderr) {
    if (Test-Path $path) { $tail += Get-Content $path -Tail 40 -ErrorAction SilentlyContinue }
  }
  if ($null -ne (Get-DshProcess $process.Id)) {
    & taskkill.exe /PID $process.Id /T /F | Out-Null
  }
  Remove-Item $pidfile -Force -ErrorAction SilentlyContinue
  throw ("The isolated Windows DSH Web lab did not become reachable on $health.`n" + ($tail -join "`n"))
}

function Invoke-Status {
  Assert-Isolated
  Write-IsolationNote
  $body = Get-Health $health
  if ($null -ne $body) {
    $processId = if (Test-Path $pidfile) { [int](Get-Content $pidfile -Raw) } else { 0 }
    Write-Output "Running on $url/$body (PID $processId)."
  } else {
    Write-Output 'Rovewire Windows DSH lab is stopped.'
  }
}

function Invoke-Stop {
  Assert-Isolated
  $processId = if (Test-Path $pidfile) { [int](Get-Content $pidfile -Raw) } else { 0 }
  if ($null -eq (Get-DshProcess $processId)) {
    Remove-Item $pidfile -Force -ErrorAction SilentlyContinue
    Write-Output 'Rovewire Windows DSH lab is already stopped.'
    return
  }
  & taskkill.exe /PID $processId /T /F | Out-Null
  for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
    if ($null -eq (Get-Health $health)) { break }
    Start-Sleep -Milliseconds 200
  }
  if ($null -ne (Get-Health $health)) { throw "The lab still serves $health after stopping PID $processId." }
  Remove-Item $pidfile -Force -ErrorAction SilentlyContinue
  Write-Output "Rovewire Windows DSH lab stopped (PID $processId)."
}

function Invoke-Regression {
  Assert-Isolated
  Push-Location $repo
  try {
    & npm.cmd test
    if ($LASTEXITCODE -ne 0) { throw 'npm test failed.' }
    Write-Output 'Run the dsh2dsh UI/requester regressions explicitly with:'
    Write-Output '  node --test .test-dist/tests/minimal-ui.test.js .test-dist/tests/dsh-requester.test.js'
    Write-Output '  node --test .test-dist/tests/host-session-fixture.test.js'
  } finally {
    Pop-Location
  }
}

switch ($Action) {
  'Prepare' { Invoke-Prepare }
  'Start' { Invoke-Start }
  'Status' { Invoke-Status }
  'Stop' { Invoke-Stop }
  'Regression' { Invoke-Regression }
}