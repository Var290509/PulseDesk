# PulseDesk 1.2

[Windows x64 EXE](dist/PulseDesk.exe) · [Android APK](dist/PulseDesk.apk) · [Test results](tests/RESULTS.md)

Use the Windows and Android apps together to view and control either screen. Install version 1.2 on both devices. PulseDesk IDs work within PulseDesk only.

## Connect by Desk ID on different networks

1. Open both apps and leave them running. Look for **ID online** on each device. There is no site to deploy, account to create, relay URL to enter or tunnel to start.
2. To share an Android screen, tap **Enable Capture** and approve Android’s prompt. For control, tap **Enable Control** and enable PulseDesk Remote Control in Accessibility. A phone controlling a PC needs neither permission.
3. Enter the other device’s nine digits under **Connect to a device** and tap **Connect**. Keep the receiving app visible to approve the request.
4. Verify the caller, choose the permissions and select **Accept Session**. Every **Internet ID** session needs approval, including reconnections. Clipboard and files start unchecked. End the session when finished and stop Android capture.
5. Use **Network → Connect by ID over the internet** to disable directory registration and close Internet ID sessions. Local connections still work.

The apps register their IDs with [PeerJS Cloud](https://peerjs.com/client/faq) by default and use public STUN servers to discover connectivity. The directory sees IDs and connection setup data including network addresses. The apps use a direct WebRTC data channel for the screen and input. If the directory is down or either network blocks the direct path, the ID can be unavailable or a connection can time out even with both IDs online. There is no automatic TURN fallback. Try a different Wi-Fi or mobile network.

## Connect on the same trusted network

1. Open the Windows app and install the APK on the phone. Windows uses the Edge WebView2 runtime. If Windows Firewall prompts, permit the app on the trusted private network.
2. On the device that will **share its screen**, leave PulseDesk open. For an Android host, select **Enable Capture**, approve screen sharing, and enable **PulseDesk Remote Control** in Accessibility if the controller needs input. A phone used only as a controller needs neither permission.
3. On the controlling device, select the host under **Nearby devices**. If discovery is blocked, enter the IP address and port shown under **This device**, for example `192.168.1.15:47891`. Press **Connect**.
4. Review the request on the host. Choose the input, clipboard and file permissions and select **Accept Session**. The controller waits for the first decoded frame before allowing input. A **View Only** session cannot enable input when the host withheld it.
5. Use **End** to disconnect. The host can also open its connected-client list and disconnect a controller. Stop Android capture when finished.

On a phone, tap for a left click, hold for a right click, drag to move an item on Windows, or choose **Trackpad**. Open **Keyboard** to type. The floating session toolbar scrolls horizontally. Click the route and latency indicator to inspect streaming stats or retry the route.

## Network choices

- **Local network** uses WebSockets on the displayed TCP port, normally 47891. Discovery uses UDP 47890. Guest Wi-Fi or client isolation can prevent devices from seeing one another. The Windows host also serves a controller at `http://<host-ip>:<port>/`.
- **Optional Windows tunnel** starts an optional Cloudflare Quick Tunnel. Selecting Enable can download cloudflared. Use a fresh link after a tunnel address changes. Availability and speed depend on the network and provider.
- **Optional private relay** provides an additional path if you operate a server. Run `npm ci` and `npm start` in [server](server), then configure the same trusted `wss://your-server/relay` URL under **Network** on each device. The Node server listens on port 47895 by default. For internet use, terminate TLS at a reverse proxy that supports WebSocket upgrades. Upgrade both hosts and the relay to this version together. The updated server requires a one-time join key from the host.
- **Smart Links and QR codes** carry the available addresses and connect automatically when the host permits token access. If a link connects via Internet ID, approval is still required.

The client tests routes concurrently and waits for a PulseDesk response before selecting one. It retries after a disconnect or a silent socket. The Auto preset adjusts stream settings according to round-trip time. The apps send JPEG frames over the selected WebSocket or WebRTC data channel.

## Access and privacy

Use only with the device owner's permission. Treat Smart Links and QR codes as private credentials. Disable automatic link access to require approval for unknown callers. Rotate the token in Settings to revoke old links. A consumed PIN rotates. A saved Smart Link in the address book is retained locally.

Direct `ws://` traffic is unencrypted. Use it only on a trusted network. A tunnel or TLS relay can see traffic at the termination point. Internet ID uses WebRTC transport encryption. PulseDesk does not independently verify the person behind an ID. A Desk ID alone does not prove who owns the device. Keep unattended access off when unnecessary. Do not expose the raw host port publicly.

## Build

Build on Windows with PowerShell, Python 3 and the .NET Framework x64 C# compiler. Extract the Microsoft.Web.WebView2 NuGet package version 1.0.2903.40 to `_toolchain/webview2`. Install an Eclipse Adoptium JDK under Program Files and place the Android SDK with platform 34 and Build Tools 34.0.0 under `_toolchain/android/sdk`. Run the following from the repository root.

```powershell
.\windows\build.ps1
.\android\build.ps1
```

The APK targets Android 14 with Android 8 as the minimum. A fresh checkout creates a local signing key on the first build. Enter a password when prompted or set `PULSEDESK_SIGNING_PASSWORD` for the build. The build also accepts a Windows user-encrypted PowerShell credential in `android/signing.local.xml`. Keep that file and `android/pulsedesk-release.jks` private. Updates to an installed APK require the same signing key. The EXE has no publisher signature.

See [tests/RESULTS.md](tests/RESULTS.md) for what was actually verified and how to repeat the local checks.
