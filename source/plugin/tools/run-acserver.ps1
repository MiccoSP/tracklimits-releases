# Runs the AC dedicated server and saves its console output, for troubleshooting.
# Usage: & .\tools\run-acserver.ps1 "C:\...\assettocorsa\server"
param([Parameter(Mandatory = $true)][string]$ServerDir)

$logDir = Join-Path $PSScriptRoot "..\data\logs"
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir "acserver-console.log"
Write-Host "AC server console is also saved to $log"
Set-Location $ServerDir
& .\acServer.exe 2>&1 | ForEach-Object { "$(Get-Date -Format 'HH:mm:ss.fff') $_" } | Tee-Object -FilePath $log
