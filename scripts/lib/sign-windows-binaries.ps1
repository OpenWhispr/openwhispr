# Authenticode helpers for Windows binary signing workflows.
#
#   sign-windows-binaries.ps1 -Mode find-unsigned -Dir <dir>
#       Lists every .exe/.dll in <dir> that has no Authenticode signature and
#       writes them (absolute paths, comma separated) to the step output `files`.
#       A file with a valid signature is never re-signed: App Control publisher
#       rules depend on the vendor's signature. A file whose signature is present
#       but invalid (tampered, untrusted) fails the job instead of being signed.
#       Microsoft MSVC runtime DLLs must carry Microsoft's signature.
#
#   sign-windows-binaries.ps1 -Mode verify -Dir <dir>
#       Fails unless every .exe/.dll in <dir> has a valid, timestamped signature
#       (signtool verify /pa /tw plus a timestamp check).

param(
    [Parameter(Mandatory = $true)][ValidateSet('find-unsigned', 'verify')][string]$Mode,
    [Parameter(Mandatory = $true)][string]$Dir
)

$ErrorActionPreference = 'Stop'

# Third-party DLLs bundled alongside binaries that Microsoft always signs;
# an unsigned one indicates a broken or tampered redistributable.
$mustBeVendorSigned = @('msvcp140*.dll', 'vcruntime140*.dll', 'vcomp140*.dll')

function Test-NameLike([string]$name, [string[]]$patterns) {
    foreach ($p in $patterns) { if ($name -like $p) { return $true } }
    return $false
}

function Get-Binaries([string]$path) {
    $bins = @(Get-ChildItem -Path $path -File -Recurse | Where-Object { $_.Extension -in '.exe', '.dll' })
    if ($bins.Count -eq 0) { throw "No .exe or .dll files found in $path" }
    return $bins
}

function Get-SignTool {
    $fromPath = Get-Command signtool.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1 -ExpandProperty Source
    if ($fromPath) { return $fromPath }

    $kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $tool = Get-ChildItem -Path $kits -Filter signtool.exe -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match '\\10\.0\.[0-9.]+\\x64\\signtool\.exe$' } |
        Sort-Object { [version]$_.Directory.Parent.Name } -Descending |
        Select-Object -First 1
    if (-not $tool) { throw "signtool.exe not found on PATH or under $kits" }
    return $tool.FullName
}

$bins = Get-Binaries $Dir

if ($Mode -eq 'find-unsigned') {
    $unsigned = @()
    foreach ($f in $bins) {
        $sig = Get-AuthenticodeSignature -FilePath $f.FullName
        $signer = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { '-' }
        Write-Host ("{0,-40} {1,-14} {2}" -f $f.Name, $sig.Status, $signer)
        if ($sig.Status -eq 'Valid') { continue }
        if ($sig.Status -ne 'NotSigned') {
            throw "$($f.Name) has a signature that is not valid ($($sig.Status): $($sig.StatusMessage)). Refusing to sign over it."
        }
        if (Test-NameLike $f.Name $mustBeVendorSigned) {
            throw "$($f.Name) should carry Microsoft's signature but is unsigned. Refusing to sign it as ours."
        }
        $unsigned += $f.FullName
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
    Add-Content -Path $env:GITHUB_OUTPUT -Value "files=$joined"
    exit 0
}

# verify
$signtool = Get-SignTool
$failed = @()
foreach ($f in $bins) {
    $out = & $signtool verify /pa /tw $f.FullName 2>&1 | Out-String
    $code = $LASTEXITCODE
    $sig = Get-AuthenticodeSignature -FilePath $f.FullName
    $signer = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { '-' }
    $stamped = $null -ne $sig.TimeStamperCertificate

    $problems = @()
    if ($code -ne 0) { $problems += "signtool exit $code" }
    if ($out -match 'SignTool Warning') { $problems += 'signtool warning (likely no timestamp)' }
    if ($sig.Status -ne 'Valid') { $problems += "status $($sig.Status)" }
    if (-not $stamped) { $problems += 'not timestamped' }

    if ($problems) {
        Write-Host "FAIL $($f.Name): $($problems -join '; ')"
        Write-Host $out
        $failed += $f.Name
    } else {
        Write-Host "OK   $($f.Name)  [$signer]"
    }
}

if ($failed) { throw "Not validly signed and timestamped: $($failed -join ', ')" }
Write-Host "All $($bins.Count) binaries in $Dir are signed and timestamped."
