$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$taskName = 'FeishuCodexBridger'
$startScript = Join-Path $repoRoot 'start-feishu-bot.ps1'
$powerShell = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"

if (-not (Test-Path $startScript)) {
  throw "Start script not found: $startScript"
}

$action = New-ScheduledTaskAction `
  -Execute $powerShell `
  -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$startScript`""

$logonTrigger = New-ScheduledTaskTrigger -AtLogOn
$repeatTrigger = New-ScheduledTaskTrigger -Daily -At 00:00
$repeatTrigger.Repetition.Interval = 'PT10M'
$repeatTrigger.Repetition.Duration = 'P1D'

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -StartWhenAvailable

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger @($logonTrigger, $repeatTrigger) `
  -Settings $settings `
  -Description 'Start feishu-codex-bridger on logon and check every 10 minutes' `
  -Force | Out-Null

Write-Host "Scheduled task registered: $taskName"
