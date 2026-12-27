param([string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $root 'outputs' }
$manifest = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$bundle = Join-Path $OutputDirectory 'win-unpacked'
$destination = Join-Path $OutputDirectory "Xunyan-Setup-$($manifest.version).exe"
$csc = Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
$rcedit = Join-Path $root 'node_modules/electron-winstaller/vendor/rcedit.exe'
$scratch = Join-Path $root ('work/package-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $scratch | Out-Null
$stub = Join-Path $scratch 'setup.exe'
$metadata = Join-Path $scratch 'metadata.exe'
$brandIcon = Join-Path $scratch 'xunyan.ico'
$zip = Join-Path $scratch 'app.zip'
$assembled = Join-Path $scratch 'assembled.exe'
try {
    if (-not (Test-Path -LiteralPath (Join-Path $bundle 'resources/app/dist/index.html'))) { throw 'Build the unpacked Electron application first.' }
    foreach ($licenseFile in @('LICENSE.electron.txt', 'LICENSES.chromium.html')) {
        if (-not (Test-Path -LiteralPath (Join-Path $bundle $licenseFile) -PathType Leaf)) { throw "Missing Electron distribution notice: $licenseFile" }
    }
    foreach ($licenseFile in @('LICENSE', 'THIRD_PARTY_NOTICES.md')) {
        Copy-Item -LiteralPath (Join-Path $root $licenseFile) -Destination (Join-Path $bundle 'resources/app') -Force
    }
    & node.exe (Join-Path $PSScriptRoot 'collect-licenses.mjs') (Join-Path $bundle 'resources/app/THIRD_PARTY_LICENSES.txt')
    if ($LASTEXITCODE -ne 0) { throw 'Could not collect third-party licenses.' }
    $app = Join-Path $bundle ($manifest.productName + '.exe')
    [IO.File]::Copy($app, $metadata)
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'xunyan.ico') -Destination $brandIcon
    Push-Location -LiteralPath $scratch
    try {
        & $rcedit 'metadata.exe' --set-icon 'xunyan.ico' --set-file-version $manifest.version --set-product-version $manifest.version `
            --set-version-string FileDescription $manifest.productName --set-version-string ProductName $manifest.productName
        if ($LASTEXITCODE -ne 0) { throw 'Could not set the Windows application name.' }
    } finally { Pop-Location }
    [IO.File]::Copy($metadata, $app, $true)
    $loopback = Join-Path $bundle 'resources/app/desktop/chat-loopback.exe'
    & $csc /nologo /target:exe /platform:x64 ("/out:"+$loopback) (Join-Path $PSScriptRoot 'chat-loopback.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the process audio capture worker.' }
    & $csc /nologo /target:winexe ("/out:"+$stub) ("/win32icon:"+(Join-Path $PSScriptRoot 'xunyan.ico')) /reference:System.Windows.Forms.dll /reference:System.IO.Compression.dll /reference:System.IO.Compression.FileSystem.dll /reference:Microsoft.CSharp.dll (Join-Path $PSScriptRoot 'setup.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the Windows setup program.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($bundle, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
    [IO.File]::Copy($stub, $assembled)
    $payload = [IO.File]::OpenRead($zip)
    $setup = [IO.File]::Open($assembled, [IO.FileMode]::Append, [IO.FileAccess]::Write)
    try {
        $payload.CopyTo($setup)
        $footer = [BitConverter]::GetBytes([long]$payload.Length)
        $setup.Write($footer, 0, $footer.Length)
    } finally {
        $setup.Dispose()
        $payload.Dispose()
    }
    [IO.File]::Copy($assembled, $destination, $false)
    Write-Output $destination
} finally {
    foreach ($path in @($stub, $metadata, $brandIcon, $zip, $assembled)) {
        if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path }
    }
    Remove-Item -LiteralPath $scratch
}
