param([Parameter(Mandatory)][string]$SourceHtml, [Parameter(Mandatory)][string]$OutputFile)

$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $OutputFile) { throw 'Output file already exists.' }
$manifest = [IO.Path]::ChangeExtension($SourceHtml, '.json')
$assets = @(Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json)
$word = $null
$document = $null
try {
    $word = New-Object -ComObject Word.Application
    $word.DisplayAlerts = 0
    $word.AutomationSecurity = 3
    $document = $word.Documents.Open([ref]$SourceHtml, [ref]$false, [ref]$true, [ref]$false)
    foreach ($table in $document.Tables) {
        $table.Rows.First.HeadingFormat = -1
        $table.AutoFitBehavior(2)
    }
    foreach ($asset in $assets) {
        if ($asset.name -notmatch '^asset-[0-9]+\.(png|jpe?g|webp)$') { throw 'Invalid image asset.' }
        $range = $document.Content.Duplicate
        $range.Find.Text = $asset.marker
        if (-not $range.Find.Execute()) { throw 'Cannot position the embedded image.' }
        $picture = $document.InlineShapes.AddPicture((Join-Path (Split-Path -Parent $SourceHtml) $asset.name), $false, $true, $range)
        $picture.AlternativeText = $asset.alt
        $picture.LockAspectRatio = -1
        if ($picture.Width -gt 450) { $picture.Width = 450 }
    }
    switch ([IO.Path]::GetExtension($OutputFile).ToLowerInvariant()) {
        '.docx' { $document.SaveAs2([ref]$OutputFile, [ref]16) }
        '.pdf' { $document.ExportAsFixedFormat($OutputFile, 17) }
        default { throw 'Output extension must be .docx or .pdf.' }
    }
} finally {
    if ($document) { try { $document.Close([ref]0) } catch {} }
    if ($word) { try { $word.Quit() } catch {} }
}
