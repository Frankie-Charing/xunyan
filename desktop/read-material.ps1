param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Output,
    [Parameter(Mandatory)][ValidateSet('ocr','ocr-layout','ocr-layout-words','pdf','excel','slides')][string]$Mode,
    [string]$Pages
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorView = 'CategoryView'

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$asyncMethods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 }
$resultMethod = $asyncMethods | Where-Object { $_.IsGenericMethod -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
$actionMethod = $asyncMethods | Where-Object { -not $_.IsGenericMethod -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' } | Select-Object -First 1

function Await-Result($Operation, [Type]$ResultType) {
    $task = $resultMethod.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    $task.GetAwaiter().GetResult()
}

function Read-Image($Stream, $Engine, [bool]$Layout = $false, [bool]$IncludeWords = $false) {
    $decoder = Await-Result ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($Stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    if ($decoder.PixelWidth -gt 16000 -or $decoder.PixelHeight -gt 16000) { throw 'Image dimensions exceed the local OCR limit.' }
    $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
    $ratio = [Math]::Min(1.0, [double][Windows.Media.Ocr.OcrEngine]::MaxImageDimension / [Math]::Max($decoder.PixelWidth, $decoder.PixelHeight))
    $transform.ScaledWidth = [Math]::Max(1, [Math]::Floor($decoder.PixelWidth * $ratio))
    $transform.ScaledHeight = [Math]::Max(1, [Math]::Floor($decoder.PixelHeight * $ratio))
    $bitmap = Await-Result ($decoder.GetSoftwareBitmapAsync(
        [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,
        $transform, [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,
        [Windows.Graphics.Imaging.ColorManagementMode]::ColorManageToSRgb)) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
        $result = Await-Result ($Engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        if ($Layout) {
            foreach ($line in $result.Lines) {
                $words = @($line.Words | ForEach-Object { $_.BoundingRect })
                if (!$words.Count) { continue }
                $left = ($words | Measure-Object X -Minimum).Minimum
                $top = ($words | Measure-Object Y -Minimum).Minimum
                $right = ($words | ForEach-Object { $_.X + $_.Width } | Measure-Object -Maximum).Maximum
                $bottom = ($words | ForEach-Object { $_.Y + $_.Height } | Measure-Object -Maximum).Maximum
                $item = [pscustomobject]@{ text = $line.Text; x = [int]($left / $ratio); y = [int]($top / $ratio);
                    width = [int](($right - $left) / $ratio); height = [int](($bottom - $top) / $ratio) }
                if ($IncludeWords) { $item | Add-Member -NotePropertyName words -NotePropertyValue @(
                    $line.Words | ForEach-Object {
                        $box = $_.BoundingRect
                        [pscustomobject]@{ text=$_.Text; x=[int]($box.X/$ratio); y=[int]($box.Y/$ratio);
                            width=[int]($box.Width/$ratio); height=[int]($box.Height/$ratio) }
                    }
                ) }
                $item
            }
        } else { ($result.Lines | ForEach-Object { $_.Text }) -join "`n" }
    } finally { $bitmap.Dispose() }
}

function Render-Pdf($Path, $Engine, [int[]]$Selected, [string]$Label, [ref]$Index) {
    $file = Await-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Path)) ([Windows.Storage.StorageFile])
    $pdf = Await-Result ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
    $count = [Math]::Min($pdf.PageCount, 60 - $Index.Value)
    for ($i = 0; $i -lt $count; $i++) {
        if ($Selected -and ($i + 1) -notin $Selected) { continue }
        $page = $pdf.GetPage($i)
        $stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
        try {
            $options = New-Object Windows.Data.Pdf.PdfPageRenderOptions
            $options.DestinationWidth = if ($Engine) { 1700 } else { 1000 }
            [void]$actionMethod.Invoke($null, @($page.RenderToStreamAsync($stream, $options))).GetAwaiter().GetResult()
            $stream.Seek(0)
            if ($Engine) {
                try { [pscustomobject]@{ index = $i + 1; text = Read-Image $stream $Engine } }
                catch { [pscustomobject]@{ index = $i + 1; text = '' } }
            } else {
                $Index.Value++
                $name = $Index.Value.ToString() + '.jpg'
                $sourceStream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
                $targetStream = [IO.File]::Create((Join-Path $Output $name))
                try { $sourceStream.CopyTo($targetStream) } finally { $targetStream.Dispose() }
                [pscustomobject]@{ index = $Index.Value; label = "$Label / $($i + 1)"; file = $name }
            }
        } finally { $stream.Dispose(); $page.Dispose() }
    }
}

$office = $null
$document = $null
$rows = @()
try {
    if ($Mode -in @('ocr','ocr-layout','ocr-layout-words','pdf')) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
        if (-not $engine) { throw 'Windows OCR has no usable recognition language.' }
        if ($Mode -in @('ocr','ocr-layout','ocr-layout-words')) {
            $file = Await-Result ([Windows.Storage.StorageFile]::GetFileFromPathAsync($Source)) ([Windows.Storage.StorageFile])
            $image = Await-Result ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
            try {
                if ($Mode -ne 'ocr') { $rows = @(Read-Image $image $engine $true ($Mode -eq 'ocr-layout-words')) }
                else { $rows = @([pscustomobject]@{ index = 1; text = Read-Image $image $engine }) }
            }
            finally { $image.Dispose() }
        } else {
            $index = 0
            $rows = @(Render-Pdf $Source $engine ([int[]]($Pages -split ',')) '' ([ref]$index))
        }
    } elseif ($Mode -eq 'excel') {
        $office = New-Object -ComObject Excel.Application
        $office.DisplayAlerts = $false
        $office.AutomationSecurity = 3
        $office.EnableEvents = $false
        $document = $office.Workbooks.Open($Source, 0, $true)
        $index = 0
        foreach ($sheet in $document.Worksheets) {
            if ($index -ge 60) { break }
            $pdf = Join-Path $Output 'sheet.pdf'
            [void]$sheet.ExportAsFixedFormat(0, $pdf)
            $rows += @(Render-Pdf $pdf $null @() $sheet.Name ([ref]$index))
            Remove-Item -LiteralPath $pdf
        }
    } else {
        $office = New-Object -ComObject PowerPoint.Application
        $office.AutomationSecurity = 3
        $document = $office.Presentations.Open($Source, -1, 0, 0)
        $count = [Math]::Min(60, $document.Slides.Count)
        for ($i = 1; $i -le $count; $i++) {
            $name = "$i.jpg"
            $document.Slides.Item($i).Export((Join-Path $Output $name), 'JPG', 1100)
            $rows += [pscustomobject]@{ index = $i; label = [string]$i; file = $name }
        }
    }
    [IO.File]::WriteAllText((Join-Path $Output 'result.json'), (ConvertTo-Json -InputObject @($rows) -Compress), [Text.Encoding]::UTF8)
} finally {
    if ($document) {
        try { if ($Mode -eq 'excel') { $document.Close($false) } else { $document.Close() } } catch {}
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($document)
    }
    if ($office) {
        try { $office.Quit() } catch {}
        [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($office)
    }
}
