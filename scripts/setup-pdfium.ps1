param(
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$ReleaseTag = 'chromium/8193'
$DownloadUrl = "https://github.com/bblanchon/pdfium-binaries/releases/download/$ReleaseTag/pdfium-win-x64.tgz"
$ExpectedSha256 = '7AF887B8D1644395B5B2F536C67E58C8901E6CD5D3AE78B6D1AA94E6CB92017F'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ResourcesDir = Join-Path $RepoRoot 'src-tauri\resources'
$TargetDll = Join-Path $ResourcesDir 'pdfium.dll'
$TargetLicense = Join-Path $ResourcesDir 'PDFIUM_LICENSE.txt'

if ((Test-Path $TargetDll) -and -not $Force) {
    Write-Host "[setup-pdfium] pdfium.dll already exists at $TargetDll (use -Force to re-download)." -ForegroundColor Green
    exit 0
}

New-Item -ItemType Directory -Force -Path $ResourcesDir | Out-Null

$TempDir = Join-Path $env:TEMP ("localpdf-pdfium-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null
$ArchivePath = Join-Path $TempDir 'pdfium-win-x64.tgz'

try {
    Write-Host "[setup-pdfium] Downloading PDFium ($ReleaseTag)..." -ForegroundColor Cyan
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $ArchivePath -UseBasicParsing

    $ActualHash = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($ActualHash -ne $ExpectedSha256) {
        throw "SHA-256 checksum mismatch for pdfium-win-x64.tgz! Expected $ExpectedSha256, got $ActualHash."
    }
    Write-Host "[setup-pdfium] SHA-256 checksum verified ($ActualHash)." -ForegroundColor Green

    & tar.exe -xzf $ArchivePath -C $TempDir
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to extract pdfium-win-x64.tgz (tar exit code $LASTEXITCODE)."
    }

    $ExtractedDll = Join-Path $TempDir 'bin\pdfium.dll'
    if (-not (Test-Path $ExtractedDll)) {
        throw "Extracted archive did not contain bin\pdfium.dll."
    }

    Copy-Item -Path $ExtractedDll -Destination $TargetDll -Force

    $ExtractedLicense = Join-Path $TempDir 'LICENSE'
    if (Test-Path $ExtractedLicense) {
        Copy-Item -Path $ExtractedLicense -Destination $TargetLicense -Force
    }

    $DllSizeMb = [math]::Round((Get-Item $TargetDll).Length / 1MB, 2)
    Write-Host "[setup-pdfium] Installed verified pdfium.dll ($DllSizeMb MB) to $TargetDll" -ForegroundColor Green
}
finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
