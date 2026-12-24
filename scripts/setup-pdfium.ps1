param(
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$ReleaseTag = 'chromium/8193'
$DownloadUrl = "https://github.com/bblanchon/pdfium-binaries/releases/download/$ReleaseTag/pdfium-win-x64.tgz"
$ExpectedSha256 = '7AF887B8D1644395B5B2F536C67E58C8901E6CD5D3AE78B6D1AA94E6CB92017F'
$ExpectedDllSha256 = 'C77F05E64E9F096BF2F1259CB0223510463C895232E4AA4ECA210A4F5C972341'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ResourcesDir = Join-Path $RepoRoot 'src-tauri\resources'
$TargetDll = Join-Path $ResourcesDir 'pdfium.dll'

if ((Test-Path $TargetDll) -and -not $Force) {
    $CachedDllHash = (Get-FileHash -Path $TargetDll -Algorithm SHA256).Hash.ToUpperInvariant()
    if ($CachedDllHash -eq $ExpectedDllSha256) {
        Write-Host "[setup-pdfium] Verified existing pdfium.dll ($CachedDllHash)." -ForegroundColor Green
        exit 0
    }
    Write-Warning "[setup-pdfium] Existing pdfium.dll checksum mismatch ($CachedDllHash); re-downloading verified binary..."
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

    $DllSizeMb = [math]::Round((Get-Item $TargetDll).Length / 1MB, 2)
    Write-Host "[setup-pdfium] Installed verified pdfium.dll ($DllSizeMb MB) to $TargetDll" -ForegroundColor Green
}
finally {
    if (Test-Path $TempDir) {
        Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
