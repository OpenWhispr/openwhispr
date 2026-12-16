# Authenticode helpers for Windows binary signing workflows.
#
#   sign-windows-binaries.ps1 -Mode find-unsigned -Dir <dir> [-ReleasePublisher <dn>]
#       Inspects embedded Authenticode signatures on every .exe/.dll in <dir>
#       and writes unsigned files (absolute paths, comma separated) to the
#       GitHub Actions step output `files` (when GITHUB_OUTPUT is set).
#       Microsoft MSVC runtime DLLs must already carry a valid embedded
#       Microsoft signature (never re-signed as ours). Any binary with an
#       invalid or unapproved embedded signature fails the job.
#
#   sign-windows-binaries.ps1 -Mode verify -Dir <dir> [-ReleasePublisher <dn>]
#       Fails unless every .exe/.dll in <dir> passes `signtool verify /pa /tw`
#       (embedded signature + RFC 3161 timestamp) with an approved publisher DN
#       (Microsoft for bundled MSVC runtime DLLs; ReleasePublisher for .exe,
#       and ReleasePublisher or Microsoft for other DLLs).

param(
    [Parameter(Mandatory = $true)][ValidateSet('find-unsigned', 'verify')][string]$Mode,
    [Parameter(Mandatory = $true)][string]$Dir,
    [string]$ReleasePublisher = 'CN=Gizmo Labs Inc., O=Gizmo Labs Inc., L=Wilmington, S=Delaware, C=US'
)

$ErrorActionPreference = 'Stop'

$microsoftPublisher = 'O=Microsoft Corporation, C=US'
$mustBeVendorSigned = @('msvcp140*.dll', 'vcruntime140*.dll', 'vcomp140*.dll')

function Test-NameLike([string]$name, [string[]]$patterns) {
    foreach ($p in $patterns) { if ($name -like $p) { return $true } }
    return $false
}

function Parse-Dn([string]$dn) {
    $fields = @{}
    if ([string]::IsNullOrWhiteSpace($dn)) { return $fields }
    foreach ($part in [regex]::Split($dn, ',\s*(?=(?:[^"]*"[^"]*")*[^"]*$)')) {
        $eq = $part.IndexOf('=')
        if ($eq -lt 1) { continue }
        $key = $part.Substring(0, $eq).Trim().ToUpperInvariant()
        $val = $part.Substring($eq + 1).Trim().Trim('"')
        $fields[$key] = $val
    }
    return $fields
}

function Test-PublisherMatch([string]$actualDn, [string]$expectedDn) {
    $actual = Parse-Dn $actualDn
    $expected = Parse-Dn $expectedDn
    if ($expected.Count -eq 0) { return $actual['CN'] -eq $expectedDn }
    foreach ($key in $expected.Keys) {
        $actualVal = if ($key -eq 'S' -or $key -eq 'ST') {
            if ($actual.ContainsKey('S')) { $actual['S'] } else { $actual['ST'] }
        } else {
            $actual[$key]
        }
        if ($actualVal -ne $expected[$key]) { return $false }
    }
    return $true
}

function Get-Binaries([string]$path) {
    $bins = @(Get-ChildItem -LiteralPath $path -File -Recurse -Force | Where-Object { $_.Extension -in '.exe', '.dll' })
    if ($bins.Count -eq 0) { throw "No .exe or .dll files found in $path" }
    return $bins
}

function Get-SignTool {
    $fromPath = Get-Command signtool.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if ($fromPath) { return $fromPath }

    $sdkBin = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Windows Kits\10\bin'
    $tool = Get-ChildItem -LiteralPath $sdkBin -Directory -ErrorAction SilentlyContinue |
        Where-Object Name -Match '^\d+\.\d+\.\d+\.\d+$' |
        Sort-Object { [version]$_.Name } -Descending |
        ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
    if (-not $tool) { throw "signtool.exe not found on PATH or under $sdkBin" }
    return $tool
}

function Get-EmbeddedCertificateSubject([string]$filePath) {
    $cert = $null
    try {
        $cert = [Security.Cryptography.X509Certificates.X509Certificate]::CreateFromSignedFile($filePath)
        return $cert.Subject
    } catch {
        return $null
    } finally {
        if ($null -ne $cert) { $cert.Dispose() }
    }
}

function Invoke-SignToolVerify([string]$signtool, [string]$filePath) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $global:LASTEXITCODE = 1
        $diagnostic = & $signtool verify /pa /tw $filePath 2>&1 | Out-String
        return @{ ExitCode = $global:LASTEXITCODE; Output = $diagnostic.Trim() }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Test-ApprovedPublisher([System.IO.FileInfo]$file, [string]$subject) {
    if ([string]::IsNullOrWhiteSpace($subject)) { return $false }
    if (Test-NameLike $file.Name $mustBeVendorSigned) {
        return Test-PublisherMatch $subject $microsoftPublisher
    }
    if (Test-PublisherMatch $subject $ReleasePublisher) { return $true }
    if ($file.Extension -ieq '.dll' -and (Test-PublisherMatch $subject $microsoftPublisher)) {
        return $true
    }
    return $false
}

$bins = Get-Binaries $Dir
$signtool = Get-SignTool

if ($Mode -eq 'find-unsigned') {
    $unsigned = @()
    foreach ($f in $bins) {
        $subject = Get-EmbeddedCertificateSubject $f.FullName
        if ($null -eq $subject) {
            Write-Host ("{0,-40} {1,-14} {2}" -f $f.Name, 'NotSigned', '-')
            if (Test-NameLike $f.Name $mustBeVendorSigned) {
                throw "$($f.Name) must carry Microsoft's embedded signature but is unsigned. Refusing to sign it as ours."
            }
            $unsigned += $f.FullName
            continue
        }

        $verify = Invoke-SignToolVerify $signtool $f.FullName
        $hasWarning = $verify.Output -match 'SignTool Warning'
        $status = if ($verify.ExitCode -eq 0 -and -not $hasWarning) { 'Valid' } else { "Invalid($($verify.ExitCode))" }
        Write-Host ("{0,-40} {1,-14} {2}" -f $f.Name, $status, $subject)

        if ($verify.ExitCode -ne 0 -or $hasWarning) {
            throw "$($f.Name) has an embedded signature that failed verification ($($verify.Output)). Refusing to sign over it."
        }
        if (-not (Test-ApprovedPublisher $f $subject)) {
            throw "$($f.Name) has an unapproved embedded publisher [$subject]. Refusing to keep or re-sign it."
        }
    }

    if ($unsigned.Count -gt 0) {
        $missing = @('AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET') |
            Where-Object { [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($_)) }
        if ($missing) {
            throw "Signing needed but these repository secrets are not set: $($missing -join ', ')"
        }
    }

    Write-Host "Files to sign: $($unsigned.Count)"
    $unsigned | ForEach-Object { Write-Host "  $_" }

    # One comma-separated line: Add-Content writes CRLFs on Windows, and the
    # signing action only splits multi-line values on LF.
    $joined = $unsigned -join ','
    if ($unsigned | Where-Object { $_ -match '[,\r\n]' }) {
        throw "A file path contains a comma or newline; the signing action can't take it"
    }
    if (-not [string]::IsNullOrEmpty($env:GITHUB_OUTPUT)) {
        Add-Content -Path $env:GITHUB_OUTPUT -Value "files=$joined"
    }
    exit 0
}

# verify
$failed = @()
foreach ($f in $bins) {
    $verify = Invoke-SignToolVerify $signtool $f.FullName
    $signer = Get-EmbeddedCertificateSubject $f.FullName

    $problems = @()
    if ($verify.ExitCode -ne 0) { $problems += "signtool exit $($verify.ExitCode)" }
    if ($verify.Output -match 'SignTool Warning') { $problems += 'signtool warning (likely no timestamp)' }
    if ($null -eq $signer) {
        $problems += 'no embedded certificate'
    } elseif (-not (Test-ApprovedPublisher $f $signer)) {
        $problems += "unapproved publisher [$signer]"
    }

    if ($problems) {
        Write-Host "FAIL $($f.Name): $($problems -join '; ')"
        Write-Host $verify.Output
        $failed += $f.Name
    } else {
        Write-Host "OK   $($f.Name)  [$signer]"
    }
}

if ($failed) { throw "Not validly signed and timestamped with an approved publisher: $($failed -join ', ')" }
Write-Host "All $($bins.Count) binaries in $Dir are signed, timestamped, and publisher-verified."
