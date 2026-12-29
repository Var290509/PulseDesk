$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$output = Join-Path $root 'dist'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wv2 = Join-Path $root '_toolchain\webview2\lib\net462'
$wv2Native = Join-Path $root '_toolchain\webview2\runtimes\win-x64\native\WebView2Loader.dll'
$ui = Join-Path $root 'shared-ui'
$outExe = Join-Path $output 'PulseDesk.exe'

New-Item -ItemType Directory -Force -Path $output | Out-Null

# Generate a crisp .ico file for the EXE itself (Explorer/taskbar icon!)
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 64,64
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush ([System.Drawing.Point]::new(0,0)), ([System.Drawing.Point]::new(64,64)), ([System.Drawing.Color]::FromArgb(239,68,68)), ([System.Drawing.Color]::FromArgb(244,63,94))
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 16; $d = $r * 2
$path.AddArc(4,4,$d,$d,180,90)
$path.AddArc(60-$d,4,$d,$d,270,90)
$path.AddArc(60-$d,60-$d,$d,$d,0,90)
$path.AddArc(4,60-$d,$d,$d,90,90)
$path.CloseFigure()
$g.FillPath($brush, $path)
$bolt = [System.Drawing.Point[]]@(
  [System.Drawing.Point]::new(35,11),
  [System.Drawing.Point]::new(16,36),
  [System.Drawing.Point]::new(30,36),
  [System.Drawing.Point]::new(27,53),
  [System.Drawing.Point]::new(48,28),
  [System.Drawing.Point]::new(34,28)
)
$g.FillPolygon([System.Drawing.Brushes]::White, $bolt)
$g.Dispose()
$icoPath = Join-Path $PSScriptRoot 'pulsedesk.ico'
# Write proper PNG-in-ICO header
$pngMs = New-Object System.IO.MemoryStream
$bmp.Save($pngMs, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $pngMs.ToArray()
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]1)
$bw.Write([byte]64); $bw.Write([byte]64); $bw.Write([byte]0); $bw.Write([byte]0)
$bw.Write([uint16]1); $bw.Write([uint16]32)
$bw.Write([uint32]$pngBytes.Length); $bw.Write([uint32]22)
$bw.Write($pngBytes)
$bw.Close(); $fs.Close(); $bmp.Dispose()

$argsList = @(
  '/nologo',
  '/target:winexe',
  '/platform:x64',
  '/optimize+',
  "/out:$outExe",
  "/win32icon:$icoPath",
  '/reference:System.dll',
  '/reference:System.Core.dll',
  '/reference:System.Drawing.dll',
  '/reference:System.Windows.Forms.dll',
  '/reference:System.Web.Extensions.dll',
  '/reference:System.Net.Http.dll',
  "/reference:$wv2\Microsoft.Web.WebView2.Core.dll",
  "/reference:$wv2\Microsoft.Web.WebView2.WinForms.dll",
  "/resource:$wv2\Microsoft.Web.WebView2.Core.dll,Microsoft.Web.WebView2.Core.dll",
  "/resource:$wv2\Microsoft.Web.WebView2.WinForms.dll,Microsoft.Web.WebView2.WinForms.dll",
  "/resource:$wv2Native,WebView2Loader.dll",
  "/resource:$ui\internet.js,ui.internet.js",
  "/resource:$ui\vendor\peerjs.min.js,ui.vendor.peerjs.min.js",
  "/resource:$ui\index.html,ui.index.html",
  "/resource:$ui\styles.css,ui.styles.css",
  "/resource:$ui\app.js,ui.app.js",
  "/resource:$ui\vendor\qrcode.js,ui.vendor.qrcode.js",
  "/resource:$ui\vendor\jsQR.js,ui.vendor.jsQR.js",
  "$PSScriptRoot\NativeWin32.cs",
  "$PSScriptRoot\NetworkCore.cs",
  "$PSScriptRoot\Program.cs"
)

Write-Host "Compiling standalone PulseDesk.exe..."
& $csc @argsList
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe failed with exit code $LASTEXITCODE"
}
$item = Get-Item $outExe
Write-Host ("SUCCESS: {0} ({1:N2} MB)" -f $item.FullName, ($item.Length / 1MB))
