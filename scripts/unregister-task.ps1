<#
.SYNOPSIS
  Stops and removes the Task Scheduler task created by register-task.ps1.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\unregister-task.ps1
#>
[CmdletBinding()]
param(
  [string]$TaskName = 'TicketAgent'
)

$ErrorActionPreference = 'Stop'

$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-Host "No task named '$TaskName'. Nothing to do."
  return
}
if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $TaskName }
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
Write-Host "Removed task '$TaskName'."
