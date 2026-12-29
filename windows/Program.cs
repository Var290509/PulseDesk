using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace PulseDesk
{
    [ClassInterface(ClassInterfaceType.AutoDual)]
    [ComVisible(true)]
    public class PulseNativeBridge
    {
        private readonly NetworkCore _core;
        private readonly MainForm _form;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        public PulseNativeBridge(NetworkCore core, MainForm form)
        {
            _core = core;
            _form = form;
        }

        public string getDeviceInfo()
        {
            return _core.GetDeviceInfoJson();
        }

        public string saveSettings(string json)
        {
            try
            {
                Dictionary<string, object> d = _json.Deserialize<Dictionary<string, object>>(json);
                if (d != null)
                {
                    AppConfig c = _core.Config;
                    if (d.ContainsKey("alias")) c.alias = Convert.ToString(d["alias"]);
                    if (d.ContainsKey("onlineAccess"))
                    {
                        c.onlineAccess = Convert.ToBoolean(d["onlineAccess"]);
                        _core.SyncRelayConnections();
                    }
                    if (d.ContainsKey("askAccept")) c.askAccept = Convert.ToBoolean(d["askAccept"]);
                    if (d.ContainsKey("allowToken")) c.allowToken = Convert.ToBoolean(d["allowToken"]);
                    if (d.ContainsKey("allowInput")) c.allowInput = Convert.ToBoolean(d["allowInput"]);
                    if (d.ContainsKey("allowFiles")) c.allowFiles = Convert.ToBoolean(d["allowFiles"]);
                    if (d.ContainsKey("unattended")) c.unattended = Convert.ToBoolean(d["unattended"]);
                    if (d.ContainsKey("autoTunnel")) c.autoTunnel = Convert.ToBoolean(d["autoTunnel"]);
                    if (d.ContainsKey("autoStart"))
                    {
                        c.autoStart = Convert.ToBoolean(d["autoStart"]);
                        NativeWin32.SetStartWithWindows(c.autoStart);
                    }
                    if (d.ContainsKey("preset")) c.preset = Convert.ToString(d["preset"]);
                    if (d.ContainsKey("touchMode")) c.touchMode = Convert.ToString(d["touchMode"]);
                    if (d.ContainsKey("hostPort")) c.hostPort = Math.Max(1024, Math.Min(65000, Convert.ToInt32(d["hostPort"])));
                    if (d.ContainsKey("turnUrl")) c.turnUrl = Convert.ToString(d["turnUrl"]);
                    if (d.ContainsKey("newPassword")) _core.SetPassword(Convert.ToString(d["newPassword"]));
                    if (d.ContainsKey("relays"))
                    {
                        List<string> r = new List<string>();
                        System.Collections.IList arr = d["relays"] as System.Collections.IList;
                        if (arr != null)
                        {
                            for (int i = 0; i < arr.Count; i++) r.Add(Convert.ToString(arr[i]));
                        }
                        c.relays = r;
                        _core.SyncRelayConnections();
                    }
                    _core.SaveConfig();
                }
            }
            catch { }
            return _core.GetDeviceInfoJson();
        }

        public void startTunnel() { _core.StartTunnel(); }
        public void stopTunnel() { _core.StopTunnel(); }
        public void installCloudflared() { _core.InstallCloudflaredAndStart(); }

        public string regeneratePin()
        {
            _core.Config.pin = _core.GeneratePin();
            _core.SaveConfig();
            return _json.Serialize(new { pin = _core.Config.pin });
        }

        public string regenerateToken()
        {
            _core.Config.token = _core.GenerateToken();
            _core.SaveConfig();
            return _json.Serialize(new { token = _core.Config.token });
        }

        public string regenerateId()
        {
            _core.Config.id = _core.GenerateDeskId();
            _core.SyncRelayConnections(true);
            _core.SaveConfig();
            return _json.Serialize(new { id = _core.Config.id });
        }

        public void respondIncoming(string sid, bool accepted, string permsJson)
        {
            _core.RespondIncoming(sid, accepted, permsJson);
        }

        public void disconnectIncoming(string sid)
        {
            _core.DisconnectIncoming(sid);
        }

        public string getClipboard() { return NativeWin32.GetClipboardTextSafe(); }
        public void setClipboard(string text) { NativeWin32.SetClipboardTextSafe(text); }
        public void copyText(string text) { NativeWin32.SetClipboardTextSafe(text); }
        public void scanLanNow() { _core.BroadcastDiscoveryNow(); }

        public void saveIncomingFile(string tid, string name, string base64)
        {
            try
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads", "PulseDesk");
                Directory.CreateDirectory(dir);
                string clean = Path.GetFileName(name ?? "file.bin");
                byte[] bytes = Convert.FromBase64String(base64);
                File.WriteAllBytes(Path.Combine(dir, clean), bytes);
            }
            catch { }
        }

        public void saveScreenshot(string dataUrl)
        {
            try
            {
                int idx = dataUrl.IndexOf(',');
                if (idx < 0) return;
                byte[] bytes = Convert.FromBase64String(dataUrl.Substring(idx + 1));
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures), "PulseDesk");
                Directory.CreateDirectory(dir);
                File.WriteAllBytes(Path.Combine(dir, "PulseDesk-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".png"), bytes);
            }
            catch { }
        }

        public void minimizeWindow() { _form.BeginInvoke(new Action(delegate () { _form.WindowState = FormWindowState.Minimized; })); }
        public void closeWindow() { _form.BeginInvoke(new Action(delegate () { _form.Close(); })); }
    }

    public class MainForm : Form
    {
        private readonly NetworkCore _core;
        private readonly WebView2 _webView;
        private readonly NotifyIcon _tray;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private bool _forceExit = false;

        public MainForm(NetworkCore core)
        {
            _core = core;
            Text = "PulseDesk — Remote Desktop";
            Width = 1180;
            Height = 760;
            MinimumSize = new Size(460, 560);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(9, 11, 16);
            Icon = NativeWin32.CreateBrandIcon();

            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            _webView.DefaultBackgroundColor = Color.FromArgb(9, 11, 16);
            Controls.Add(_webView);

            ContextMenu trayMenu = new ContextMenu();
            trayMenu.MenuItems.Add("Open PulseDesk", delegate { ShowFromTray(); });
            trayMenu.MenuItems.Add("Copy Desk ID", delegate { NativeWin32.SetClipboardTextSafe(_core.Config.id); });
            trayMenu.MenuItems.Add("Toggle Global Tunnel", delegate { if (_core.TunnelState == "online") _core.StopTunnel(); else _core.StartTunnel(); });
            trayMenu.MenuItems.Add("-");
            trayMenu.MenuItems.Add("Exit PulseDesk", delegate { _forceExit = true; Close(); });

            _tray = new NotifyIcon();
            _tray.Icon = Icon;
            _tray.Text = "PulseDesk (" + _core.Config.id + ")";
            _tray.ContextMenu = trayMenu;
            _tray.Visible = true;
            _tray.DoubleClick += delegate { ShowFromTray(); };

            _core.UiEmitter = PushEventToJs;
            Load += MainForm_Load;
            FormClosing += MainForm_FormClosing;
        }

        private void ShowFromTray()
        {
            Show();
            WindowState = FormWindowState.Normal;
            Activate();
        }

        private async void MainForm_Load(object sender, EventArgs e)
        {
            try
            {
                string userData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PulseDesk", "webview2");
                Directory.CreateDirectory(userData);
                CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userData);
                await _webView.EnsureCoreWebView2Async(env);

                _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                _webView.CoreWebView2.Settings.AreDevToolsEnabled = true;

                // Allow camera permission for QR code scanner inside WebView2
                _webView.CoreWebView2.PermissionRequested += delegate (object s, CoreWebView2PermissionRequestedEventArgs args)
                {
                    if (args.PermissionKind == CoreWebView2PermissionKind.Camera ||
                        args.PermissionKind == CoreWebView2PermissionKind.ClipboardRead)
                    {
                        args.State = CoreWebView2PermissionState.Allow;
                    }
                };

                string localUi = "http://127.0.0.1:" + _core.ActivePort + "/";
                _webView.CoreWebView2.NavigationStarting += delegate(object src, CoreWebView2NavigationStartingEventArgs nav)
                {
                    nav.Cancel = nav.Uri != localUi;
                };
                _webView.CoreWebView2.AddHostObjectToScript("PulseNativeHost", new PulseNativeBridge(_core, this));
                // Expose synchronous wrapper as window.PulseNative matching Android's @JavascriptInterface API!
                await _webView.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(
                    "window.PulseNative = window.chrome.webview.hostObjects.sync.PulseNativeHost;"
                );

                _webView.CoreWebView2.Navigate(localUi);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "WebView2 Runtime is required to run PulseDesk UI.\n\nDetails: " + ex.Message,
                    "PulseDesk Startup Error",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private void PushEventToJs(string type, object payload)
        {
            if (IsDisposed || !IsHandleCreated) return;
            try
            {
                string tJson = _json.Serialize(type);
                string pJson = _json.Serialize(payload);
                string js = "if (window.__pulseEvent) window.__pulseEvent(" + tJson + ", " + pJson + ");";
                BeginInvoke(new Action(delegate ()
                {
                    try
                    {
                        if (_webView != null && _webView.CoreWebView2 != null)
                        {
                            _webView.CoreWebView2.ExecuteScriptAsync(js);
                            if (type == "incoming_request") ShowFromTray();
                        }
                    }
                    catch { }
                }));
            }
            catch { }
        }

        private void MainForm_FormClosing(object sender, FormClosingEventArgs e)
        {
            if (!_forceExit && e.CloseReason == CloseReason.UserClosing)
            {
                // Minimize to tray only if a session is actively hosted, otherwise exit cleanly
                DialogResult dr = DialogResult.No;
                if (_core.TunnelState == "online")
                {
                    dr = MessageBox.Show("Keep PulseDesk running in the system tray so remote devices can still connect?", "PulseDesk", MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question);
                    if (dr == DialogResult.Cancel) { e.Cancel = true; return; }
                    if (dr == DialogResult.Yes) { e.Cancel = true; Hide(); _tray.ShowBalloonTip(2000, "PulseDesk", "Running in background. Double-click tray icon to open.", ToolTipIcon.Info); return; }
                }
            }
            _tray.Visible = false;
            _tray.Dispose();
            _core.Stop();
        }
    }

    static class Program
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern bool SetDllDirectory(string lpPathName);

        [STAThread]
        static void Main()
        {
            // Extract embedded native WebView2Loader.dll & resolve managed DLLs from inside single EXE!
            PrepareEmbeddedRuntime();
            NativeWin32.SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            NetworkCore core = new NetworkCore();
            core.Start();
            Application.Run(new MainForm(core));
        }

        private static void PrepareEmbeddedRuntime()
        {
            string rtDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PulseDesk", "runtime", "1.0.2903.40");
            try
            {
                Directory.CreateDirectory(rtDir);
                string loaderPath = Path.Combine(rtDir, "WebView2Loader.dll");
                if (!File.Exists(loaderPath))
                {
                    byte[] loaderBytes = ExtractManifest("WebView2Loader.dll");
                    if (loaderBytes != null) File.WriteAllBytes(loaderPath, loaderBytes);
                }
                SetDllDirectory(rtDir);
            }
            catch { }

            AppDomain.CurrentDomain.AssemblyResolve += delegate (object sender, ResolveEventArgs args)
            {
                string shortName = new AssemblyName(args.Name).Name + ".dll";
                byte[] bytes = ExtractManifest(shortName);
                if (bytes != null) return Assembly.Load(bytes);
                return null;
            };
        }

        private static byte[] ExtractManifest(string suffix)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            string[] names = asm.GetManifestResourceNames();
            for (int i = 0; i < names.Length; i++)
            {
                if (names[i].Equals(suffix, StringComparison.OrdinalIgnoreCase) ||
                    names[i].EndsWith("." + suffix, StringComparison.OrdinalIgnoreCase))
                {
                    using (Stream s = asm.GetManifestResourceStream(names[i]))
                    {
                        if (s == null) return null;
                        byte[] b = new byte[s.Length];
                        int pos = 0;
                        while (pos < b.Length)
                        {
                            int n = s.Read(b, pos, b.Length - pos);
                            if (n <= 0) break;
                            pos += n;
                        }
                        return b;
                    }
                }
            }
            return null;
        }
    }
}
