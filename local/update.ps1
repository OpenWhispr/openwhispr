# Bring in the latest OpenWhispr commits, build them, and only then move your branch forward.
# Prints one final line starting with RESULT:. Does not install; see install.ps1.
. (Join-Path $PSScriptRoot 'common.ps1')
$log = Join-Path $Logs ("update-{0:yyyy-MM-dd-HHmmss}.log" -f (Get-Date))

function Stop-With([string]$Result) { Write-Output "RESULT: $Result"; Write-Output "LOG: $log"; exit 0 }

function Invoke-Step([string]$Name, [string]$Command) {
    Write-Output "STEP: $Name"
    cmd /c "cd /d `"$Worktree`" && $Command >> `"$log`" 2>&1"
    if ($LASTEXITCODE -ne 0) { Stop-With "FAILED at '$Name'. Your branch and installed app were not changed." }
}

$lock = $null
try {
    try { $lock = [IO.File]::Open((Join-Path $State 'update.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
    catch { Stop-With 'SKIPPED. Another update is already running.' }

    $current = Invoke-Git $Repo 'branch --show-current'
    if ($current -ne $Branch) { Stop-With "SKIPPED. The repo is on '$current', not '$Branch' (work in progress?)." }
    if (Invoke-Git $Repo 'status --porcelain') { Stop-With 'SKIPPED. There are uncommitted changes in the repo.' }

    Invoke-Git $Repo 'fetch --quiet upstream main' | Out-Null
    $head = Invoke-Git $Repo 'rev-parse HEAD'
    $new = [int](Invoke-Git $Repo 'rev-list --count HEAD..upstream/main')
    $have = if (Test-Path $Installed) { (Get-Content $Installed -Raw).Trim() } else { '' }
    $queued = if (Test-Path $Pending) { (Get-Content $Pending -Raw).Trim() } else { '' }
    if ($new -eq 0 -and $head -eq $queued) { Stop-With 'READY. A build is already waiting to be installed.' }
    if ($new -eq 0 -and $head -eq $have) { Stop-With 'UP TO DATE.' }

    Write-Output "STEP: $new new upstream commit(s); preparing the scratch copy"
    if (-not (Test-Path $Worktree)) { Invoke-Git $Repo "worktree add --detach `"$Worktree`" HEAD" | Out-Null }
    Invoke-Git $Worktree 'reset --hard --quiet' | Out-Null
    Invoke-Git $Worktree "checkout --quiet --detach $head" | Out-Null
    cmd /c "git -C `"$Worktree`" merge --no-edit upstream/main >> `"$log`" 2>&1"
    if ($LASTEXITCODE -ne 0) {
        $files = cmd /c "git -C `"$Worktree`" diff --name-only --diff-filter=U"
        cmd /c "git -C `"$Worktree`" merge --abort >nul 2>&1"
        Stop-With "CONFLICT in: $($files -join ', '). Nothing was changed."
    }

    $envFile = Join-Path $Repo '.env'
    if (Test-Path $envFile) { Copy-Item $envFile $Worktree -Force }
    else { New-Item -ItemType File -Force (Join-Path $Worktree '.env') | Out-Null }

    $python = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe'
    if (Test-Path $python) { $env:PYTHON = $python; $env:npm_config_python = $python }
    # A token only raises GitHub's rate limit for the helper downloads.
    $token = cmd /c 'gh auth token 2>nul'
    if ($LASTEXITCODE -eq 0) { $env:GH_TOKEN = $token; $env:GITHUB_TOKEN = $token }

    Invoke-Step 'install dependencies' 'npm ci'
    Invoke-Step 'typecheck' 'npm run typecheck'
    if (Test-Path (Join-Path $Worktree 'local\test.ps1')) {
        Invoke-Step 'tests' 'powershell -NoProfile -ExecutionPolicy Bypass -File local\test.ps1'
    }
    if (Test-Path (Join-Path $Worktree 'dist')) { Remove-Item (Join-Path $Worktree 'dist') -Recurse -Force }
    Invoke-Step 'build installer' 'npm run build:win -- --config local/electron-builder.json --publish never'

    $setup = Get-ChildItem (Join-Path $Worktree 'dist\*.exe') | Sort-Object Length -Descending | Select-Object -First 1
    if (-not $setup) { Stop-With 'FAILED. The build produced no installer.' }

    # Everything passed: move the real branch forward (fast-forward only).
    if ((Invoke-Git $Repo 'branch --show-current') -ne $Branch -or (Invoke-Git $Repo 'status --porcelain')) {
        Stop-With 'SKIPPED. The repo changed while building; will retry next run.'
    }
    $merged = Invoke-Git $Worktree 'rev-parse HEAD'
    Invoke-Git $Repo "merge --ff-only --quiet $merged" | Out-Null
    Copy-Item $setup.FullName $NextSetup -Force
    Set-Content $Pending $merged -Encoding ascii

    # Back up to your fork. A failure here does not affect the app.
    cmd /c "git -C `"$Repo`" push origin $Branch upstream/main:refs/heads/main >> `"$log`" 2>&1"
    $pushed = if ($LASTEXITCODE -eq 0) { 'Fork updated.' } else { 'PUSH FAILED (see log).' }
    Stop-With "READY. Built $new new commit(s), waiting to be installed. $pushed"
}
catch { Stop-With "FAILED. $($_.Exception.Message)" }
finally { if ($lock) { $lock.Close() } }
