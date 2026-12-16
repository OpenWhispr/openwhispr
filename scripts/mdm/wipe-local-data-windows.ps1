# Removes OpenWhispr's local data from a Windows device being offboarded (#3323).
# Intended for MDM tools running as SYSTEM (e.g. Intune) while the target user is signed out.
#
#   wipe-local-data-windows.ps1 [-IncludeModels] [-UserProfile C:\Users\name, ...]
#
# Covers every signed-out user profile under C:\Users with OpenWhispr data unless profiles
# are named. Signed-in profiles are skipped (exit 1) so a live session is neither disrupted
# nor raced on junctions; deploy WipeLocalDataOnLaunch or re-run after sign-out.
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
$modelCacheRoot = @("whisper-models", "parakeet-models", "diarization-models", "models", "whisper-vad")
$modelCache = @("whisper-models", "parakeet-models", "diarization-models", "models", "whisper-vad", "embedding-models")
$tempPrefixes = @("ow-", "openwhispr-", "whisper-input-", "whisper-output-", "parakeet-", "enterprise-buffer-", "enterprise-chunks-", "kwin-active-class-")

$script:Failed = $false
$script:ProfileFailed = $false
$script:ProfileTouched = $false

function Normalize-ProfilePath([string]$Path) {
  $resolved = $Path
  if ($resolved -notmatch '^[A-Za-z]:\\?$') { $resolved = $resolved.TrimEnd('\', '/') }
  try { return [IO.Path]::GetFullPath($resolved).TrimEnd('\').ToLowerInvariant() } catch { return $resolved.ToLowerInvariant() }
}

# Any SID currently loaded in HKEY_USERS (excluding system accounts and _Classes) belongs to a signed-in user.
function Get-SignedInProfiles {
  $signedIn = @{}
  $systemSids = @(".DEFAULT", "S-1-5-18", "S-1-5-19", "S-1-5-20")
  try {
    foreach ($hive in Get-ChildItem -Path "Registry::HKEY_USERS" -ErrorAction SilentlyContinue) {
      $sid = $hive.PSChildName
      if ($systemSids -contains $sid -or $sid.EndsWith("_Classes")) { continue }
      $profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$sid"
      $imagePath = (Get-ItemProperty -LiteralPath $profileKey -Name ProfileImagePath -ErrorAction SilentlyContinue).ProfileImagePath
      if ($imagePath) { $signedIn[(Normalize-ProfilePath $imagePath)] = $true }
    }
  } catch {}
  return $signedIn
}

function Test-ReparsePoint([string]$Path) {
  try {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    return [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
  } catch {
    return $false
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

function Clean-TempDirectory([string]$DirPath) {
  if (-not (Test-Path -LiteralPath $DirPath -PathType Container) -or (Test-ReparsePoint $DirPath)) { return }
  try {
    $entries = Get-ChildItem -LiteralPath $DirPath -Force -ErrorAction Stop
  } catch {
    Write-Warning "Failed to list temp directory ${DirPath}: $_"
    Mark-ProfileFailed
    return
  }
  foreach ($entry in $entries) {
    $matched = $false
    foreach ($prefix in $tempPrefixes) {
      if ($entry.Name.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        $matched = $true
        break
      }
    }
    if ($matched) { Remove-SafeEntry $entry }
  }
}

$signedInProfiles = Get-SignedInProfiles

$profiles = if ($UserProfile) {
  $UserProfile
} else {
  $usersRoot = Join-Path $env:SystemDrive "Users"
  Get-ChildItem -LiteralPath $usersRoot -Directory -Force -ErrorAction SilentlyContinue |
    Where-Object {
      -not (Test-ReparsePoint $_.FullName) -and
      (Test-Path -LiteralPath (Join-Path $_.FullName "AppData\Roaming\open-whispr"))
    } |
    Select-Object -ExpandProperty FullName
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
  if ($userDir -notmatch '^[A-Za-z]:\\?$') { $userDir = $userDir.TrimEnd('\', '/') }

  if (Test-ReparsePoint $userDir) {
    Write-Warning "Skipping reparse point profile: $userDir"
    Mark-ProfileFailed
    continue
  }

  if ($signedInProfiles.ContainsKey((Normalize-ProfilePath $userDir))) {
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
  if (Test-SafeChain $userDir @("AppData", "Local")) {
    Clean-TempDirectory (Join-Path $userDir "AppData\Local\Temp")
  }

  if ($script:ProfileTouched -and -not $script:ProfileFailed) {
    Write-Output "Cleaned OpenWhispr local data in $userDir"
  }
}

# Clean shared Windows fallback folders only when no user is signed in (prevents racing a live session).
if ($signedInProfiles.Count -eq 0) {
  foreach ($fallback in @((Join-Path $env:ProgramData "OpenWhispr"), (Join-Path $env:SystemDrive "OpenWhispr"))) {
    if (-not (Test-Path -LiteralPath $fallback -PathType Container) -or (Test-ReparsePoint $fallback)) { continue }
    Clean-TempDirectory (Join-Path $fallback "temp")
    if ($IncludeModels) {
      $cacheFallback = Join-Path $fallback "cache"
      if ((Test-Path -LiteralPath $cacheFallback -PathType Container) -and -not (Test-ReparsePoint $cacheFallback)) {
        foreach ($dir in $modelCacheRoot) {
          Remove-PathIfPresent (Join-Path $cacheFallback $dir)
        }
      }
    }
  }
}

if ($script:Failed) { exit 1 }
exit 0
