<#
.SYNOPSIS
  Registers a Task Scheduler task that starts the orchestrator at logon,
  as the current Windows user, without elevation.

.DESCRIPTION
  Run from a normal (non-elevated) PowerShell after "npm run build".
  The task runs "node dist\main.js start" from the repository root. The
  orchestrator enforces schedule.runWindow itself, so the task only has to
  keep it alive from logon on.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\register-task.ps1
  powershell -ExecutionPolicy Bypass -File scripts\register-task.ps1 -ConfigPath C:\agent\config.local.json
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'TicketAgent',
  [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'This shell is elevated. Open a normal PowerShell: the agent must run as your regular user, never as admin.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$main = Join-Path $repoRoot 'dist\main.js'
if (-not (Test-Path $main)) { throw "Not built yet: $main is missing. Run 'npm run build' first." }

if (-not $ConfigPath) { $ConfigPath = Join-Path $repoRoot 'config.local.json' }
$ConfigPath = (Resolve-Path $ConfigPath).Path

$node = (Get-Command node.exe -ErrorAction Stop).Source
$user = "$env:USERDOMAIN\$env:USERNAME"

$action = New-ScheduledTaskAction -Execute $node `
  -Argument "`"$main`" start --config `"$ConfigPath`"" `
  -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName `
  -Description 'Ticket agent orchestrator (runs as the logged-on user, not elevated).' `
  -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null

Write-Host "Registered task '$TaskName' for $user. It starts at the next logon; to start it now run: Start-ScheduledTask -TaskName '$TaskName'"
