# PulseDesk 1.2 verification

Both released apps connected using only a nine-digit Desk ID. Windows ran the [test harness](Host.cs) with the shipped EXE assembly, its WebView2 UI, native screen capture and input code, and an isolated profile. Android ran the signed APK on a disposable Android 14 emulator. The Windows listener was loopback-only with LAN discovery disabled. The ID tests used the public PeerJS signaling service and a direct WebRTC data channel. They did not use port forwarding, a tunnel, a private relay or a new deployment. ADB handled installation, UI interactions and test screenshots only.

| Test | Result |
| --- | --- |
| Windows requests access and Android rejects | The viewer displayed **Access Denied** before a screen appeared. No input was sent. |
| Windows to Android | The Windows viewer decoded the phone screen over Internet ID. A remote click and text entry put “Windows to Android” in [the phone’s address field](id-windows-to-android.png). |
| Android to Windows | After approval, a tap on the live desktop triggered the Windows text box’s mouse event. The native text box received “Pulse42” and [the phone displayed the result](id-android-to-windows.png). |
| Existing local routes | Windows startup, view-only restrictions, LAN display, local test relay fallback, forced rerouting, recovery after a local relay restart and disconnect cleanup passed. |
| Packaging | Android v2 and v3 signatures verified. The EXE loaded by the harness matched the release byte for byte. Both apps included the same shared UI and transport assets. Both ZIP entries matched the SHA-256 checksums. |

**Network scope.** The emulator had its own virtual network behind the same PC and internet gateway. Separate residential and mobile connections, carrier NAT, extended sessions, and comparisons against AnyDesk remain untested. A firewall or NAT that prevents a direct connection can cause a timeout since the apps have no automatic TURN fallback.

## Repeat the ID tests

Use the Android emulator setup described below, with no ADB port forwarding. Compile the Windows harness, launch the Android app, enable capture and control, and wait for **ID online**. Replace the example variable with that disposable emulator’s Desk ID. Keep the Windows test window unobstructed during the last step.

```powershell
.\tests\compile.ps1
$phoneId = 'YOUR_TEST_ID'
node tests/windows.cjs id-reject $phoneId
node tests/windows.cjs id-phone $phoneId
node tests/windows.cjs id-host $phoneId
```

The final test restarts the virtual phone app, which may reset screen sharing and Accessibility. IDs and PINs visible in test images belong to disposable profiles.

## Earlier 1.1 verification

The test ran on a Windows desktop and a disposable Android 14 x86-64 emulator on the same PC. The APK ran inside Android. The Windows test harness loaded the compiled PulseDesk.exe assembly, using its NetworkCore, WebView2 MainForm and native capture and input code with temporary settings and a loopback-only listener. Android connected to Windows via the emulator host address. The reverse direction used local ADB port forwarding. No public tunnel was opened.

| Check | Observed result |
| --- | --- |
| Windows startup | WebView2 rendered the [home screen](native.png) and the displayed Desk ID matched the isolated host. |
| Android installation | APK signing checks passed for v2 and v3. The [home screen](home.png), capture prompt and Accessibility service were available. |
| Windows controls Android | After on-screen approval, Windows decoded a 454 × 960 screen, clicked the address field and sent text. The [Android screen](windows-to-android.png) showed “Windows to Android”. |
| Browser controls Android | The initial test opened the keyboard without inserting text. After the Android input fix, the [returned video](android-input.png) showed “PulseDesk Test” in the field. |
| Android controls Windows | Direct IP with PIN and a Smart Link each established a session. Tapping the streamed desktop triggered the Windows text box’s mouse event. Its text changed to exactly “Pulse42” in both tests. |
| Host permissions | With Android capture off the host denied the session. Windows view-only mode displayed video with remote input and file controls disabled. |
| Fallback | A browser using the EXE’s embedded UI reached Windows via a local Node relay with a failed direct candidate and an unresponsive WebSocket candidate. |
| Reconnection | A forced reroute left one session. Terminating the relay mid-stream and restarting it restored the stream automatically. Disconnect returned the active session count to zero. |

The device IDs and PINs in the screenshots were temporary test values. The test profiles and virtual phone were removed after the run.

## Repeat the local Windows checks

Run from the project root after rebuilding the EXE. Chrome, Node.js and .NET Framework are required.

```powershell
npm.cmd ci --prefix server
npm.cmd ci --prefix tests
.\tests\compile.ps1
node tests/windows.cjs native
node tests/windows.cjs relay
```

The test relay listens on loopback port 48772. The native test writes a preview to tests/native.png.

## Repeat the Android checks

These UI scripts assume a disposable Pixel 4 Android 14 AVD named `PulseDesk_API34` on `emulator-5580`, portrait orientation, 1080 × 2280 pixels, default layout and English keyboard. Recreate it with the Android SDK emulator and `system-images;android-34;default;x86_64`. Install dist/PulseDesk.apk on that AVD, launch it and handle the initial notification prompt. Run the Windows checks above first to compile the harness. The ADB utility is under `_toolchain/android/sdk/platform-tools`.

1. Forward local TCP 48621 to the emulator’s TCP 47891 with `adb -s emulator-5580 forward tcp:48621 tcp:47891`. Run `node tests/no-capture.cjs` before starting capture.
2. Enable control and capture through the virtual phone’s permission screens. Run `node tests/windows.cjs phone` with the host app foregrounded. Inspect the saved phone screenshot for “Windows to Android”. The separate browser test is `node tests/phone.cjs 755 1446` on a fresh, empty address field.
3. Run `node tests/windows.cjs touch` for PIN access and `node tests/windows.cjs link` for the Smart Link. Both tests open a dedicated Windows test form and check it is under the target point before tapping. Avoid moving the pointer or changing focus during the test. The link test enters the address in chunks because the emulator dropped characters when it was injected all at once.
4. Stop capture and close the virtual phone after testing.

## Scope

No second physical machine, public internet relay, mobile carrier handoff, real camera QR scan, large file transfer, extended performance run or head-to-head AnyDesk benchmark was tested. Local latency values would not predict performance over the internet. This was a functional test, not a production security audit.
