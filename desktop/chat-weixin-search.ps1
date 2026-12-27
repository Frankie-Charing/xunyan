param(
    [ValidateSet('band','header','search','popup','more','history-entry','date-popup','date-options','date-toolbar','history-dates','history-filter','history-body','history-cards','voice-bubbles','card-menu','card-copy','card-dismiss')][string]$Action,
    [int]$WindowHandle,
    [int]$ProcessId,
    [int]$X,
    [int]$Y,
    [int]$CalendarHandle,
    [int]$MenuHandle,
    [switch]$Existing,
    [switch]$History,
    [string]$OutputPath,
    [string]$SourcePath,
    [string]$RowsJson
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Text;
using System.Runtime.InteropServices;
public static class XunyanWeixinSearch {
    public delegate bool WindowVisitor(IntPtr handle, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool EnumWindows(WindowVisitor visitor, IntPtr data);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr handle, out Rect rect);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr handle, int attribute, out Rect rect, int size);
    [DllImport("user32.dll")] public static extern int GetClassName(IntPtr handle, StringBuilder value, int limit);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr handle, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr handle, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr handle);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll")] public static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr handle, IntPtr dc, uint flags);
    [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);

    public static List<Rectangle> BubbleBands(Bitmap image, int left, int top, int bottom, bool outgoing) {
        var bands = new List<Rectangle>();
        var band = Rectangle.Empty;
        for (int y = top; y <= bottom; y += 3) {
            int start = image.Width, end = 0, count = 0;
            if (y < bottom - 2) {
                for (int x = left; x < image.Width - 4; x += 3) {
                    Color p = image.GetPixel(x, y);
                    // shortcut: match the verified light-theme palette, extend after capturing the other themes.
                    bool fill = outgoing ? p.R == 157 && p.G == 242 && p.B == 159 : p.R == 238 && p.G == 238 && p.B == 240;
                    if (!fill) continue;
                    start = Math.Min(start, x);
                    end = x;
                    count++;
                }
            }
            if (end - start >= 42 && count * 3 >= (end - start) * .65) {
                if (band.IsEmpty) band = new Rectangle(start, y, end - start + 1, 3);
                else band = Rectangle.FromLTRB(Math.Min(start, band.Left), band.Top, Math.Max(end + 1, band.Right), y + 3);
            } else if (!band.IsEmpty) {
                if (band.Height >= 24) bands.Add(band);
                band = Rectangle.Empty;
            }
        }
        return bands;
    }

    static bool Ink(Color pixel) { return Math.Max(pixel.R, Math.Max(pixel.G, pixel.B)) < 120; }

    static List<Rectangle> Glyphs(Bitmap image, Rectangle region) {
        var glyphs = new List<Rectangle>();
        var bounds = Rectangle.Empty;
        for (int x = region.Left; x <= region.Right; x++) {
            int top = region.Bottom, bottom = 0;
            if (x < region.Right) {
                for (int y = region.Top; y < region.Bottom; y++) {
                    if (Ink(image.GetPixel(x, y))) { top = Math.Min(top, y); bottom = y + 1; }
                }
            }
            if (top < bottom) {
                var column = Rectangle.FromLTRB(x, top, x + 1, bottom);
                bounds = bounds.IsEmpty ? column : Rectangle.Union(bounds, column);
            } else if (!bounds.IsEmpty) { glyphs.Add(bounds); bounds = Rectangle.Empty; }
        }
        return glyphs;
    }

    static bool[] Mask(Bitmap image, Rectangle glyph) {
        var pixels = new bool[12 * 16];
        for (int y = 0; y < 16; y++) {
            for (int x = 0; x < 12; x++) {
                pixels[y * 12 + x] = Ink(image.GetPixel(glyph.X + (2*x+1)*glyph.Width/24, glyph.Y + (2*y+1)*glyph.Height/32));
            }
        }
        return pixels;
    }

    static readonly bool[][] Digits = DigitMasks();
    static bool[][] DigitMasks() {
        var masks = new bool[10][];
        using (var bitmap = new Bitmap(70, 70))
        using (var graphics = Graphics.FromImage(bitmap))
        using (var font = new Font("Segoe UI", 44, FontStyle.Regular, GraphicsUnit.Pixel)) {
            for (int i = 0; i < masks.Length; i++) {
                graphics.Clear(Color.White);
                graphics.DrawString(i.ToString(), font, Brushes.Black, 0, 0);
                masks[i] = Mask(bitmap, Glyphs(bitmap, new Rectangle(0, 0, 70, 70))[0]);
            }
        }
        return masks;
    }

    public static int VoiceSeconds(Bitmap image, Rectangle region) {
        var glyphs = Glyphs(image, region);
        int value = 0, digits = 0, marks = 0, digitTop = -1;
        foreach (var glyph in glyphs) {
            if (glyph.Height < region.Height * .22 && glyph.Width <= region.Height * .18 && digitTop >= 0 &&
                Math.Abs(glyph.Top - digitTop) <= region.Height * .13) { marks++; continue; }
            if (marks != 0 || digits >= 3 || glyph.Height < region.Height * .23 || glyph.Height > region.Height * .62) return 0;
            var pixels = Mask(image, glyph);
            int best = 0, lowest = pixels.Length, second = pixels.Length;
            for (int i = 0; i < Digits.Length; i++) {
                int error = 0;
                for (int j = 0; j < pixels.Length; j++) if (pixels[j] != Digits[i][j]) error++;
                if (error < lowest) { second = lowest; lowest = error; best = i; }
                else second = Math.Min(second, error);
            }
            if (lowest > 46 || second - lowest < 5) return 0;
            value = value * 10 + best;
            digitTop = glyph.Top;
            digits++;
        }
        return marks >= 1 && marks <= 2 && value <= 120 ? value : 0;
    }

    public static bool VoiceHighlight(Bitmap image, Rectangle band, bool outgoing) {
        int left = outgoing ? (int)(image.Width * .47) : (int)(image.Width * .78);
        int right = outgoing ? Math.Min(band.Left - 15, (int)(image.Width * .70)) : (int)(image.Width * .92);
        if (right - left < image.Width * .07 || !outgoing && band.Right >= left) return false;
        int y = band.Top + band.Height / 2;
        var fill = image.GetPixel(left, y);
        if (fill.R < 220 || fill.R > 243 || Math.Abs(fill.R - fill.G) > 3 || Math.Abs(fill.R - fill.B) > 3) return false;
        for (int x = left; x <= right; x += 8) {
            if (image.GetPixel(x, y).ToArgb() != fill.ToArgb()) return false;
        }
        int above = band.Top - band.Height * 2;
        return above >= 0 && image.GetPixel(left, above).R >= fill.R + 5 && image.GetPixel(right, above).R >= fill.R + 5;
    }
}
'@ -ReferencedAssemblies System.Drawing
$window = [IntPtr]$WindowHandle
[uint32]$owner = 0
[void][XunyanWeixinSearch]::GetWindowThreadProcessId($window,[ref]$owner)
if ($owner -ne $ProcessId -or (Get-Process -Id $owner).ProcessName -notmatch '^(Weixin|WeChat)$') { throw 'WeChat window changed.' }
$dpi = [XunyanWeixinSearch]::SetThreadDpiAwarenessContext([IntPtr](-4))
if ($dpi -eq [IntPtr]::Zero) { throw 'Physical coordinates are unavailable.' }
function Get-ImageFrame($image) {
    $frame=[XunyanWeixinSearch+Rect]::new()
    if ([XunyanWeixinSearch]::DwmGetWindowAttribute($window,9,[ref]$frame,16) -eq 0 -and
        $frame.Right-$frame.Left -eq $image.Width -and $frame.Bottom-$frame.Top -eq $image.Height) { return $frame }
    if ($rect.Right-$rect.Left -eq $image.Width -and $rect.Bottom-$rect.Top -eq $image.Height) { return $rect }
    throw 'WeChat image does not match the window frame.'
}
function Save-Clipboard {
    $sequence = [XunyanWeixinSearch]::GetClipboardSequenceNumber()
    $data = [Windows.Forms.Clipboard]::GetDataObject()
    $backup = [Windows.Forms.DataObject]::new()
    $formats = if ($data) { @($data.GetFormats($false)) } else { @() }
    foreach ($format in $formats) {
        $item = $data.GetData($format,$false)
        if ($item -is [IO.Stream]) {
            $copy = [IO.MemoryStream]::new()
            $position = if ($item.CanSeek) { $item.Position } else { 0 }
            try { $item.CopyTo($copy) } finally { if ($item.CanSeek) { $item.Position = $position } }
            $copy.Position = 0
            $item = $copy
        } elseif ($item -is [Drawing.Bitmap]) { $item = $item.Clone() }
        elseif ($item -isnot [string] -and $item -isnot [Array]) { throw 'Clipboard format could not be preserved.' }
        $backup.SetData($format,$false,$item)
    }
    if ([XunyanWeixinSearch]::GetClipboardSequenceNumber() -ne $sequence) { throw 'Clipboard changed.' }
    @{Sequence=$sequence;Data=$backup;HasData=($formats.Count -gt 0)}
}
function Restore-Clipboard($backup, $sequence) {
    if ([XunyanWeixinSearch]::GetClipboardSequenceNumber() -ne $sequence) { return }
    if ($backup.HasData) { [Windows.Forms.Clipboard]::SetDataObject($backup.Data,$true) }
    else { [Windows.Forms.Clipboard]::Clear() }
}
function Find-HistoryCards($img, $rows, $frame) {
    foreach ($row in $rows) {
        $left = [int]$row.x
        $top = [int]$row.y
        if ($left -lt $img.Width*.11 -or $left -gt $img.Width*.24 -or $top -lt $img.Height*.245 -or
            $row.bottom - $top -lt 46 -or $row.bottom -gt $img.Height) { continue }
        $match = 0
        foreach ($y0 in @(($top-8),($top-6),($top-4))) {
            $paper = $img.GetPixel([int]($img.Width*.76),$y0)
            if ($paper.R -lt 236 -or [Math]::Abs($paper.R-$paper.B) -gt 6) { continue }
            $ink = 0
            for ($tick=0; $tick -lt 14; $tick++) {
                $p = $img.GetPixel($left+[int]($tick*$img.Width*.021),$y0)
                if ($p.R -ge 215 -and $p.R -le $paper.R-6 -and [Math]::Abs($p.R-$p.G) -le 5 -and [Math]::Abs($p.R-$p.B) -le 5) { $ink++ }
            }
            if ($ink -ge 12) { $match++ }
        }
        if ($match -ge 2) { [pscustomobject]@{id=$row.id;x=$frame.Left+$left+14;y=$frame.Top+$top+4} }
    }
}
try {
    $rect = [XunyanWeixinSearch+Rect]::new()
    if (![XunyanWeixinSearch]::GetWindowRect($window,[ref]$rect)) { throw 'WeChat bounds are unavailable.' }
    if ($Action -eq 'voice-bubbles') {
        $img = [Drawing.Bitmap]::new($SourcePath)
        try {
            $frame = Get-ImageFrame $img
            $left = if ($History) { [int]($img.Width*.08) } else { [int]($img.Width*.23) }
            $top = if ($History) { [int]($img.Height*.19) } else { [int]($img.Height*.15) }
            $bottom = if ($History) { $img.Height-12 } else { [int]($img.Height*.79) }
            $gray = [XunyanWeixinSearch]::BubbleBands($img,$left,$top,$bottom,$false)
            $green = if (!$History) { [XunyanWeixinSearch]::BubbleBands($img,$left,$top,$bottom,$true) }
            $index = 0
            $bubbles = @(foreach ($band in (@($gray) + @($green))) {
                if (!$band -or $band.Height -gt 82 -or $band.Width -lt $band.Height*1.35 -or $band.Width -gt $img.Width*.53) { continue }
                $outgoing = $band -in $green
                if (($History -and $band.X -gt $img.Width*.27) -or (!$History -and !$outgoing -and $band.X -gt $img.Width*.62)) { continue }
                $cap = [int]($band.Height*1.09)
                $clipX = if ($outgoing) { $band.Right - $cap - [int]($band.Height*.88) } else { $band.X + [int]($band.Height*.82) }
                $clip = [Drawing.Rectangle]::new([Math]::Max($band.Left,$clipX),$band.Y+2,[Math]::Min($cap,$band.Right-$clipX),$band.Height-4)
                $duration = [XunyanWeixinSearch]::VoiceSeconds($img,$clip)
                if (!$duration) { continue }
                $textPath = $null
                if (!$History) {
                    $under = @($gray | Where-Object { $_.Top -ge $band.Bottom -and $_.Top -le $band.Bottom+$band.Height*.47 -and
                        $_.Bottom -lt $bottom-5 -and
                        $(if ($outgoing) { [Math]::Abs($_.Right-$band.Right) -le $band.Height*.30 } else { [Math]::Abs($_.Left-$band.Left) -le $band.Height*.20 }) })
                    if ($under.Count -eq 1) {
                        $textPath = "$OutputPath-$index.png"
                        $part = $img.Clone($under[0],[Drawing.Imaging.PixelFormat]::Format32bppArgb)
                        $scale = if ($under[0].Width -gt 650) { 2 } else { 3 }
                        $large = [Drawing.Bitmap]::new($part,$under[0].Width*$scale,$under[0].Height*$scale)
                        try { $large.Save($textPath,[Drawing.Imaging.ImageFormat]::Png) }
                        finally { $large.Dispose(); $part.Dispose() }
                        $index++
                    }
                }
                [pscustomobject]@{x=$band.X;y=$band.Y;width=$band.Width;height=$band.Height;outgoing=$outgoing;
                    frameX=$frame.Left;frameY=$frame.Top;highlighted=(!$History -and [XunyanWeixinSearch]::VoiceHighlight($img,$band,$outgoing));
                    screenX=$frame.Left+[int]($band.X+$band.Width/2);screenY=$frame.Top+[int]($band.Y+$band.Height/2);
                    duration=$duration;result=$(if ($textPath) { [IO.Path]::GetFileName($textPath) })}
                if ($index -ge 28) { break }
            })
            ConvertTo-Json -InputObject $bubbles -Compress
        } finally { $img.Dispose() }
        return
    }
    if ($Action -eq 'history-cards') {
        $img = [Drawing.Bitmap]::new($SourcePath)
        try {
            $frame = Get-ImageFrame $img
            $rows = @(ConvertFrom-Json -InputObject $RowsJson)
            if ($rows.Count -gt 60) { throw 'Too many history card probes.' }
            $cards = @(Find-HistoryCards $img $rows $frame)
            ConvertTo-Json -InputObject $cards -Compress
        } finally { $img.Dispose() }
        return
    }
    if ($Action -eq 'more') {
        $img = [Drawing.Bitmap]::new($SourcePath)
        try {
            if ($img.Width -lt 900 -or $img.Height -lt 500) { return }
            $frame=Get-ImageFrame $img
            $scale = if ($History) { [XunyanWeixinSearch]::GetDpiForWindow($window)/144 } else { 1 }
            $inset = if ($History) { [int](154*$scale) } else { 80 }
            $dots = @(for ($y0 = [int](65*$scale); $y0 -lt 102*$scale; $y0 += 2) {
                $columns = @(for ($x0 = $img.Width - $inset; $x0 -lt $img.Width - [int](22*$scale); $x0 += 2) {
                    $p = $img.GetPixel($x0,$y0)
                    if ([Math]::Max($p.R,[Math]::Max($p.G,$p.B)) -lt 145) { $x0 }
                })
                $runs = @(for ($i=0; $i -lt $columns.Count; $i++) {
                    $start = $columns[$i]
                    while ($i + 1 -lt $columns.Count -and $columns[$i+1] -eq $columns[$i]+2) { $i++ }
                    if ($columns[$i] - $start -le 4) { ($start + $columns[$i]) / 2 }
                })
                if ($History) {
                    for ($i=0; $i+2 -lt $runs.Count; $i++) {
                        $gap1=$runs[$i+1]-$runs[$i]; $gap2=$runs[$i+2]-$runs[$i+1]
                        if ($gap1 -lt 3*$scale -or $gap1 -gt 7*$scale -or [Math]::Abs($gap1-$gap2) -gt 2) { continue }
                        $center=$runs[$i+1]; $contourY=[int]($y0-4*$scale)
                        $edges=@(foreach ($side in @(-1,1)) {
                            for ($offset=8; $offset -le 14; $offset++) {
                                $px=[int]($center+$side*$offset*$scale)
                                if ($px -lt $img.Width -and $img.GetPixel($px,$contourY).R -lt 145) { $side; break }
                            }
                        })
                        if ($edges.Count -eq 2) { [pscustomobject]@{x=$center;y=$y0} }
                    }
                } elseif ($runs.Count -eq 3 -and $runs[1]-$runs[0] -ge 5 -and $runs[2]-$runs[0] -le 29 -and
                    [Math]::Abs(2*$runs[1]-$runs[0]-$runs[2]) -le 4) { [pscustomobject]@{x=$runs[1];y=$y0} }
            })
            if ($dots.Count -and !($dots | Where-Object { [Math]::Abs($_.x-$dots[0].x) -gt 5 -or $_.y-$dots[0].y -gt 8 })) {
                $middle=$dots[[int][Math]::Floor($dots.Count/2)]
                [pscustomobject]@{ x=$frame.Left + $middle.x; y=$frame.Top + $middle.y } | ConvertTo-Json -Compress
            }
        } finally { $img.Dispose() }
        return
    }
    if ($Action -in 'header','history-entry','history-dates','date-toolbar','history-filter','history-body') {
        $img=[Drawing.Bitmap]::new($SourcePath)
        try {
            $top=0
            $scale=3
            if ($Action -eq 'header') {
                $left=[int][Math]::Floor($img.Width*.21)
                $width=[int][Math]::Min(670,[Math]::Floor($img.Width*.49))
                $height=[int][Math]::Min($img.Height,[Math]::Max(115,[Math]::Min(146,[Math]::Floor($img.Height*.16))))
                if ($img.Width -lt 900 -or $height -lt 40) { throw 'WeChat header region is invalid.' }
            } elseif ($Action -eq 'history-entry') {
                $frame=Get-ImageFrame $img
                $left=[int][Math]::Floor($img.Width*.65)
                $top=[int][Math]::Floor($img.Height*.125)
                $width=$img.Width-$left-12
                $height=$img.Height-$top-12
                $scale=[Math]::Min(3, [Math]::Max(1, [Math]::Floor(2310/[Math]::Max($width,$height))))
            } elseif ($Action -eq 'history-dates') {
                $left=[int][Math]::Floor($img.Width*.68)
                $top=[int][Math]::Floor($img.Height*.195)
                $width=$img.Width-$left-15
                $height=$img.Height-$top-14
                if ($img.Width -lt 600 -or $img.Height -lt 500) { throw 'WeChat history date column is invalid.' }
            } elseif ($Action -eq 'history-filter') {
                $left=[int][Math]::Floor($img.Width*.022)
                $top=[int][Math]::Floor($img.Height*.053)
                $width=[int][Math]::Floor($img.Width*.93)
                $height=[int][Math]::Floor($img.Height*.16)
                if ($img.Width -lt 600 -or $img.Height -lt 500) { throw 'WeChat history filter band is invalid.' }
            } elseif ($Action -eq 'history-body') {
                $left=[int][Math]::Floor($img.Width*.115)
                $top=[int][Math]::Floor($img.Height*.235)
                $width=[int][Math]::Floor($img.Width*.68)
                $height=$img.Height-$top-10
                if ($img.Width -lt 600 -or $img.Height -lt 500) { throw 'WeChat history body is invalid.' }
            } else {
                $left=[int][Math]::Floor($img.Width*.58)
                $top=[int][Math]::Floor($img.Height*.073)
                $width=[int][Math]::Floor($img.Width*.39)
                $height=[int][Math]::Floor($img.Height*.137)
                if ($img.Width -lt 600 -or $img.Height -lt 500) { throw 'WeChat date toolbar is invalid.' }
            }
            $crop=[Drawing.Bitmap]::new($width*$scale,$height*$scale)
            $paint=[Drawing.Graphics]::FromImage($crop)
            try {
                $paint.DrawImage($img,[Drawing.Rectangle]::new(0,0,$crop.Width,$crop.Height),$left,$top,$width,$height,[Drawing.GraphicsUnit]::Pixel)
                $crop.Save($OutputPath,[Drawing.Imaging.ImageFormat]::Png)
            } finally {$paint.Dispose();$crop.Dispose()}
        } finally {$img.Dispose()}
        $result=[ordered]@{x=$left;y=$top;scale=$scale}
        if ($Action -eq 'history-entry') { $result['frameX']=$frame.Left; $result['frameY']=$frame.Top }
        [pscustomobject]$result | ConvertTo-Json -Compress
        return
    }
    if ($Action -eq 'band') {
        $width=$rect.Right-$rect.Left
        $height=$rect.Bottom-$rect.Top
        if ($width -lt 600 -or $width -gt 4500 -or $height -lt 400 -or $height -gt 3000) { throw 'WeChat view size is unsupported.' }
        $source=[Drawing.Bitmap]::new($width,$height)
        $capture=[Drawing.Graphics]::FromImage($source)
        try {
            $dc=$capture.GetHdc()
            try { if (![XunyanWeixinSearch]::PrintWindow($window,$dc,2)) { throw 'Search controls could not be captured.' } }
            finally { $capture.ReleaseHdc($dc) }
            $band=[Drawing.Bitmap]::new(1200,420)
            $painter=[Drawing.Graphics]::FromImage($band)
            try {
                $painter.DrawImage($source,[Drawing.Rectangle]::new(0,0,1200,420),0,0,400,140,[Drawing.GraphicsUnit]::Pixel)
                $band.Save($OutputPath,[Drawing.Imaging.ImageFormat]::Png)
            } finally {$painter.Dispose();$band.Dispose()}
        } finally {$capture.Dispose();$source.Dispose()}
        return
    }
    if ($Action -eq 'search') {
        if ($X-$rect.Left -lt 70 -or $X-$rect.Left -gt 310 -or $Y-$rect.Top -lt 30 -or $Y-$rect.Top -gt 135) { throw 'Search point outside the control band.' }
        [Console]::InputEncoding = [Text.Encoding]::UTF8
        $chat = [Console]::In.ReadToEnd()
        if (!$chat.Trim() -or $chat.Length -gt 160 -or $chat -match '[\x00-\x1f]') { throw 'Invalid search text.' }
        & (Join-Path $PSScriptRoot 'chat-wheel.ps1') -WindowHandle $WindowHandle -ProcessId $ProcessId -X $X -Y $Y -Click
        if ([XunyanWeixinSearch]::GetForegroundWindow() -ne $window) { throw 'Search lost foreground.' }
        if ($Existing) { return }
        $backup = Save-Clipboard
        [Windows.Forms.Clipboard]::SetText($chat)
        $ours = [XunyanWeixinSearch]::GetClipboardSequenceNumber()
        try {
            if ([XunyanWeixinSearch]::GetForegroundWindow() -ne $window) { throw 'Search lost foreground.' }
            [XunyanWeixinSearch]::keybd_event(0x11,0,0,[UIntPtr]::Zero)
            try {
                [XunyanWeixinSearch]::keybd_event(0x41,0,0,[UIntPtr]::Zero)
                [XunyanWeixinSearch]::keybd_event(0x41,0,2,[UIntPtr]::Zero)
                [XunyanWeixinSearch]::keybd_event(0x56,0,0,[UIntPtr]::Zero)
                [XunyanWeixinSearch]::keybd_event(0x56,0,2,[UIntPtr]::Zero)
            } finally { [XunyanWeixinSearch]::keybd_event(0x11,0,2,[UIntPtr]::Zero) }
            Start-Sleep -Milliseconds 450
        } finally {
            Restore-Clipboard $backup $ours
        }
        return
    }
    $foreground = [XunyanWeixinSearch]::GetForegroundWindow()
    $cardAction = $Action -in 'card-menu','card-copy','card-dismiss'
    if ($foreground -ne $window -and [XunyanWeixinSearch]::GetAncestor($foreground,3) -ne $window) {
        [uint32]$foregroundPid=0
        [void][XunyanWeixinSearch]::GetWindowThreadProcessId($foreground,[ref]$foregroundPid)
        if (!$cardAction -or $foregroundPid -ne $ProcessId -or ($Action -ne 'card-menu' -and $foreground -ne [IntPtr]$MenuHandle)) {
            throw 'WeChat popup lost foreground.'
        }
    }
    if ($Action -in 'card-copy','card-dismiss') {
        $menu = [IntPtr]$MenuHandle
        [uint32]$menuPid=0
        [void][XunyanWeixinSearch]::GetWindowThreadProcessId($menu,[ref]$menuPid)
        $menuClass=[Text.StringBuilder]::new(100)
        [void][XunyanWeixinSearch]::GetClassName($menu,$menuClass,$menuClass.Capacity)
        if ($menu -eq $window -or $menuPid -ne $ProcessId -or ![XunyanWeixinSearch]::IsWindowVisible($menu) -or
            $menuClass.ToString() -notmatch '^Qt\d+QWindow(?:ToolSaveBits|Popup(?:DropShadow)?(?:SaveBits)?)$') { throw 'WeChat card menu changed.' }
        if ($Action -eq 'card-dismiss') {
            [XunyanWeixinSearch]::keybd_event(0x1b,0,0,[UIntPtr]::Zero)
            [XunyanWeixinSearch]::keybd_event(0x1b,0,2,[UIntPtr]::Zero)
            return
        }
        $backup = Save-Clipboard
        $ours = $null
        try {
            & (Join-Path $PSScriptRoot 'chat-wheel.ps1') -WindowHandle $MenuHandle -OwnerWindow $WindowHandle -ProcessId $ProcessId -X $X -Y $Y -Click
            for ($attempt=0; $attempt -lt 6; $attempt++) {
                Start-Sleep -Milliseconds 65
                $seq = [XunyanWeixinSearch]::GetClipboardSequenceNumber()
                if ($seq -eq $backup.Sequence) { continue }
                [uint32]$clipPid=0
                [void][XunyanWeixinSearch]::GetWindowThreadProcessId([XunyanWeixinSearch]::GetClipboardOwner(),[ref]$clipPid)
                if ($clipPid -ne $ProcessId) { throw 'Clipboard owner is not WeChat.' }
                $ours = $seq
                $text = [Windows.Forms.Clipboard]::GetText().Trim()
                if ([XunyanWeixinSearch]::GetClipboardSequenceNumber() -eq $ours -and $text -match '^https?://[^\s<>]{3,4096}$') {
                    [pscustomobject]@{url=$text} | ConvertTo-Json -Compress
                }
                return
            }
        } finally { if ($null -ne $ours) { Restore-Clipboard $backup $ours } }
        return
    }
    if ($Action -eq 'date-popup' -and ($X -lt $rect.Left + ($rect.Right-$rect.Left)*.58 -or $X -ge $rect.Right -or
        $Y -lt $rect.Top+75 -or $Y -gt $rect.Top+260)) { throw 'Date control is outside WeChat history toolbar.' }
    if ($Action -eq 'date-options') {
        $calendar = [XunyanWeixinSearch+Rect]::new()
        [uint32]$calendarPid = 0
        [void][XunyanWeixinSearch]::GetWindowThreadProcessId([IntPtr]$CalendarHandle,[ref]$calendarPid)
        if ($calendarPid -ne $ProcessId -or ![XunyanWeixinSearch]::GetWindowRect([IntPtr]$CalendarHandle,[ref]$calendar) -or
            $X -lt $calendar.Left -or $X -ge $calendar.Right -or $Y -lt $calendar.Top -or $Y -gt $calendar.Top+($calendar.Bottom-$calendar.Top)*.28) {
            throw 'Calendar selector does not belong to the verified popup.'
        }
    }
    $windows = [Collections.Generic.List[object]]::new()
    $visit = [XunyanWeixinSearch+WindowVisitor]{
        param($handle,$unused)
        [uint32]$pidValue = 0
        [void][XunyanWeixinSearch]::GetWindowThreadProcessId($handle,[ref]$pidValue)
        if ($pidValue -ne $ProcessId -or ![XunyanWeixinSearch]::IsWindowVisible($handle)) { return $true }
        $rootOwner = [XunyanWeixinSearch]::GetAncestor($handle,3)
        if ($rootOwner -ne $window -and ($rootOwner -ne $handle -or ($foreground -ne $window -and ($Action -ne 'card-menu' -or $foreground -ne $handle)))) { return $true }
        $name = [Text.StringBuilder]::new(120)
        [void][XunyanWeixinSearch]::GetClassName($handle,$name,$name.Capacity)
        $bounds = [XunyanWeixinSearch+Rect]::new()
        $toolWindow = $name.ToString() -match '^Qt\d+QWindowToolSaveBits$'
        $popupWindow = $Action -eq 'card-menu' -and $name.ToString() -match '^Qt\d+QWindowPopup(?:DropShadow)?(?:SaveBits)?$'
        if (($toolWindow -or $popupWindow) -and [XunyanWeixinSearch]::GetWindowRect($handle,[ref]$bounds)) {
            $width = $bounds.Right-$bounds.Left
            $height = $bounds.Bottom-$bounds.Top
            $datePopup = $Action -eq 'date-popup' -and $bounds.Left -ge $rect.Left -and $bounds.Left -le $X+15 -and
                $bounds.Right -ge $X-15 -and [Math]::Abs($bounds.Top-$Y) -le 55 -and
                $width -ge 290 -and $width -le 750 -and $height -ge 220 -and $height -le 720
            $searchPopup = $Action -eq 'popup' -and $bounds.Left -ge $rect.Left -and $bounds.Left -lt $rect.Left+285 -and
                $bounds.Top -gt $rect.Top+30 -and $bounds.Top -lt $rect.Top+220 -and
                $width -ge 220 -and $width -le 900 -and $height -ge 100 -and $height -le 850
            $dateOptions = $Action -eq 'date-options' -and $handle.ToInt64() -ne $CalendarHandle -and
                $bounds.Left -ge $calendar.Left -and $bounds.Left -lt $X -and $bounds.Right -gt $X-12 -and
                [Math]::Abs($bounds.Top-$Y) -le 42 -and $width -ge 90 -and $width -le ($calendar.Right-$calendar.Left)*.65 -and
                $height -ge 100 -and $height -le 610
            $cardMenu = $Action -eq 'card-menu' -and $width -ge 100 -and $width -le 430 -and $height -ge 35 -and $height -le 530 -and
                $X -ge $bounds.Left-18 -and $X -le $bounds.Right+18 -and $Y -ge $bounds.Top-18 -and $Y -le $bounds.Bottom+18 -and
                ([Math]::Abs($X-$bounds.Left) -le 42 -or [Math]::Abs($X-$bounds.Right) -le 42)
            if ($datePopup -or $searchPopup -or $dateOptions -or $cardMenu) {
                $windows.Add([pscustomobject]@{handle=$handle.ToInt64();x=$bounds.Left;y=$bounds.Top;width=$width;height=$height})
            }
        }
        return $true
    }
    [void][XunyanWeixinSearch]::EnumWindows($visit,[IntPtr]::Zero)
    if ($windows.Count -ne 1) { throw 'Search result popup could not be uniquely identified.' }
    $target = $windows[0]
    $bitmap = [Drawing.Bitmap]::new($target.width,$target.height)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    try {
        $dc = $graphics.GetHdc()
        try {
            if (![XunyanWeixinSearch]::PrintWindow([IntPtr]$target.handle,$dc,2)) { throw 'Search popup capture failed.' }
        } finally { $graphics.ReleaseHdc($dc) }
        if ($Action -eq 'date-popup') {
            foreach ($selector in @(@{ name='year'; left=.25; right=.48 }, @{ name='month'; left=.68; right=.93 })) {
                $left=$target.width; $right=0; $top=$target.height; $bottom=0; $hits=0
                for ($row=[int]($target.height*.15); $row -lt $target.height*.27; $row+=2) {
                    for ($col=[int]($target.width*$selector.left); $col -lt $target.width*$selector.right; $col+=2) {
                        $p=$bitmap.GetPixel($col,$row)
                        if ($p.G -lt 125 -or $p.G-$p.R -lt 60 -or $p.G-$p.B -lt 35) { continue }
                        $left=[Math]::Min($left,$col); $right=[Math]::Max($right,$col)
                        $top=[Math]::Min($top,$row); $bottom=[Math]::Max($bottom,$row); $hits++
                    }
                }
                if ($hits -ge 18 -and $right-$left -in (8..42) -and $bottom-$top -in (8..42)) {
                    $target | Add-Member -NotePropertyName $selector.name -NotePropertyValue @{ x=($left+$right)/2; y=($top+$bottom)/2 }
                }
            }
        }
        $scaled = [Drawing.Bitmap]::new($bitmap,$target.width*3,$target.height*3)
        try { $scaled.Save($OutputPath,[Drawing.Imaging.ImageFormat]::Png) }
        finally { $scaled.Dispose() }
    } finally { $graphics.Dispose(); $bitmap.Dispose() }
    $target | ConvertTo-Json -Compress
} finally { [void][XunyanWeixinSearch]::SetThreadDpiAwarenessContext($dpi) }
