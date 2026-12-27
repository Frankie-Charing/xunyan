param(
    [Parameter(Mandatory)][string]$Image,
    [Parameter(Mandatory)][string]$CellsJson,
    [ValidateSet(1,3)][int]$Scale = 1
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$bitmap = [Drawing.Bitmap]::new($Image)
function Get-Tone($cell) {
    $x = [int]$cell.x; $y = [int]$cell.y; $w = [int]$cell.width; $h = [int]$cell.height
    if ($x -lt 0 -or $y -lt 0 -or $w -lt 4 -or $w -gt 64*$Scale -or $h -lt 4 -or $h -gt 48*$Scale -or
        $x + $w -gt $bitmap.Width -or $y + $h -gt $bitmap.Height) { return 'unknown' }
    $light = 0; $gray = 0; $dark = 0; $color = 0; $green = 0; $pixels = 0
    $darkLimit = if ($Scale -eq 3) { 112 } else { 165 }
    $grayLimit = if ($Scale -eq 3) { 188 } else { 229 }
    for ($row = $y; $row -lt $y + $h; $row += $Scale) {
        for ($column = $x; $column -lt $x + $w; $column += $Scale) {
            $pixel = $bitmap.GetPixel($column, $row)
            $pixels++
            $min = [Math]::Min($pixel.R, [Math]::Min($pixel.G, $pixel.B))
            $max = [Math]::Max($pixel.R, [Math]::Max($pixel.G, $pixel.B))
            if ($max - $min -gt 16) {
                $color++
                if ($Scale -eq 3 -and $pixel.G -ge 125 -and $pixel.G - $pixel.R -ge 60 -and $pixel.G - $pixel.B -ge 35) { $green++ }
            }
            elseif ($min -ge 240) { $light++ }
            elseif ($min -le $darkLimit) { $dark++ }
            elseif ($max -le $grayLimit) { $gray++ }
        }
    }
    if ($green -ge 20 -and $green * 5 -ge $pixels -and $green * 2 -ge $color) { 'selected' }
    elseif ($light * 2 -lt $pixels -or $color -gt 4) { 'unknown' }
    elseif ($dark -ge 4) { 'active' }
    elseif ($dark -eq 0 -and $gray -ge 8) { 'gray' }
    else { 'unknown' }
}
try {
    $cells = [object[]](ConvertFrom-Json -InputObject $CellsJson)
    if (!$cells.Count -or $cells.Count -gt 31) { throw 'Invalid calendar cell count.' }
    $tones = @(foreach ($cell in $cells) { Get-Tone $cell })
    ConvertTo-Json -InputObject $tones -Compress
} finally { $bitmap.Dispose() }
