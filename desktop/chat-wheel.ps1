param(
    [Parameter(Mandatory)][int]$WindowHandle,
    [Parameter(Mandatory)][int]$ProcessId,
    [Parameter(Mandatory)][int]$X,
    [Parameter(Mandatory)][int]$Y,
    [ValidateSet(-360,-120,-60,60,120,360)][int]$Delta = 120,
    [switch]$Click,
    [switch]$Right,
    [int]$OwnerWindow = 0,
    [switch]$Reveal,
    [int]$HoverX,
    [int]$HoverY,
    [string]$HoverImage,
    [int]$CropX,
    [int]$CropY,
    [int]$CropWidth,
    [int]$CropHeight
)
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class XunyanChatWheel {
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPhysicalPoint(Point point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] public static extern bool GetPhysicalCursorPos(out Point point);
    [DllImport("user32.dll")] public static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);
}
'@
$window = [IntPtr]$WindowHandle
$foreground = if ($OwnerWindow) { [IntPtr]$OwnerWindow } else { $window }
[uint32]$owner = 0
[void][XunyanChatWheel]::GetWindowThreadProcessId($window,[ref]$owner)
if ($owner -ne $ProcessId -or (Get-Process -Id $ProcessId).ProcessName -notmatch '^(QQ|QQNT|Weixin|WeChat)$') { throw 'Window owner changed.' }
[uint32]$foregroundOwner = 0
[void][XunyanChatWheel]::GetWindowThreadProcessId($foreground,[ref]$foregroundOwner)
if ($foregroundOwner -ne $ProcessId) { throw 'Foreground owner changed.' }
$dpi = [XunyanChatWheel]::SetThreadDpiAwarenessContext([IntPtr](-4))
if ($dpi -eq [IntPtr]::Zero) { throw 'Physical coordinates are unavailable.' }
$point = [XunyanChatWheel+Point]::new()
$point.X = $X
$point.Y = $Y
$hover = $point
if ($Reveal) {
    if (!$Click -or $Right -or $HoverImage) { throw 'Invalid reveal action.' }
    $hover = [XunyanChatWheel+Point]::new()
    $hover.X = $HoverX
    $hover.Y = $HoverY
}
$old = [XunyanChatWheel+Point]::new()
$raised = $false
try {
    if ($OwnerWindow -and [XunyanChatWheel]::GetForegroundWindow() -ne $foreground -and [XunyanChatWheel]::GetForegroundWindow() -ne $window) {
        throw 'Client popup lost focus.'
    }
    $targetAtPoint = [XunyanChatWheel]::GetAncestor([XunyanChatWheel]::WindowFromPhysicalPoint($point),2)
    if (!$OwnerWindow -or $targetAtPoint -ne $window) {
        $wasTop = ([XunyanChatWheel]::GetWindowLong($window,-20) -band 8) -ne 0
        $changed = [XunyanChatWheel]::SetWindowPos($window,[IntPtr](-1),0,0,0,0,0x13)
        $raised = !$wasTop -and $changed
    }
    if ([XunyanChatWheel]::GetForegroundWindow() -ne $foreground -and [XunyanChatWheel]::GetForegroundWindow() -ne $window) {
        if ($OwnerWindow) { throw 'Search popup lost focus.' }
        [void][XunyanChatWheel]::SetForegroundWindow($foreground)
    }
    Start-Sleep -Milliseconds 200
    if (($OwnerWindow -and [XunyanChatWheel]::GetForegroundWindow() -ne $foreground -and [XunyanChatWheel]::GetForegroundWindow() -ne $window) -or
        [XunyanChatWheel]::GetAncestor([XunyanChatWheel]::WindowFromPhysicalPoint($point),2) -ne $window) { throw 'History region is obscured.' }
    if (($Reveal -or $HoverImage) -and [XunyanChatWheel]::GetForegroundWindow() -ne $window) { throw 'WeChat is not in the foreground.' }
    if ([XunyanChatWheel]::GetAncestor([XunyanChatWheel]::WindowFromPhysicalPoint($hover),2) -ne $window -or
        ![XunyanChatWheel]::GetPhysicalCursorPos([ref]$old) -or ![XunyanChatWheel]::SetPhysicalCursorPos($hover.X,$hover.Y)) { throw 'Pointer positioning failed.' }
    try {
        $live = [XunyanChatWheel+Point]::new()
        if ($Reveal -or $HoverImage) {
            Start-Sleep -Milliseconds 300
            if (![XunyanChatWheel]::GetPhysicalCursorPos([ref]$live) -or $live.X -ne $hover.X -or $live.Y -ne $hover.Y -or
                [XunyanChatWheel]::GetForegroundWindow() -ne $window) { throw 'WeChat hover lost focus.' }
        }
        if ($Reveal) {
            if (![XunyanChatWheel]::SetPhysicalCursorPos($X,$Y)) { throw 'Link position changed.' }
            Start-Sleep -Milliseconds 120
        }
        if (![XunyanChatWheel]::GetPhysicalCursorPos([ref]$live) -or $live.X -ne $X -or $live.Y -ne $Y -or
            ($OwnerWindow -and [XunyanChatWheel]::GetForegroundWindow() -ne $foreground -and [XunyanChatWheel]::GetForegroundWindow() -ne $window) -or
            [XunyanChatWheel]::GetAncestor([XunyanChatWheel]::WindowFromPhysicalPoint($live),2) -ne $window) { throw 'History position changed.' }
        if ($HoverImage) {
            if ($Click -or $CropWidth -lt 20 -or $CropWidth -gt 600 -or $CropHeight -lt 12 -or $CropHeight -gt 130) { throw 'Invalid hover capture.' }
            foreach ($edgeX in @($CropX,($CropX+$CropWidth-1))) {
                foreach ($edgeY in @($CropY,($CropY+$CropHeight-1))) {
                    $edge = [XunyanChatWheel+Point]::new()
                    $edge.X = $edgeX; $edge.Y = $edgeY
                    if ([XunyanChatWheel]::GetAncestor([XunyanChatWheel]::WindowFromPhysicalPoint($edge),2) -ne $window) { throw 'Hover crop is obscured.' }
                }
            }
            Add-Type -AssemblyName System.Drawing
            $crop=[Drawing.Bitmap]::new($CropWidth,$CropHeight)
            $graphics=[Drawing.Graphics]::FromImage($crop)
            try {
                $graphics.CopyFromScreen($CropX,$CropY,0,0,$crop.Size)
                $scaled=[Drawing.Bitmap]::new($crop,$CropWidth*3,$CropHeight*3)
                try { $scaled.Save($HoverImage,[Drawing.Imaging.ImageFormat]::Png) } finally { $scaled.Dispose() }
            } finally { $graphics.Dispose(); $crop.Dispose() }
        } elseif ($Click) {
            $down = if ($Right) { 8 } else { 2 }
            $up = if ($Right) { 16 } else { 4 }
            [XunyanChatWheel]::mouse_event($down,0,0,0,[UIntPtr]::Zero)
            try { Start-Sleep -Milliseconds 60 }
            finally { [XunyanChatWheel]::mouse_event($up,0,0,0,[UIntPtr]::Zero) }
        } else { [XunyanChatWheel]::mouse_event(0x800,0,0,$Delta,[UIntPtr]::Zero) }
        Start-Sleep -Milliseconds 250
    } finally {
        $live = [XunyanChatWheel+Point]::new()
        if ([XunyanChatWheel]::GetPhysicalCursorPos([ref]$live) -and (($live.X -eq $X -and $live.Y -eq $Y) -or
            ($Reveal -and $live.X -eq $HoverX -and $live.Y -eq $HoverY))) {
            [void][XunyanChatWheel]::SetPhysicalCursorPos($old.X,$old.Y)
        }
    }
} finally {
    if ($raised) { [void][XunyanChatWheel]::SetWindowPos($window,[IntPtr](-2),0,0,0,0,0x13) }
    [void][XunyanChatWheel]::SetThreadDpiAwarenessContext($dpi)
}
