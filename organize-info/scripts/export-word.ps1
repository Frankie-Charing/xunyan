param(
    [Parameter(Mandatory)][string]$SourceHtml,
    [Parameter(Mandatory)][string]$OutputFile
)

$ErrorActionPreference = 'Stop'
if ([IO.Path]::GetExtension($SourceHtml) -ne '.html') {
    throw 'Source must be the generated HTML draft.'
}
if (Test-Path -LiteralPath $OutputFile) {
    throw 'Output file already exists.'
}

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
    switch ([IO.Path]::GetExtension($OutputFile).ToLowerInvariant()) {
        '.docx' { $document.SaveAs2([ref]$OutputFile, [ref]16) }
        '.pdf' { $document.ExportAsFixedFormat($OutputFile, 17) }
        default { throw 'Output extension must be .docx or .pdf.' }
    }
}
finally {
    try {
        if ($null -ne $document) { $document.Close([ref]0) }
    } catch {
        Write-Warning ('Word document cleanup: ' + $_.Exception.Message)
    } finally {
        try {
            if ($null -ne $word) { $word.Quit() }
        } catch {
            Write-Warning ('Word process cleanup: ' + $_.Exception.Message)
        }
    }
}
