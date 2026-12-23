param(
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$TauriDir = Join-Path $RepoRoot 'src-tauri'
$ResourcesSrc = Join-Path $TauriDir 'resources'
$ReleaseDir = Join-Path $TauriDir 'target\release'

# Ensure Cargo is on PATH when invoked from standalone shells
$CargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
if ((Test-Path $CargoBin) -and ($env:PATH -notlike "*$CargoBin*")) {
    $env:PATH = "$CargoBin;$env:PATH"
}

if (-not $SkipBuild) {
    Push-Location $RepoRoot
    try {
        Write-Host "[package-portable] Running Tauri Windows release build (NSIS + MSI)..." -ForegroundColor Cyan
        & npm run tauri:build
        if ($LASTEXITCODE -ne 0) {
            throw "tauri:build failed with exit code $LASTEXITCODE"
        }
    }
    finally {
        Pop-Location
    }
}

$BuiltExe = Join-Path $ReleaseDir 'localpdf-app.exe'
if (-not (Test-Path $BuiltExe)) {
    $AltExe = Join-Path $ReleaseDir 'LocalPDF.exe'
    if (Test-Path $AltExe) {
        $BuiltExe = $AltExe
    } else {
        throw "Release executable not found at $BuiltExe. Run without -SkipBuild first."
    }
}

$PdfiumDll = Join-Path $ResourcesSrc 'pdfium.dll'
if (-not (Test-Path $PdfiumDll)) {
    throw "pdfium.dll not found at $PdfiumDll. Run scripts/setup-pdfium.ps1 first."
}

$TauriConf = Get-Content (Join-Path $TauriDir 'tauri.conf.json') -Raw | ConvertFrom-Json
$Version = $TauriConf.version

$PortableRoot = Join-Path $ReleaseDir 'bundle\portable'
$StageName = "LocalPDF-$Version-win-x64-portable"
$StageDir = Join-Path $PortableRoot $StageName
$ZipPath = Join-Path $PortableRoot "$StageName.zip"

if (Test-Path $StageDir) {
    Remove-Item -Path $StageDir -Recurse -Force
}
if (Test-Path $ZipPath) {
    Remove-Item -Path $ZipPath -Force
}

New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

# 1. Copy stripped release executable, pdfium.dll, and license notices side by side
Copy-Item -Path $BuiltExe -Destination (Join-Path $StageDir 'LocalPDF.exe') -Force
Copy-Item -Path $PdfiumDll -Destination (Join-Path $StageDir 'pdfium.dll') -Force
Copy-Item -Path (Join-Path $RepoRoot 'LICENSE') -Destination (Join-Path $StageDir 'LICENSE') -Force
Copy-Item -Path (Join-Path $RepoRoot 'THIRD_PARTY_NOTICES.md') -Destination (Join-Path $StageDir 'THIRD_PARTY_NOTICES.md') -Force

# 2. Write portable.marker so LocalPDF stores all runtime data in .\data\ beside LocalPDF.exe
Set-Content -Path (Join-Path $StageDir 'portable.marker') -Value "LocalPDF Portable Mode`r`n" -Encoding UTF8

# 3. Create standalone Portable .zip archive and clean up temporary staging folder
try {
    Compress-Archive -Path "$StageDir\*" -DestinationPath $ZipPath -CompressionLevel Optimal -Force
}
finally {
    if (Test-Path $StageDir) {
        Remove-Item -Path $StageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$ZipSizeMb = [math]::Round((Get-Item $ZipPath).Length / 1MB, 2)
Write-Host "[package-portable] Portable bundle ready: $ZipPath ($ZipSizeMb MB)" -ForegroundColor Green
