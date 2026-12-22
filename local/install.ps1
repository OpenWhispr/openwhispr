# Install the build that update.ps1 prepared. Run from your own terminal, not a sandbox.
# Waits if you are using the computer or the microphone while the app is running.
# -Force installs right away.
param([switch]$Force)
. (Join-Path $PSScriptRoot 'common.ps1')

$exe = Join-Path $env:LOCALAPPDATA 'Programs\open-whispr\OpenWhispr.exe'
$alt = Join-Path $env:LOCALAPPDATA 'Programs\OpenWhispr\OpenWhispr.exe'

function Get-App { Get-Process -Name 'OpenWhispr' -ErrorAction SilentlyContinue }
function Get-AppPath { @($exe, $alt) | Where-Object { Test-Path $_ } | Select-Object -First 1 }

function Test-MicInUse {
    $root = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone'
    $keys = Get-ChildItem $root -Recurse -ErrorAction SilentlyContinue
    [bool]($keys | Where-Object { $_.GetValue('LastUsedTimeStop') -eq 0 -and $_.GetValue('LastUsedTimeStart') })
}

function Get-IdleMinutes {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Idle {
    [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
    public static double Minutes() {
        var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i);
        GetLastInputInfo(ref i);
        return unchecked((uint)Environment.TickCount - i.dwTime) / 60000.0;
    }
}
'@
    [Idle]::Minutes()
}

function Install-Setup([string]$Setup) {
    Get-App | Stop-Process -Force -Confirm:$false
    Start-Sleep -Seconds 2
    $p = Start-Process $Setup -ArgumentList '/S' -PassThru -Wait
    if ($p.ExitCode -ne 0) { return $false }
    $path = Get-AppPath
    if (-not $path) { return $false }
    Start-Process explorer.exe "`"$path`""   # detached, so closing the terminal leaves it open
    Start-Sleep -Seconds 20
    [bool](Get-App)
}

if (-not (Test-Path $Pending)) { Write-Output 'RESULT: NOTHING TO INSTALL.'; exit 0 }
if (-not $Force -and (Get-App) -and ((Test-MicInUse) -or (Get-IdleMinutes) -lt 10)) {
    Write-Output 'RESULT: DEFERRED. OpenWhispr is running and you are active. It will install on a later run.'
    exit 0
}

if (Install-Setup $NextSetup) {
    Move-Item $NextSetup $LastSetup -Force
    Move-Item $Pending $Installed -Force
    Write-Output 'RESULT: INSTALLED and running.'
}
elseif (Test-Path $LastSetup) {
    $ok = Install-Setup $LastSetup
    Write-Output "RESULT: FAILED to start the new build. Reinstalled the previous one (running: $ok)."
}
else { Write-Output 'RESULT: FAILED. The new build did not install or start.' }
