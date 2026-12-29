$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  New-Item -ItemType Directory -Force -Path tests/work | Out-Null
  Copy-Item dist/PulseDesk.exe tests/work/PulseDesk.exe -Force
  & 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe' /nologo /platform:x64 /out:tests/work/Host.exe /r:tests/work/PulseDesk.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:Microsoft.CSharp.dll /r:_toolchain/webview2/lib/net462/Microsoft.Web.WebView2.Core.dll tests\Host.cs
  if ($LASTEXITCODE) { throw 'Test host compilation failed' }
} finally { Pop-Location }

