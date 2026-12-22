# Shared settings for update.ps1 and install.ps1. Keep this file ASCII (Windows PowerShell 5.1).
$ErrorActionPreference = 'Stop'
$Repo       = Split-Path $PSScriptRoot -Parent
$Branch     = 'chore/local-build-and-updates'   # the branch your app is built from
$Worktree   = "$Repo-update"                    # scratch copy where updates are tried first
$State      = Join-Path $PSScriptRoot 'state'
$Logs       = Join-Path $PSScriptRoot 'logs'
$Pending    = Join-Path $State 'pending.txt'    # commit that is built but not yet installed
$Installed  = Join-Path $State 'installed.txt'  # commit that is installed now
$NextSetup  = Join-Path $State 'next-setup.exe'
$LastSetup  = Join-Path $State 'installed-setup.exe'
New-Item -ItemType Directory -Force $State, $Logs | Out-Null

# Run git and fail loudly. cmd /c keeps PowerShell 5.1 from treating stderr as an error.
function Invoke-Git([string]$Dir, [string]$Arguments) {
    $out = cmd /c "git -C `"$Dir`" $Arguments 2>&1"
    if ($LASTEXITCODE -ne 0) { throw "git $Arguments failed: $($out -join ' | ')" }
    $out
}
