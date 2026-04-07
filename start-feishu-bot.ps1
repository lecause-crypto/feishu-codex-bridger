param(
  [switch]$Restart,
  [switch]$RunBotWindow
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$logDir = Join-Path $repoRoot '.runtime'
$watchdogLog = Join-Path $logDir 'watchdog.log'
$pidFile = Join-Path $logDir 'bot.pid'
$restartFile = Join-Path $logDir 'restart.request'
$windowTitle = 'FeishuCodexBridger'

New-Item -ItemType Directory -Force -Path $logDir | Out-Null

Set-Location $repoRoot

$npmCmd = (Get-Command npm.cmd -ErrorAction Stop).Source

function Write-Log([string]$message) {
  Add-Content -Path $watchdogLog -Value $message -Encoding utf8
}

function Read-PidFileValue {
  if (-not (Test-Path $pidFile)) {
    return $null
  }

  return (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
}

function Get-TrackedPid {
  if (-not (Test-Path $pidFile)) {
    return $null
  }

  $rawPid = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
  if (-not $rawPid) {
    Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
    return $null
  }

  $parsedPid = 0
  if (-not [int]::TryParse($rawPid, [ref]$parsedPid)) {
    Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
    return $null
  }

  return $parsedPid
}

function Is-Alive([int]$processId) {
  return $null -ne (Get-Process -Id $processId -ErrorAction SilentlyContinue)
}

if ($RunBotWindow) {
  $Host.UI.RawUI.WindowTitle = $windowTitle
  $env:FEISHU_BOT_SUPERVISED = '1'
  Set-Content -Path $pidFile -Value $PID -Encoding utf8
  Write-Log ("[{0}] bot window attached pid={1}" -f (Get-Date -Format s), $PID)
  Write-Host ('[' + (Get-Date -Format s) + '] bot window started pid=' + $PID)
  Write-Host ('[' + (Get-Date -Format s) + '] supervisor active in ' + $repoRoot)

  try {
    while ($true) {
      Write-Host ('[' + (Get-Date -Format s) + '] running npm start in ' + $repoRoot)
      & $npmCmd start
      $exitCode = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 0 }

      if (Test-Path $restartFile) {
        Remove-Item -Force $restartFile -ErrorAction SilentlyContinue
        Write-Log ("[{0}] restart request detected; relaunching npm start in-place" -f (Get-Date -Format s))
        Write-Host ('[' + (Get-Date -Format s) + '] restart request detected; relaunching bot')
        continue
      }

      Write-Log ("[{0}] bot window exiting pid={1} exitCode={2}" -f (Get-Date -Format s), $PID, $exitCode)
      break
    }
  }
  finally {
    $trackedPid = if (Test-Path $pidFile) {
      (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
    } else {
      ''
    }

    if ($trackedPid -eq [string]$PID) {
      Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
    }
  }

  exit 0
}

$trackedPid = Get-TrackedPid
if (-not $Restart -and $trackedPid -and (Is-Alive $trackedPid)) {
  $message = "[{0}] bot already running pid={1}" -f (Get-Date -Format s), $trackedPid
  Write-Log $message
  Write-Host $message
  exit 0
}

if ($trackedPid -and -not $Restart) {
  Write-Log ("[{0}] removing stale pid file pid={1}" -f (Get-Date -Format s), $trackedPid)
  Remove-Item -Force $pidFile -ErrorAction SilentlyContinue
}

if ($Restart) {
  Write-Log ("[{0}] restart requested; launching replacement window" -f (Get-Date -Format s))
}

$startMessage = "[{0}] starting bot" -f (Get-Date -Format s)
Write-Log $startMessage

$childProcess = Start-Process `
  -FilePath 'powershell.exe' `
  -ArgumentList @('-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-RunBotWindow') `
  -PassThru

$launchMessage = "[{0}] bot window launched launcherPid={1}" -f (Get-Date -Format s), $childProcess.Id
Write-Log $launchMessage
Write-Host $launchMessage
