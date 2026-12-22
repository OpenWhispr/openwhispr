# Removes OpenWhispr's local data from a Windows device being offboarded (#3323).
# Intended for MDM tools running as SYSTEM (e.g. Intune) while the target user is signed out.
#
#   wipe-local-data-windows.ps1 [-IncludeModels] [-UserProfile C:\Users\name, ...]
#
# Covers every signed-out profile in the Windows profiles folder (C:\Users) with OpenWhispr
# data unless profiles are named. Signed-in profiles, and shared folders while anyone is
# signed in, are skipped (exit 1) so SYSTEM never deletes where a live session could redirect
# it with a junction; deploy WipeLocalDataOnLaunch or re-run after sign-out.
# Models stay unless -IncludeModels is passed. Audit logs and wipe records stay.
# See docs/mdm-local-data-wipe.md.

[CmdletBinding()]
param(
  [switch]$IncludeModels,
  [ValidateScript({ Test-Path -LiteralPath $_ -PathType Container })]
  [string[]]$UserProfile
)

$ErrorActionPreference = "Stop"

# Kept in sync with src/helpers/localDataWipe.js (verified by tests).
$keptUserData = @("audit", "meeting-audit-session.json", "meeting-audit-session.json.tmp", "local-data-wipe.json", "local-data-wipe.json.tmp", "globe-preference-state.json")
$modelUserData = @("installed-models.json")
$modelCacheRoot = @("whisper-models", "parakeet-models", "diarization-models", "models", "whisper-vad", "voice-models")
$modelCache = @("whisper-models", "parakeet-models", "diarization-models", "models", "whisper-vad", "voice-models", "embedding-models")
$tempPrefixes = @("ow-", "openwhispr-", "whisper-input-", "whisper-output-", "parakeet-", "enterprise-buffer-", "enterprise-chunks-", "kwin-active-class-")

$script:Failed = $false
$script:ProfileFailed = $false
$script:ProfileTouched = $false

$profileList = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList"

function Normalize-ProfilePath([string]$Path) {
  return [IO.Path]::GetFullPath($Path).TrimEnd('\').ToLowerInvariant()
}

# Profiles of the local, domain (S-1-5-21) and Entra ID (S-1-12-1) accounts whose registry hive
# is loaded, which means signed in. Any error stops the script (exit 1): a profile in use must
# never pass for a signed-out one.
function Get-SignedInProfiles {
  $signedIn = @{}
  foreach ($sid in [Microsoft.Win32.Registry]::Users.GetSubKeyNames()) {
    if ($sid -notmatch '^S-1-(5-21|12-1)-[\d-]+$') { continue }
    $imagePath = (Get-ItemProperty -LiteralPath "$profileList\$sid" -Name ProfileImagePath).ProfileImagePath
    $signedIn[(Normalize-ProfilePath $imagePath)] = $true
  }
  return $signedIn
}

function Test-ReparsePoint([string]$Path) {
  try {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    return [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
  } catch {
    return $true
  }
}

function Mark-ProfileFailed {
  $script:Failed = $true
  $script:ProfileFailed = $true
}

# Ensures no intermediate folder under $Base is a junction/symlink before touching its children.
function Test-SafeChain([string]$Base, [string[]]$Segments) {
  $cur = $Base
  foreach ($seg in $Segments) {
    $cur = Join-Path $cur $seg
    if (-not (Test-Path -LiteralPath $cur)) { return $true }
    if (Test-ReparsePoint $cur) {
      Write-Warning "Skipping reparse point: $cur"
      Mark-ProfileFailed
      return $false
    }
  }
  return $true
}

# Recursively removes files/folders without traversing nested junctions/symlinks
# (Windows PowerShell 5.1's Remove-Item -Recurse follows nested reparse points).
function Remove-SafeEntry([IO.FileSystemInfo]$Entry) {
  try {
    if ($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      $Entry.Delete()
      $script:ProfileTouched = $true
      return
    }
    if ($Entry -is [IO.DirectoryInfo]) {
      foreach ($child in Get-ChildItem -LiteralPath $Entry.FullName -Force -ErrorAction Stop) {
        Remove-SafeEntry $child
      }
      if ($Entry.Attributes -band [IO.FileAttributes]::ReadOnly) {
        $Entry.Attributes = $Entry.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly)
      }
      $Entry.Delete()
      $script:ProfileTouched = $true
      return
    }
    Remove-Item -LiteralPath $Entry.FullName -Force -ErrorAction Stop
    $script:ProfileTouched = $true
  } catch {
    Write-Warning "Failed to remove $($Entry.FullName): $_"
    Mark-ProfileFailed
  }
}

function Remove-PathIfPresent([string]$TargetPath) {
  if (-not (Test-Path -LiteralPath $TargetPath)) { return }
  try {
    $item = Get-Item -LiteralPath $TargetPath -Force -ErrorAction Stop
    Remove-SafeEntry $item
  } catch {
    Write-Warning "Failed to inspect ${TargetPath}: $_"
    Mark-ProfileFailed
  }
}

function Clean-DirectoryEntries([string]$DirPath, [string[]]$KeepNames) {
  if (-not (Test-Path -LiteralPath $DirPath)) { return }
  if ((Test-ReparsePoint $DirPath) -or -not (Test-Path -LiteralPath $DirPath -PathType Container)) {
    Write-Warning "Skipping non-directory or reparse point: $DirPath"
    Mark-ProfileFailed
    return
  }
  try {
    $entries = Get-ChildItem -LiteralPath $DirPath -Force -ErrorAction Stop
  } catch {
    Write-Warning "Failed to list ${DirPath}: $_"
    Mark-ProfileFailed
    return
  }
  foreach ($entry in $entries) {
    if ($KeepNames -contains $entry.Name) { continue }
    Remove-SafeEntry $entry
  }
}

function Get-TempEntries([string]$DirPath) {
  if (-not (Test-Path -LiteralPath $DirPath)) { return }
  if ((Test-ReparsePoint $DirPath) -or -not (Test-Path -LiteralPath $DirPath -PathType Container)) {
    Write-Warning "Skipping non-directory or reparse point: $DirPath"
    Mark-ProfileFailed
    return
  }
  try {
    $entries = Get-ChildItem -LiteralPath $DirPath -Force -ErrorAction Stop
  } catch {
    Write-Warning "Failed to list temp directory ${DirPath}: $_"
    Mark-ProfileFailed
    return
  }
  foreach ($entry in $entries) {
    foreach ($prefix in $tempPrefixes) {
      if ($entry.Name.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        $entry
        break
      }
    }
  }
}

$usersRoot = (Get-ItemProperty -LiteralPath $profileList -Name ProfilesDirectory).ProfilesDirectory
$userFolders = Get-ChildItem -LiteralPath $usersRoot -Directory -Force | Select-Object -ExpandProperty FullName

$profiles = if ($UserProfile) {
  # Only a real profile folder: the signed-in check compares paths, so another way to spell one
  # (through a junction such as C:\Documents and Settings, or a share) would get past it.
  foreach ($named in $UserProfile) {
    $full = Normalize-ProfilePath (Convert-Path -LiteralPath $named)
    $folder = $userFolders | Where-Object { (Normalize-ProfilePath $_) -eq $full }
    if ($folder) {
      $folder
    } else {
      Write-Warning "Skipping ${named}: not a profile folder in $usersRoot"
      $script:Failed = $true
    }
  }
} else {
  $userFolders | Where-Object {
    -not (Test-ReparsePoint $_) -and (Test-Path -LiteralPath (Join-Path $_ "AppData\Roaming\open-whispr"))
  }
}

$userKeep = @($keptUserData)
$cacheKeep = @()
if (-not $IncludeModels) {
  $userKeep += $modelUserData
  $cacheKeep += $modelCache
}

foreach ($userDir in $profiles) {
  $script:ProfileFailed = $false
  $script:ProfileTouched = $false

  if (Test-ReparsePoint $userDir) {
    Write-Warning "Skipping reparse point profile: $userDir"
    Mark-ProfileFailed
    continue
  }

  if ((Get-SignedInProfiles).ContainsKey((Normalize-ProfilePath $userDir))) {
    Write-Warning "Skipping signed-in profile: $userDir (sign the user out and re-run, or deploy WipeLocalDataOnLaunch)"
    Mark-ProfileFailed
    continue
  }

  if (Test-SafeChain $userDir @("AppData", "Roaming")) {
    Clean-DirectoryEntries (Join-Path $userDir "AppData\Roaming\open-whispr") $userKeep
  }
  if (Test-SafeChain $userDir @(".cache")) {
    Clean-DirectoryEntries (Join-Path $userDir ".cache\openwhispr") $cacheKeep
  }
  if (Test-SafeChain $userDir @(".openwhispr")) {
    Remove-PathIfPresent (Join-Path $userDir ".openwhispr\cli-bridge.json")
    Remove-PathIfPresent (Join-Path $userDir ".openwhispr\cli-config.json")
  }
  if (Test-SafeChain $userDir @("AppData", "Local", "Temp")) {
    Get-TempEntries (Join-Path $userDir "AppData\Local\Temp") | ForEach-Object { Remove-SafeEntry $_ }
  }

  if ($script:ProfileTouched -and -not $script:ProfileFailed) {
    Write-Output "Cleaned OpenWhispr local data in $userDir"
  }
}

# Shared folders the app falls back to when a user's own temp or cache path won't do.
$sharedEntries = foreach ($fallback in @((Join-Path $env:ProgramData "OpenWhispr"), (Join-Path $env:SystemDrive "OpenWhispr"))) {
  if (-not (Test-Path -LiteralPath $fallback)) { continue }
  if ((Test-ReparsePoint $fallback) -or -not (Test-Path -LiteralPath $fallback -PathType Container)) {
    Write-Warning "Skipping non-directory or reparse point: $fallback"
    $script:Failed = $true
    continue
  }
  Get-TempEntries (Join-Path $fallback "temp")
  $sharedCache = Join-Path $fallback "cache"
  if ($IncludeModels -and (Test-Path -LiteralPath $sharedCache)) {
    if ((Test-ReparsePoint $sharedCache) -or -not (Test-Path -LiteralPath $sharedCache -PathType Container)) {
      Write-Warning "Skipping non-directory or reparse point: $sharedCache"
      $script:Failed = $true
    } else {
      try {
        Get-ChildItem -LiteralPath $sharedCache -Force -ErrorAction Stop | Where-Object { $modelCacheRoot -contains $_.Name }
      } catch {
        Write-Warning "Failed to list ${sharedCache}: $_"
        $script:Failed = $true
      }
    }
  }
}
if ($sharedEntries) {
  if ((Get-SignedInProfiles).Count -gt 0) {
    Write-Warning "Skipping shared OpenWhispr folders while someone is signed in"
    $script:Failed = $true
  } else {
    $sharedEntries | ForEach-Object { Remove-SafeEntry $_ }
  }
}

if ($script:Failed) { exit 1 }
exit 0
