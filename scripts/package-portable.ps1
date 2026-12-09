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
        Write-Host "[package-portable] Running full Tauri Windows release build (NSIS + MSI)..." -ForegroundColor Cyan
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

New-Item -ItemType Directory -Force -Path (Join-Path $StageDir 'resources\fonts') | Out-Null

# 1. Copy stripped release executable as LocalPDF.exe
Copy-Item -Path $BuiltExe -Destination (Join-Path $StageDir 'LocalPDF.exe') -Force

# 2. Bundle pdfium.dll, PDFIUM_LICENSE.txt, and offline SIL OFL-1.1 TrueType fallback fonts
Copy-Item -Path $PdfiumDll -Destination (Join-Path $StageDir 'resources\pdfium.dll') -Force

$PdfiumLicense = Join-Path $ResourcesSrc 'PDFIUM_LICENSE.txt'
if (Test-Path $PdfiumLicense) {
    Copy-Item -Path $PdfiumLicense -Destination (Join-Path $StageDir 'resources\PDFIUM_LICENSE.txt') -Force
}

$FontsSrc = Join-Path $ResourcesSrc 'fonts'
if (Test-Path $FontsSrc) {
    Copy-Item -Path (Join-Path $FontsSrc '*') -Destination (Join-Path $StageDir 'resources\fonts') -Recurse -Force
}

# 3. Write portable.marker so LocalPDF stores all settings, FTS5 index, signatures & cache in .\data\
Set-Content -Path (Join-Path $StageDir 'portable.marker') -Value "LocalPDF Portable Mode Marker - All local state is stored in .\data\ beside LocalPDF.exe.`r`n" -Encoding UTF8

# 4. Create standalone Portable .zip archive
Compress-Archive -Path "$StageDir\*" -DestinationPath $ZipPath -CompressionLevel Optimal -Force

$ZipSizeMb = [math]::Round((Get-Item $ZipPath).Length / 1MB, 2)
Write-Host "[package-portable] Portable bundle ready: $ZipPath ($ZipSizeMb MB)" -ForegroundColor Green
