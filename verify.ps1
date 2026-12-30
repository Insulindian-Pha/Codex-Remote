<#
.SYNOPSIS
    Windows verification runner for Codex & AGY Remote Bridge (Phase 1 + Phase 2).
.DESCRIPTION
    Replaces verify.sh on Windows (compatible with Windows PowerShell 5.1 and PowerShell 7+).
    Runs JS syntax checks, Python snapshot tests, Node unit/integration tests (Codex + AGY),
    live MSIX Codex and live AGY ACP+MCP smoke tests, and VSIX packaging verification.
#>
[CmdletBinding()]
param(
    [switch]$SkipLiveCodex,
    [switch]$SkipLiveAgy
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoRoot

function Write-Section([string]$Title) {
    Write-Host ""
    Write-Host "=== $Title ===" -ForegroundColor Cyan
}

function Invoke-Checked {
    param(
        [string]$Label,
        [scriptblock]$Command
    )
    Write-Host "-> $Label" -ForegroundColor Gray
    & $Command
    if ($LASTEXITCODE -ne 0) {
        throw "FAILED ($LASTEXITCODE): $Label"
    }
}

$TempCodexHome = Join-Path ([System.IO.Path]::GetTempPath()) ("cbr-verify-" + [System.Guid]::NewGuid().ToString('N').Substring(0, 12))
New-Item -ItemType Directory -Path $TempCodexHome -Force | Out-Null
$PrevCodexHome = $env:CODEX_HOME
$env:CODEX_HOME = $TempCodexHome

$StepResults = New-Object System.Collections.Generic.List[string]

try {
    # -------------------------------------------------------------------------
    # 1. JS syntax checks (node --check) on ALL .js files under local/ + tests
    # -------------------------------------------------------------------------
    Write-Section "1. JavaScript Syntax Checks (node --check)"
    $LocalJsFiles = Get-ChildItem -Path (Join-Path $RepoRoot 'local') -Recurse -Filter '*.js' -File | Sort-Object FullName
    if ($LocalJsFiles.Count -eq 0) {
        throw "No .js files found under local/"
    }
    foreach ($File in $LocalJsFiles) {
        $Rel = $File.FullName.Substring($RepoRoot.Length + 1)
        Invoke-Checked "node --check $Rel" { node --check $File.FullName }
    }
    $TopJsFiles = Get-ChildItem -Path $RepoRoot -Filter 'test*.js' -File | Sort-Object FullName
    foreach ($File in $TopJsFiles) {
        $Rel = $File.Name
        Invoke-Checked "node --check $Rel" { node --check $File.FullName }
    }
    if (Test-Path (Join-Path $RepoRoot 'probe.js')) {
        Invoke-Checked "node --check probe.js" { node --check (Join-Path $RepoRoot 'probe.js') }
    }
    $StepResults.Add("JS syntax check: PASS ($($LocalJsFiles.Count) local + $($TopJsFiles.Count) test files)")

    # -------------------------------------------------------------------------
    # 2. Python snapshot tests
    # -------------------------------------------------------------------------
    Write-Section "2. Python Snapshot Tests"
    $PyTests = @(
        'test-snapshot.py',
        'test-conflicts.py',
        'test-recovery.py',
        'test-snapshot-win.py'
    )
    foreach ($Name in $PyTests) {
        $Path = Join-Path $RepoRoot $Name
        if (-not (Test-Path $Path)) {
            throw "Required Python test missing: $Name"
        }
        Invoke-Checked "python $Name" { python $Path }
    }
    $StepResults.Add("Python tests: PASS ($($PyTests.Count) suites)")

    # -------------------------------------------------------------------------
    # 3. Node unit & Windows integration tests (Phase 1 + Phase 2 AGY)
    # -------------------------------------------------------------------------
    Write-Section "3. Node.js Unit & Windows Integration Tests"
    $RequiredNodeTests = @(
        'test-targets-win.js',
        'test-host-win.js',
        'test-agy-mcp.js',
        'test-agy-provider.js'
    )
    $UpstreamNodeTests = @(
        'test-paste.js',
        'test-drop.js',
        'test-trace.js',
        'test-ui.js',
        'test-approval.js'
    )
    $NodeRan = 0
    foreach ($Name in $RequiredNodeTests) {
        $Path = Join-Path $RepoRoot $Name
        if (-not (Test-Path $Path)) {
            throw "Required Node test missing: $Name"
        }
        Invoke-Checked "node $Name" { node $Path }
        $NodeRan++
    }
    foreach ($Name in $UpstreamNodeTests) {
        $Path = Join-Path $RepoRoot $Name
        if (Test-Path $Path) {
            Invoke-Checked "node $Name" { node $Path }
            $NodeRan++
        }
    }
    $StepResults.Add("Node tests: PASS ($NodeRan suites)")

    # -------------------------------------------------------------------------
    # 4. Live Smoke Tests (MSIX Codex app-server + AGY ACP & HTTP MCP bridge)
    # -------------------------------------------------------------------------
    Write-Section "4. Live Smoke Tests (Codex + AGY)"
    if ($SkipLiveCodex) {
        Write-Host "   (skip test-live-codex.js via -SkipLiveCodex)" -ForegroundColor Yellow
        $StepResults.Add("Live Codex smoke: SKIPPED")
    } else {
        $LiveCodex = Join-Path $RepoRoot 'test-live-codex.js'
        if (-not (Test-Path $LiveCodex)) {
            throw "Missing live Codex smoke test: test-live-codex.js"
        }
        Invoke-Checked "node test-live-codex.js" { node $LiveCodex }
        $StepResults.Add("Live Codex smoke: PASS")
    }

    if ($SkipLiveAgy) {
        Write-Host "   (skip test-live-agy.js via -SkipLiveAgy)" -ForegroundColor Yellow
        $StepResults.Add("Live AGY smoke: SKIPPED")
    } else {
        $LiveAgy = Join-Path $RepoRoot 'test-live-agy.js'
        if (-not (Test-Path $LiveAgy)) {
            throw "Missing live AGY smoke test: test-live-agy.js"
        }
        Invoke-Checked "node test-live-agy.js" { node $LiveAgy }
        $StepResults.Add("Live AGY smoke: PASS")
    }

    # -------------------------------------------------------------------------
    # 5. VSIX Packaging & Integrity Check
    # -------------------------------------------------------------------------
    Write-Section "5. Packaging Check (build.py + VSIX inspection + SHA-256)"
    Invoke-Checked "python build.py" { python (Join-Path $RepoRoot 'build.py') }

    $PkgJson = Get-Content -Path (Join-Path $RepoRoot 'local\package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $BaseName = "$($PkgJson.name)-$($PkgJson.version)"
    $VsixPath = Join-Path $RepoRoot "dist\$BaseName.vsix"
    $ShaPath = Join-Path $RepoRoot "dist\$BaseName.sha256"

    if (-not (Test-Path $VsixPath)) {
        throw "Expected VSIX not found: $VsixPath"
    }
    if (-not (Test-Path $ShaPath)) {
        throw "Expected SHA-256 manifest not found: $ShaPath"
    }

    Write-Host "-> Inspecting VSIX entries in $VsixPath" -ForegroundColor Gray
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $Zip = [System.IO.Compression.ZipFile]::OpenRead($VsixPath)
    try {
        $Entries = @($Zip.Entries | ForEach-Object { $_.FullName })
    } finally {
        $Zip.Dispose()
    }

    $BackslashEntries = @($Entries | Where-Object { $_ -match '\\' })
    if ($BackslashEntries.Count -gt 0) {
        throw "VSIX contains backslash zip entry names: $($BackslashEntries -join ', ')"
    }
    $RequiredExact = @(
        '[Content_Types].xml',
        'extension.vsixmanifest',
        'extension/package.json',
        'extension/snapshot.py',
        'extension/providers/index.js',
        'extension/providers/codex.js',
        'extension/providers/codex-bin.js',
        'extension/providers/agy.js',
        'extension/providers/agy-bin.js',
        'extension/providers/agy-client.js',
        'extension/providers/mcp-bridge.js'
    )
    foreach ($Req in $RequiredExact) {
        if ($Entries -notcontains $Req) {
            throw "VSIX missing required entry: $Req"
        }
    }
    $ProviderEntries = @($Entries | Where-Object { $_ -like 'extension/providers/*' })
    $TargetEntries = @($Entries | Where-Object { $_ -like 'extension/targets/*' })
    if ($TargetEntries.Count -eq 0) {
        throw "VSIX missing extension/targets/* entries"
    }
    $ForbiddenEntries = @($Entries | Where-Object {
        $_ -match '(^|/)worker/' -or $_ -match '(^|/)__pycache__/' -or $_ -like '*.pyc'
    })
    if ($ForbiddenEntries.Count -gt 0) {
        throw "VSIX contains forbidden entries: $($ForbiddenEntries -join ', ')"
    }
    Write-Host "   VSIX OK: $($Entries.Count) entries ($($ProviderEntries.Count) providers, $($TargetEntries.Count) targets, all forward slashes, no worker/__pycache__)" -ForegroundColor Green

    Write-Host "-> Verifying SHA-256 checksums in $ShaPath" -ForegroundColor Gray
    $ShaLines = @(Get-Content -Path $ShaPath -Encoding UTF8 | Where-Object { $_.Trim() -ne '' })
    if ($ShaLines.Count -eq 0) {
        throw "SHA-256 file is empty: $ShaPath"
    }
    foreach ($Line in $ShaLines) {
        if ($Line -notmatch '^([0-9a-fA-F]{64})\s+(.+)$') {
            throw "Malformed SHA-256 line: $Line"
        }
        $ExpectedHash = $Matches[1].ToLowerInvariant()
        $RelFile = $Matches[2].Trim()
        $TargetFile = Join-Path (Join-Path $RepoRoot 'dist') $RelFile
        if (-not (Test-Path $TargetFile)) {
            throw "SHA-256 target missing: $TargetFile"
        }
        $ActualHash = (Get-FileHash -Path $TargetFile -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($ActualHash -ne $ExpectedHash) {
            throw "SHA-256 mismatch for $RelFile (expected $ExpectedHash, got $ActualHash)"
        }
        Write-Host "   SHA-256 OK: $RelFile ($ActualHash)" -ForegroundColor Green
    }
    $StepResults.Add("Packaging check: PASS ($BaseName.vsix, $($Entries.Count) entries, SHA-256 verified)")

    Write-Section "ALL VERIFICATION CHECKS PASSED"
    foreach ($Line in $StepResults) {
        Write-Host "  [OK] $Line" -ForegroundColor Green
    }
    exit 0
} finally {
    if ($null -eq $PrevCodexHome) {
        Remove-Item Env:CODEX_HOME -ErrorAction SilentlyContinue
    } else {
        $env:CODEX_HOME = $PrevCodexHome
    }
    if (Test-Path $TempCodexHome) {
        Remove-Item -Path $TempCodexHome -Recurse -Force -ErrorAction SilentlyContinue
    }
}
