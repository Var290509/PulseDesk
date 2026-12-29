$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$output = Join-Path $root 'dist'
$andDir = $PSScriptRoot
$sdk = Join-Path $root '_toolchain\android\sdk'
$bt = Join-Path $sdk 'build-tools\34.0.0'
$platformJar = Join-Path $sdk 'platforms\android-34\android.jar'
$jdk = Get-ChildItem 'C:\Program Files\Eclipse Adoptium' -Directory | Select-Object -First 1 -ExpandProperty FullName
$env:JAVA_HOME = $jdk
$env:Path = "$jdk\bin;$env:Path"

$aapt2 = Join-Path $bt 'aapt2.exe'
$d8 = Join-Path $bt 'd8.bat'
$zipalign = Join-Path $bt 'zipalign.exe'
$apksigner = Join-Path $bt 'apksigner.bat'

if (-not (Test-Path $platformJar)) { throw "android.jar missing at $platformJar" }
if (-not (Test-Path $aapt2)) { throw "aapt2.exe missing at $aapt2" }

$work = Join-Path $andDir '_build'
if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force -Path "$work\gen","$work\obj","$work\dex","$work\assets\ui\vendor","$andDir\res\mipmap-xxhdpi" | Out-Null
New-Item -ItemType Directory -Force -Path $output | Out-Null

# Generate crisp 192x192 PNG launcher icon
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 192,192
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush ([System.Drawing.Point]::new(0,0)), ([System.Drawing.Point]::new(192,192)), ([System.Drawing.Color]::FromArgb(239,68,68)), ([System.Drawing.Color]::FromArgb(244,63,94))
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$r = 46; $d = $r * 2
$path.AddArc(12,12,$d,$d,180,90)
$path.AddArc(180-$d,12,$d,$d,270,90)
$path.AddArc(180-$d,180-$d,$d,$d,0,90)
$path.AddArc(12,180-$d,$d,$d,90,90)
$path.CloseFigure()
$g.FillPath($brush, $path)
$bolt = [System.Drawing.Point[]]@(
  [System.Drawing.Point]::new(105,34),
  [System.Drawing.Point]::new(48,108),
  [System.Drawing.Point]::new(90,108),
  [System.Drawing.Point]::new(81,158),
  [System.Drawing.Point]::new(144,84),
  [System.Drawing.Point]::new(102,84)
)
$g.FillPolygon([System.Drawing.Brushes]::White, $bolt)
$g.Dispose()
$bmp.Save((Join-Path $andDir 'res\mipmap-xxhdpi\ic_launcher.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

# Copy shared UI into assets
Copy-Item -Force "$root\shared-ui\internet.js","$root\shared-ui\index.html","$root\shared-ui\styles.css","$root\shared-ui\app.js" "$work\assets\ui\"
Copy-Item -Force "$root\shared-ui\vendor\*" "$work\assets\ui\vendor\"

Write-Host "1/6 Compiling Android resources (aapt2)..."
& $aapt2 compile --dir "$andDir\res" -o "$work\res.zip"
if ($LASTEXITCODE -ne 0) { throw "aapt2 compile failed" }

Write-Host "2/6 Linking resources & generating R.java..."
& $aapt2 link -I $platformJar --manifest "$andDir\AndroidManifest.xml" -A "$work\assets" --java "$work\gen" -o "$work\unaligned.apk" "$work\res.zip" --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw "aapt2 link failed" }

Write-Host "3/6 Compiling Java sources (javac)..."
$javaFiles = @(
  (Get-ChildItem "$andDir\src" -Recurse -Filter '*.java' | ForEach-Object { $_.FullName }),
  (Get-ChildItem "$work\gen" -Recurse -Filter '*.java' | ForEach-Object { $_.FullName })
) | ForEach-Object { $_ }
& "$jdk\bin\javac.exe" -source 11 -target 11 -cp $platformJar -d "$work\obj" $javaFiles
if ($LASTEXITCODE -ne 0) { throw "javac failed" }

Write-Host "4/6 Converting bytecode to DEX (d8)..."
$classFiles = Get-ChildItem "$work\obj" -Recurse -Filter '*.class' | ForEach-Object { $_.FullName }
& $d8 --lib $platformJar --min-api 26 --output "$work\dex" $classFiles
if ($LASTEXITCODE -ne 0) { throw "d8 failed" }

# Add classes.dex AND normalize all zip entry paths to POSIX forward slashes (required by Android AssetManager!)
python -c @"
import zipfile
src = r'$work\unaligned.apk'
dst = r'$work\withdex.apk'
dex = r'$work\dex\classes.dex'
BS = chr(92)
with zipfile.ZipFile(src, 'r') as zin, zipfile.ZipFile(dst, 'w') as zout:
    for info in zin.infolist():
        fixed = info.filename.replace(BS, '/')
        data = zin.read(info.filename)
        ni = zipfile.ZipInfo(fixed, date_time=info.date_time)
        ni.compress_type = info.compress_type
        ni.external_attr = info.external_attr
        zout.writestr(ni, data)
    zout.write(dex, 'classes.dex', compress_type=zipfile.ZIP_DEFLATED)
with zipfile.ZipFile(dst, 'r') as zchk:
    bad = [n for n in zchk.namelist() if BS in n]
    assert not bad, f'Backslash entries found: {bad}'
    assert 'assets/ui/index.html' in zchk.namelist(), 'Missing assets/ui/index.html'
    assert 'assets/ui/vendor/qrcode.js' in zchk.namelist(), 'Missing qrcode.js'
    assert 'assets/ui/internet.js' in zchk.namelist(), 'Missing Internet ID transport'
    assert 'assets/ui/vendor/peerjs.min.js' in zchk.namelist(), 'Missing PeerJS'
    assert 'assets/ui/vendor/jsQR.js' in zchk.namelist(), 'Missing jsQR.js'
    assert 'classes.dex' in zchk.namelist(), 'Missing classes.dex'
    for n in zchk.namelist():
        zi = zchk.getinfo(n)
        if n == 'resources.arsc':
            assert zi.compress_type == zipfile.ZIP_STORED, 'resources.arsc must be ZIP_STORED'
print('ZIP_PATHS_VERIFIED_OK:', len(zchk.namelist()), 'entries')
"@
if ($LASTEXITCODE -ne 0) { throw "APK zip normalization failed" }

Write-Host "5/6 Aligning APK (zipalign)..."
& $zipalign -p -f 4 "$work\withdex.apk" "$work\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw "zipalign failed" }

# Use a per-user Windows credential locally or supply the password at build time.
$ks = Join-Path $andDir 'pulsedesk-release.jks'
$localCredential = Join-Path $andDir 'signing.local.xml'
$originalPassword = $env:PULSEDESK_SIGNING_PASSWORD
try {
  if (!$originalPassword) {
    $credential = if (Test-Path -LiteralPath $localCredential) {
      Import-Clixml -LiteralPath $localCredential
    } else {
      $secret = Read-Host 'Android keystore password (at least 6 characters)' -AsSecureString
      [PSCredential]::new('pulsedesk', $secret)
    }
    $env:PULSEDESK_SIGNING_PASSWORD = $credential.GetNetworkCredential().Password
  }
  if (!(Test-Path -LiteralPath $ks)) {
    & "$jdk\bin\keytool.exe" -genkeypair -v -keystore $ks -storepass:env PULSEDESK_SIGNING_PASSWORD -alias pulsedesk -keypass:env PULSEDESK_SIGNING_PASSWORD -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=PulseDesk,O=PulseDesk,C=US" | Out-Null
    if ($LASTEXITCODE) { throw "Key generation failed" }
  }
  Write-Host "6/6 Signing APK..."
  $outApk = Join-Path $output 'PulseDesk.apk'
  & $apksigner sign --ks $ks --ks-key-alias pulsedesk --ks-pass env:PULSEDESK_SIGNING_PASSWORD --key-pass env:PULSEDESK_SIGNING_PASSWORD --out $outApk "$work\aligned.apk"
  if ($LASTEXITCODE) { throw "apksigner failed" }
} finally {
  $env:PULSEDESK_SIGNING_PASSWORD = $originalPassword
}

& $apksigner verify --verbose $outApk
if ($LASTEXITCODE) { throw "APK verification failed" }
$item = Get-Item $outApk
Write-Host ("SUCCESS: {0} ({1:N2} KB)" -f $item.FullName, ($item.Length / 1KB))
