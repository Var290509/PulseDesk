using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace PulseDesk
{
    public class AppConfig
    {
        public string id = "";
        public string alias = "";
        public string token = "";
        public string pin = "";
        public string pwSalt = "";
        public string pwHash = "";
        public bool unattended = false;
        public bool askAccept = true;
        public bool allowToken = true;
        public bool allowInput = true;
        public bool allowFiles = true;
        public bool autoTunnel = false;
        public bool autoStart = false;
        public string preset = "auto";
        public string touchMode = "direct";
        public int hostPort = 47891;
        public bool onlineAccess = true;
        public List<string> relays = new List<string>();
        public string turnUrl = "";
    }

    public class LanPeer
    {
        public string id;
        public string name;
        public string os;
        public string ip;
        public int port;
        public string wsUrl;
        public long lastSeen;
    }

    public class IncomingPerms
    {
        public bool input = true;
        public bool clipboard = true;
        public bool files = true;
        public bool sys = true;
    }

    // Unified transport abstraction (works for BOTH raw TcpListener WS server AND Relay ClientWebSocket!)
    public interface IWsPipe
    {
        bool IsOpen { get; }
        Task SendTextAsync(string text);
        Task SendBinaryAsync(byte[] data);
        Task CloseAsync();
    }

    public class ServerWsPipe : IWsPipe
    {
        private readonly Stream _stream;
        private readonly TcpClient _client;
        private readonly SemaphoreSlim _writeLock = new SemaphoreSlim(1, 1);
        private volatile bool _closed = false;

        public ServerWsPipe(TcpClient client, Stream stream)
        {
            _client = client;
            _stream = stream;
        }

        public bool IsOpen { get { return !_closed && _client.Connected; } }

        public async Task SendTextAsync(string text)
        {
            byte[] payload = Encoding.UTF8.GetBytes(text);
            await SendFrameAsync(0x1, payload);
        }

        public async Task SendBinaryAsync(byte[] data)
        {
            await SendFrameAsync(0x2, data);
        }

        public async Task SendPongAsync(byte[] data)
        {
            await SendFrameAsync(0xA, data ?? new byte[0]);
        }

        private async Task SendFrameAsync(byte opcode, byte[] payload)
        {
            if (_closed) return;
            await _writeLock.WaitAsync();
            try
            {
                if (_closed) return;
                int len = payload.Length;
                byte[] header;
                if (len < 126)
                {
                    header = new byte[2];
                    header[0] = (byte)(0x80 | opcode);
                    header[1] = (byte)len;
                }
                else if (len <= 65535)
                {
                    header = new byte[4];
                    header[0] = (byte)(0x80 | opcode);
                    header[1] = 126;
                    header[2] = (byte)((len >> 8) & 0xFF);
                    header[3] = (byte)(len & 0xFF);
                }
                else
                {
                    header = new byte[10];
                    header[0] = (byte)(0x80 | opcode);
                    header[1] = 127;
                    long l = len;
                    for (int i = 0; i < 8; i++) header[9 - i] = (byte)((l >> (8 * i)) & 0xFF);
                }
                await _stream.WriteAsync(header, 0, header.Length);
                if (len > 0) await _stream.WriteAsync(payload, 0, len);
                await _stream.FlushAsync();
            }
            catch
            {
                _closed = true;
                try { _client.Close(); } catch { }
            }
            finally
            {
                _writeLock.Release();
            }
        }

        public Task CloseAsync()
        {
            if (!_closed)
            {
                _closed = true;
                try { _stream.Close(); } catch { }
                try { _client.Close(); } catch { }
            }
            return Task.FromResult(0);
        }
    }

    public class ClientWsPipe : IWsPipe
    {
        private readonly ClientWebSocket _ws;
        private readonly SemaphoreSlim _writeLock = new SemaphoreSlim(1, 1);

        public ClientWsPipe(ClientWebSocket ws) { _ws = ws; }

        public bool IsOpen { get { return _ws.State == WebSocketState.Open; } }

        public async Task SendTextAsync(string text)
        {
            byte[] data = Encoding.UTF8.GetBytes(text);
            await SendRawAsync(data, WebSocketMessageType.Text);
        }

        public async Task SendBinaryAsync(byte[] data)
        {
            await SendRawAsync(data, WebSocketMessageType.Binary);
        }

        private async Task SendRawAsync(byte[] data, WebSocketMessageType type)
        {
            if (_ws.State != WebSocketState.Open) return;
            await _writeLock.WaitAsync();
            try
            {
                if (_ws.State != WebSocketState.Open) return;
                await _ws.SendAsync(new ArraySegment<byte>(data), type, true, CancellationToken.None);
            }
            catch { _ws.Abort(); }
            finally
            {
                _writeLock.Release();
            }
        }

        public async Task CloseAsync()
        {
            try
            {
                if (_ws.State == WebSocketState.Open)
                    await _ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
            }
            catch { }
            try { _ws.Dispose(); } catch { }
        }
    }

    public class IncomingFileState
    {
        public string tid;
        public string name;
        public string path;
        public FileStream fs;
        public long size;
        public long got;
    }

    public class HostSession
    {
        public string Sid;
        public string RemoteName = "Remote Controller";
        public string RemoteOs = "unknown";
        public string RemoteId = "";
        public string Route = "LAN Direct";
        public IWsPipe Pipe;
        public IncomingPerms Perms = new IncomingPerms();
        public volatile bool Authed = false;
        public volatile bool WaitingApproval = false;
        public volatile bool Closed = false;

        public volatile int ActiveMonitor = 0;
        public volatile int TargetFps = 28;
        public volatile int Quality = 72;
        public double Scale = 0.85;
        public volatile bool ForceFrame = true;
        public long FrameSeq = 0;
        public long LastAckedFrame = 0;
        public long LastFrameHash = 0;
        public long LastFrameSentTicks = 0;
        private readonly HashSet<int> _buttons = new HashSet<int>();
        private int _lastReceived = Environment.TickCount;
        private int _approved;
        private readonly HashSet<ushort> PressedKeys = new HashSet<ushort>();
        public readonly ConcurrentDictionary<string, IncomingFileState> Files = new ConcurrentDictionary<string, IncomingFileState>();

        private readonly NetworkCore _core;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer() { MaxJsonLength = 16 * 1024 * 1024 };

        public HostSession(NetworkCore core, IWsPipe pipe, string defaultRoute)
        {
            _core = core;
            Pipe = pipe;
            Route = defaultRoute;
            Sid = Guid.NewGuid().ToString("N").Substring(0, 12);
        }

        public async Task SendJsonAsync(object obj)
        {
            try { await Pipe.SendTextAsync(_json.Serialize(obj)); } catch { }
        }

        public async Task OnMessageAsync(bool isBinary, byte[] data)
        {
            if (Closed) return;
            Interlocked.Exchange(ref _lastReceived, Environment.TickCount);
            if (isBinary)
            {
                HandleBinary(data);
                return;
            }
            string text = Encoding.UTF8.GetString(data);
            Dictionary<string, object> msg;
            try { msg = _json.Deserialize<Dictionary<string, object>>(text); }
            catch { return; }
            if (msg == null || !msg.ContainsKey("t")) return;

            string t = Convert.ToString(msg["t"]);
            if (!Authed && t != "hello" && t != "ping" && t != "bye" && t != "relay_closed") return;
            switch (t)
            {
                case "hello":
                    if (!Authed && !WaitingApproval) await HandleHelloAsync(msg);
                    break;
                case "ping":
                    await SendJsonAsync(new Dictionary<string, object> { { "t", "pong" }, { "id", _core.Config.id }, { "ts", GetObj(msg, "ts") } });
                    break;
                case "ack":
                    long fid = GetLong(msg, "fid");
                    if (fid <= Interlocked.Read(ref FrameSeq) && fid > LastAckedFrame) Interlocked.Exchange(ref LastAckedFrame, fid);
                    break;
                case "req_frame":
                    ForceFrame = true;
                    break;
                case "cfg":
                    if (msg.ContainsKey("fps")) TargetFps = Math.Max(4, Math.Min(60, (int)GetLong(msg, "fps")));
                    if (msg.ContainsKey("q")) Quality = Math.Max(22, Math.Min(95, (int)GetLong(msg, "q")));
                    if (msg.ContainsKey("scale")) Scale = Math.Max(0.35, Math.Min(1.0, GetDouble(msg, "scale")));
                    if (msg.ContainsKey("mon")) ActiveMonitor = (int)GetLong(msg, "mon");
                    ForceFrame = true;
                    break;
                case "mon":
                    ActiveMonitor = (int)GetLong(msg, "index");
                    ForceFrame = true;
                    break;
                case "release_input":
                    ReleaseInput();
                    break;
                case "mouse":
                    if (Authed && Perms.input)
                    {
                        lock (PressedKeys)
                        {
                            if (Closed) return;
                            int button = (int)GetLong(msg, "b");
                            if (button < 0 || button > 2) return;
                            string action = GetStr(msg, "e");
                            if (action == "down") _buttons.Add(button);
                            if (action == "up") _buttons.Remove(button);
                            if (action != "move") ForceFrame = true;
                            NativeWin32.InjectMouse(ActiveMonitor, action, GetDouble(msg, "x"), GetDouble(msg, "y"),
                                button, (int)GetLong(msg, "dx"), (int)GetLong(msg, "dy"));
                        }
                    }
                    break;
                case "key":
                    if (Authed && Perms.input)
                    {
                        string ev = GetStr(msg, "e");
                        ushort vk = NativeWin32.MapJsKeyToVk(GetStr(msg, "code"), GetStr(msg, "key"), (int)GetLong(msg, "vk"));
                        if (vk != 0)
                        {
                            bool down = (ev == "down");
                            lock (PressedKeys)
                            {
                                if (Closed) return;
                                if (down) PressedKeys.Add(vk); else PressedKeys.Remove(vk);
                                NativeWin32.SendVk(vk, down);
                                ForceFrame = true;
                            }
                        }
                    }
                    break;
                case "text":
                    if (Authed && Perms.input)
                    {
                        NativeWin32.SendUnicodeText(GetStr(msg, "s"));
                        ForceFrame = true;
                    }
                    break;
                case "hotkey":
                    if (Authed && Perms.input)
                    {
                        NativeWin32.ExecuteHotkey(GetStr(msg, "name"));
                    }
                    break;
                case "clip":
                    if (Authed && Perms.clipboard)
                    {
                        NativeWin32.SetClipboardTextSafe(GetStr(msg, "s"));
                    }
                    break;
                case "req_clip":
                    if (Authed && Perms.clipboard)
                    {
                        await SendJsonAsync(new Dictionary<string, object> { { "t", "clip" }, { "s", NativeWin32.GetClipboardTextSafe() } });
                    }
                    break;
                case "chat":
                    if (Authed)
                    {
                        _core.EmitUiEvent("toast", new { msg = RemoteName + ": " + GetStr(msg, "s"), kind = "" });
                    }
                    break;
                case "file_start":
                    if (Authed && Perms.files) StartIncomingFile(msg);
                    break;
                case "file_end":
                    if (Authed && Perms.files) FinishIncomingFile(GetStr(msg, "tid"));
                    break;
                case "relay_closed":
                case "bye":
                    Close();
                    break;
            }
        }

        private async Task HandleHelloAsync(Dictionary<string, object> msg)
        {
            RemoteName = string.IsNullOrEmpty(GetStr(msg, "fromName")) ? "Remote Controller" : GetStr(msg, "fromName");
            RemoteOs = string.IsNullOrEmpty(GetStr(msg, "fromOs")) ? "unknown" : GetStr(msg, "fromOs");
            RemoteId = GetStr(msg, "fromId");
            string r = GetStr(msg, "route");
            if (!string.IsNullOrEmpty(r) && Route == "Direct") Route = r;

            string tok = GetStr(msg, "token");
            string pin = GetStr(msg, "pin");
            string pw = GetStr(msg, "password");

            AppConfig cfg = _core.Config;
            bool ok = false;

            // Internet ID requests always need a decision on the host.
            bool attended = Route == "Internet ID";
            if (!attended && cfg.allowToken && !string.IsNullOrEmpty(tok) && !string.IsNullOrEmpty(cfg.token) && FixedEquals(tok, cfg.token))
                ok = true;
            else if (!attended && _core.ConsumePin(pin))
                ok = true;
            else if (!attended && cfg.unattended && !string.IsNullOrEmpty(pw) && _core.VerifyPassword(pw))
                ok = true;

            if (ok)
            {
                Perms = new IncomingPerms
                {
                    input = cfg.allowInput,
                    clipboard = cfg.allowFiles,
                    files = cfg.allowFiles,
                    sys = cfg.allowInput
                };
                await ApproveAsync(Perms);
                return;
            }

            // If wrong password supplied directly, prompt again
            if (!attended && !string.IsNullOrEmpty(pw) && string.IsNullOrEmpty(pin) == false)
            {
                await SendJsonAsync(new Dictionary<string, object> { { "t", "auth_need_pw" }, { "hostName", cfg.alias } });
                return;
            }

            if (attended || cfg.askAccept)
            {
                WaitingApproval = true;
                await SendJsonAsync(new Dictionary<string, object> { { "t", "auth_pending" } });
                _core.RegisterPending(this);
                _core.EmitUiEvent("incoming_request", new
                {
                    sid = Sid,
                    fromId = RemoteId,
                    name = RemoteName,
                    os = RemoteOs,
                    route = Route
                });
            }
            else if (cfg.unattended)
            {
                await SendJsonAsync(new Dictionary<string, object> { { "t", "auth_need_pw" }, { "hostName", cfg.alias } });
            }
            else
            {
                await SendJsonAsync(new Dictionary<string, object> { { "t", "auth_deny" }, { "reason", "Host is not accepting unattended connections." } });
                Close();
            }
        }

        public async Task ApproveAsync(IncomingPerms perms)
        {
            if (Closed || Interlocked.Exchange(ref _approved, 1) != 0) return;
            Perms = perms ?? new IncomingPerms();
            Perms.input &= _core.Config.allowInput;
            Perms.sys &= Perms.input;
            Perms.files &= _core.Config.allowFiles;
            Perms.clipboard &= _core.Config.allowFiles;
            Authed = true;
            WaitingApproval = false;
            ForceFrame = true;

            List<MonitorInfoItem> mons = NativeWin32.GetMonitors();
            List<object> monJson = new List<object>();
            for (int i = 0; i < mons.Count; i++)
            {
                monJson.Add(new Dictionary<string, object>
                {
                    { "index", mons[i].index },
                    { "name", mons[i].name },
                    { "w", mons[i].w },
                    { "h", mons[i].h },
                    { "primary", mons[i].primary }
                });
            }

            await SendJsonAsync(new Dictionary<string, object>
            {
                { "t", "auth_ok" },
                { "sid", Sid },
                { "host", new Dictionary<string, object>
                    {
                        { "id", _core.Config.id },
                        { "name", _core.Config.alias },
                        { "os", "windows" },
                        { "w", mons[0].w },
                        { "h", mons[0].h },
                        { "monitors", monJson },
                        { "perms", new Dictionary<string, object>
                            {
                                { "input", Perms.input },
                                { "clipboard", Perms.clipboard },
                                { "files", Perms.files },
                                { "sys", Perms.sys }
                            }
                        }
                    }
                }
            });

            _core.NotifyClientsChanged();
            StartStreamLoop();
        }

        public async Task RejectAsync(string reason)
        {
            WaitingApproval = false;
            await SendJsonAsync(new Dictionary<string, object> { { "t", "auth_deny" }, { "reason", reason ?? "Declined by host user." } });
            Close();
        }

        private void StartStreamLoop()
        {
            Task.Run(async delegate ()
            {
                while (!Closed && Authed && Pipe.IsOpen)
                {
                    int loopStart = Environment.TickCount;
                    if (unchecked(loopStart - Volatile.Read(ref _lastReceived)) > 30000)
                    {
                        Close();
                        return;
                    }
                    try
                    {
                        long inFlight = Interlocked.Read(ref FrameSeq) - Interlocked.Read(ref LastAckedFrame);
                        bool staleAck = unchecked(loopStart - (int)Interlocked.Read(ref LastFrameSentTicks)) > 1500;
                        if (inFlight >= 2 && !staleAck)
                        {
                            await Task.Delay(12);
                            continue;
                        }

                        int srcW, srcH, encW, encH;
                        bool force = ForceFrame || (staleAck && inFlight > 0) || unchecked(loopStart - (int)Interlocked.Read(ref LastFrameSentTicks)) > 8000;
                        ForceFrame = false;
                        byte[] jpeg = NativeWin32.CaptureMonitorJpeg(ActiveMonitor, Scale, Quality, ref LastFrameHash, force, out srcW, out srcH, out encW, out encH);
                        if (jpeg != null && jpeg.Length > 0)
                        {
                            long fid = Interlocked.Increment(ref FrameSeq);
                            byte[] pkt = new byte[18 + jpeg.Length];
                            pkt[0] = 0x01;
                            WriteUInt32BE(pkt, 1, (uint)fid);
                            WriteUInt16BE(pkt, 5, (ushort)ActiveMonitor);
                            WriteUInt16BE(pkt, 7, (ushort)srcW);
                            WriteUInt16BE(pkt, 9, (ushort)srcH);
                            WriteUInt16BE(pkt, 11, (ushort)encW);
                            WriteUInt16BE(pkt, 13, (ushort)encH);
                            WriteUInt16BE(pkt, 15, (ushort)Quality);
                            pkt[17] = 1;
                            Buffer.BlockCopy(jpeg, 0, pkt, 18, jpeg.Length);
                            Interlocked.Exchange(ref LastFrameSentTicks, Environment.TickCount);
                            await Pipe.SendBinaryAsync(pkt);
                        }
                    }
                    catch { }

                    int interval = Math.Max(16, 1000 / Math.Max(4, TargetFps));
                    int elapsed = (int)(Environment.TickCount - loopStart);
                    int wait = interval - elapsed;
                    if (wait > 2) await Task.Delay(wait);
                }
            });
        }

        private void StartIncomingFile(Dictionary<string, object> msg)
        {
            string tid = GetStr(msg, "tid");
            string name = SanitizeFileName(GetStr(msg, "name"));
            if (string.IsNullOrEmpty(tid) || string.IsNullOrEmpty(name)) return;
            try
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads", "PulseDesk");
                Directory.CreateDirectory(dir);
                string target = Path.Combine(dir, name);
                if (File.Exists(target))
                {
                    target = Path.Combine(dir, Path.GetFileNameWithoutExtension(name) + "-" + DateTime.Now.ToString("HHmmss") + Path.GetExtension(name));
                }
                IncomingFileState st = new IncomingFileState
                {
                    tid = tid,
                    name = Path.GetFileName(target),
                    path = target,
                    size = GetLong(msg, "size"),
                    fs = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None)
                };
                Files[tid] = st;
            }
            catch { }
        }

        private void HandleBinary(byte[] data)
        {
            if (data == null || data.Length < 3 || !Authed || !Perms.files) return;
            if (data[0] != 0x02) return;
            int tidLen = data[1];
            if (data.Length < 2 + tidLen) return;
            string tid = Encoding.UTF8.GetString(data, 2, tidLen);
            IncomingFileState st;
            if (Files.TryGetValue(tid, out st) && st.fs != null)
            {
                try
                {
                    int off = 2 + tidLen;
                    st.fs.Write(data, off, data.Length - off);
                    st.got += (data.Length - off);
                }
                catch { }
            }
        }

        private void FinishIncomingFile(string tid)
        {
            IncomingFileState st;
            if (Files.TryRemove(tid, out st))
            {
                try { if (st.fs != null) { st.fs.Flush(); st.fs.Close(); } } catch { }
                _core.EmitUiEvent("toast", new { msg = "File received: " + st.name + " (Downloads\\PulseDesk)", kind = "ok" });
            }
        }

        private void ReleaseInput()
        {
            lock (PressedKeys)
            {
                foreach (ushort vk in PressedKeys) NativeWin32.SendVk(vk, false);
                PressedKeys.Clear();
                foreach (int button in _buttons) NativeWin32.ReleaseMouseButton(button);
                _buttons.Clear();
            }
        }

        public void Close()
        {
            lock (PressedKeys)
            {
                if (Closed) return;
                Closed = true;
                Authed = false;
                ReleaseInput();
            }
            foreach (KeyValuePair<string, IncomingFileState> kv in Files)
            {
                try { if (kv.Value.fs != null) kv.Value.fs.Close(); } catch { }
            }
            Files.Clear();
            try { Pipe.CloseAsync(); } catch { }
            _core.RemoveSession(this);
        }

        private static string SanitizeFileName(string name)
        {
            name = Path.GetFileName(name ?? "file.bin");
            char[] inv = Path.GetInvalidFileNameChars();
            for (int i = 0; i < inv.Length; i++) name = name.Replace(inv[i], '_');
            return name;
        }

        private static void WriteUInt32BE(byte[] b, int o, uint v)
        {
            b[o] = (byte)((v >> 24) & 0xFF);
            b[o + 1] = (byte)((v >> 16) & 0xFF);
            b[o + 2] = (byte)((v >> 8) & 0xFF);
            b[o + 3] = (byte)(v & 0xFF);
        }

        private static void WriteUInt16BE(byte[] b, int o, ushort v)
        {
            b[o] = (byte)((v >> 8) & 0xFF);
            b[o + 1] = (byte)(v & 0xFF);
        }

        private static bool FixedEquals(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= (a[i] ^ b[i]);
            return diff == 0;
        }

        private static object GetObj(Dictionary<string, object> d, string k)
        {
            object v; return d.TryGetValue(k, out v) ? v : null;
        }
        private static string GetStr(Dictionary<string, object> d, string k)
        {
            object v = GetObj(d, k); return v == null ? "" : Convert.ToString(v);
        }
        private static long GetLong(Dictionary<string, object> d, string k)
        {
            object v = GetObj(d, k);
            if (v == null) return 0;
            try { return Convert.ToInt64(v); } catch { return 0; }
        }
        private static double GetDouble(Dictionary<string, object> d, string k)
        {
            object v = GetObj(d, k);
            if (v == null) return 0.0;
            try { return Convert.ToDouble(v); } catch { return 0.0; }
        }
    }

    public class NetworkCore
    {
        public AppConfig Config = new AppConfig();
        public Action<string, object> UiEmitter;

        public string TunnelState = "off";
        public string TunnelUrl = "";
        public int ActivePort = 47891;

        private readonly string _configPath;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private TcpListener _listener;
        private UdpClient _udp;
        private Process _cfProc;
        private volatile bool _running = false;
        private CancellationTokenSource _cts = new CancellationTokenSource();

        private readonly ConcurrentDictionary<string, HostSession> _sessions = new ConcurrentDictionary<string, HostSession>();
        private readonly ConcurrentDictionary<string, HostSession> _pending = new ConcurrentDictionary<string, HostSession>();
        private readonly ConcurrentDictionary<string, LanPeer> _lanPeers = new ConcurrentDictionary<string, LanPeer>();
        private readonly ConcurrentDictionary<string, bool> _activeRelayLoops = new ConcurrentDictionary<string, bool>();

        private readonly ConcurrentDictionary<string, ClientWebSocket> _relaySockets = new ConcurrentDictionary<string, ClientWebSocket>();
        private const int DISCOVERY_PORT = 47890;

        private readonly IPAddress _bindAddress;
        public NetworkCore() : this(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "PulseDesk"), IPAddress.Any) {}

        internal NetworkCore(string appDir, IPAddress bindAddress)
        {
            _bindAddress = bindAddress;
            // Enable TLS 1.2 + TLS 1.3
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12 | (SecurityProtocolType)12288;
            Directory.CreateDirectory(appDir);
            _configPath = Path.Combine(appDir, "config.json");
            LoadConfig();
        }

        public void LoadConfig()
        {
            try
            {
                if (File.Exists(_configPath))
                {
                    string txt = File.ReadAllText(_configPath, Encoding.UTF8);
                    AppConfig loaded = _json.Deserialize<AppConfig>(txt);
                    if (loaded != null) Config = loaded;
                }
            }
            catch { }

            bool dirty = false;
            if (string.IsNullOrEmpty(Config.id) || Config.id.Length < 9) { Config.id = GenerateDeskId(); dirty = true; }
            if (string.IsNullOrEmpty(Config.alias)) { Config.alias = Environment.MachineName; dirty = true; }
            if (string.IsNullOrEmpty(Config.token)) { Config.token = GenerateToken(); dirty = true; }
            if (string.IsNullOrEmpty(Config.pin)) { Config.pin = GeneratePin(); dirty = true; }
            if (Config.relays == null) { Config.relays = new List<string>(); dirty = true; }
            if (Config.hostPort < 1024 || Config.hostPort > 65000) { Config.hostPort = 47891; dirty = true; }
            if (dirty) SaveConfig();
        }

        public void SaveConfig()
        {
            try { File.WriteAllText(_configPath, _json.Serialize(Config), Encoding.UTF8); } catch { }
        }

        public void SetPassword(string pw)
        {
            byte[] saltBytes = new byte[16];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(saltBytes);
            Config.pwSalt = Convert.ToBase64String(saltBytes);
            Config.pwHash = HashPassword(Config.pwSalt, pw);
            Config.unattended = true;
            SaveConfig();
        }

        public bool VerifyPassword(string pw)
        {
            if (string.IsNullOrEmpty(Config.pwSalt) || string.IsNullOrEmpty(Config.pwHash)) return false;
            return HashPassword(Config.pwSalt, pw) == Config.pwHash;
        }

        private static string HashPassword(string salt, string pw)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(salt + ":" + pw));
                return Convert.ToBase64String(bytes);
            }
        }

        public string GenerateDeskId()
        {
            byte[] b = new byte[4];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(b);
            uint n = (BitConverter.ToUInt32(b, 0) % 899999999u) + 100000000u;
            return n.ToString();
        }

        internal bool ConsumePin(string value)
        {
            if (string.IsNullOrEmpty(value)) return false;
            lock (Config)
            {
                if (Config.pin != value.Trim()) return false;
                Config.pin = GeneratePin();
                SaveConfig();
            }
            EmitUiEvent("device_info", _json.DeserializeObject(GetDeviceInfoJson()));
            return true;
        }

        public string GeneratePin()
        {
            byte[] b = new byte[4];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(b);
            uint n = (BitConverter.ToUInt32(b, 0) % 899999u) + 100000u;
            return n.ToString();
        }

        public string GenerateToken()
        {
            byte[] b = new byte[18];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(b);
            return Convert.ToBase64String(b).Replace("+", "-").Replace("/", "_").TrimEnd('=');
        }

        public List<string> GetLanIps()
        {
            List<string> ips = new List<string>();
            try
            {
                NetworkInterface[] nics = NetworkInterface.GetAllNetworkInterfaces();
                for (int i = 0; i < nics.Length; i++)
                {
                    NetworkInterface nic = nics[i];
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    IPInterfaceProperties props = nic.GetIPProperties();
                    foreach (UnicastIPAddressInformation ua in props.UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(ua.Address))
                        {
                            string s = ua.Address.ToString();
                            if (!s.StartsWith("169.254.") && !ips.Contains(s)) ips.Add(s);
                        }
                    }
                }
            }
            catch { }
            return ips;
        }

        public string GetDeviceInfoJson()
        {
            Dictionary<string, object> d = new Dictionary<string, object>
            {
                { "id", Config.id },
                { "name", Config.alias },
                { "os", "windows" },
                { "version", "1.2.0" },
                { "lanIps", GetLanIps() },
                { "hostPort", ActivePort },
                { "pin", Config.pin },
                { "token", Config.token },
                { "tunnelState", TunnelState },
                { "tunnelUrl", TunnelUrl },
                { "cfAvailable", FindCloudflaredPath() != null },
                { "relays", Config.relays },
                { "turnUrl", Config.turnUrl },
                { "settings", new Dictionary<string, object>
                    {
                        { "onlineAccess", Config.onlineAccess },
                        { "askAccept", Config.askAccept },
                        { "allowToken", Config.allowToken },
                        { "allowInput", Config.allowInput },
                        { "allowFiles", Config.allowFiles },
                        { "unattended", Config.unattended },
                        { "autoTunnel", Config.autoTunnel },
                        { "autoStart", Config.autoStart },
                        { "preset", Config.preset },
                        { "touchMode", Config.touchMode },
                        { "hostPort", Config.hostPort }
                    }
                }
            };
            return _json.Serialize(d);
        }

        public void EmitUiEvent(string type, object payload)
        {
            if (UiEmitter != null) UiEmitter(type, payload);
        }

        public void Start()
        {
            if (_running) return;
            _running = true;
            _cts = new CancellationTokenSource();

            StartHttpWsServer();
            if (!IPAddress.IsLoopback(_bindAddress)) StartLanDiscovery();
            SyncRelayConnections();

            NetworkChange.NetworkAddressChanged += OnNetworkChanged;

            if (Config.autoTunnel)
            {
                Task.Run(delegate () { Thread.Sleep(800); StartTunnel(); });
            }
        }

        public void Stop()
        {
            _running = false;
            try { NetworkChange.NetworkAddressChanged -= OnNetworkChanged; } catch { }
            try { _cts.Cancel(); } catch { }
            StopTunnel();
            try { if (_listener != null) _listener.Stop(); } catch { }
            try { if (_udp != null) _udp.Close(); } catch { }
            foreach (KeyValuePair<string, HostSession> kv in _sessions) kv.Value.Close();
            _sessions.Clear();
            _pending.Clear();
        }

        private void OnNetworkChanged(object sender, EventArgs e)
        {
            SyncRelayConnections(true);
            EmitUiEvent("network_changed", new { ts = DateTime.UtcNow.Ticks });
            EmitUiEvent("device_info", _json.DeserializeObject(GetDeviceInfoJson()));
            BroadcastDiscoveryNow();
        }

        // ==================== EMBEDDED HTTP + RFC-6455 WS SERVER ====================
        private void StartHttpWsServer()
        {
            int[] tryPorts = new int[] { Config.hostPort, 47892, 47893, 0 };
            for (int i = 0; i < tryPorts.Length; i++)
            {
                try
                {
                    TcpListener l = new TcpListener(_bindAddress, tryPorts[i]);
                    l.Start(64);
                    _listener = l;
                    ActivePort = ((IPEndPoint)l.LocalEndpoint).Port;
                    break;
                }
                catch { }
            }
            if (_listener == null) throw new IOException("Unable to open a local PulseDesk port.");

            Task.Run(async delegate ()
            {
                while (_running)
                {
                    bool needDelay = false;
                    try
                    {
                        TcpClient c = await _listener.AcceptTcpClientAsync();
                        c.NoDelay = true;
                        Task.Run(delegate () { return HandleTcpClientAsync(c); });
                    }
                    catch
                    {
                        if (!_running) break;
                        needDelay = true;
                    }
                    if (needDelay) await Task.Delay(50);
                }
            });
        }

        private async Task HandleTcpClientAsync(TcpClient client)
        {
            try
            {
                NetworkStream stream = client.GetStream();
                byte[] buf = new byte[8192];
                int read = 0;
                while (read < buf.Length)
                {
                    int n = await stream.ReadAsync(buf, read, buf.Length - read);
                    if (n <= 0) { client.Close(); return; }
                    read += n;
                    string s = Encoding.ASCII.GetString(buf, 0, read);
                    if (s.Contains("\r\n\r\n")) break;
                }
                string headerText = Encoding.ASCII.GetString(buf, 0, read);
                string[] lines = headerText.Split(new string[] { "\r\n" }, StringSplitOptions.None);
                if (lines.Length == 0) { client.Close(); return; }
                string[] reqParts = lines[0].Split(' ');
                string path = reqParts.Length >= 2 ? reqParts[1].Split('?')[0] : "/";

                Dictionary<string, string> headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 1; i < lines.Length; i++)
                {
                    int colon = lines[i].IndexOf(':');
                    if (colon > 0) headers[lines[i].Substring(0, colon).Trim()] = lines[i].Substring(colon + 1).Trim();
                }

                string upgrade;
                if (headers.TryGetValue("Upgrade", out upgrade) && upgrade.Equals("websocket", StringComparison.OrdinalIgnoreCase))
                {
                    string wsKey;
                    if (!headers.TryGetValue("Sec-WebSocket-Key", out wsKey)) { client.Close(); return; }
                    string accept = ComputeWsAccept(wsKey);
                    string resp =
                        "HTTP/1.1 101 Switching Protocols\r\n" +
                        "Upgrade: websocket\r\n" +
                        "Connection: Upgrade\r\n" +
                        "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                    byte[] respBytes = Encoding.ASCII.GetBytes(resp);
                    await stream.WriteAsync(respBytes, 0, respBytes.Length);
                    await stream.FlushAsync();

                    string hostHdr = headers.ContainsKey("Host") ? headers["Host"] : "";
                    string routeLabel = hostHdr.ToLowerInvariant().Contains("trycloudflare.com") ? "Edge Tunnel" : "LAN Direct";
                    if (path == "/attended")
                    {
                        if (!Config.onlineAccess || !IPAddress.IsLoopback(((IPEndPoint)client.Client.RemoteEndPoint).Address))
                        {
                            client.Close();
                            return;
                        }
                        routeLabel = "Internet ID";
                    }
                    ServerWsPipe pipe = new ServerWsPipe(client, stream);
                    HostSession session = new HostSession(this, pipe, routeLabel);
                    _sessions[session.Sid] = session;

                    try { await PumpServerWsAsync(stream, pipe, session); }
                    finally { session.Close(); }
                    return;
                }

                // Serve embedded UI files or /health
                await ServeHttpAsync(stream, path);
                client.Close();
            }
            catch
            {
                try { client.Close(); } catch { }
            }
        }

        private async Task ServeHttpAsync(NetworkStream stream, string path)
        {
            if (path == "/favicon.ico")
            {
                await WriteHttpResponseAsync(stream, "204 No Content", "image/x-icon", new byte[0]);
                return;
            }
            if (path == "/health")
            {
                byte[] hb = Encoding.UTF8.GetBytes("{\"ok\":true,\"app\":\"PulseDesk\",\"os\":\"windows\",\"id\":\"" + Config.id + "\"}");
                await WriteHttpResponseAsync(stream, "200 OK", "application/json", hb);
                return;
            }
            if (path == "/" || string.IsNullOrEmpty(path)) path = "/index.html";
            string resName = "ui." + path.TrimStart('/').Replace('/', '.');
            byte[] data = LoadEmbeddedResource(resName);
            if (data == null)
            {
                byte[] nf = Encoding.UTF8.GetBytes("Not found");
                await WriteHttpResponseAsync(stream, "404 Not Found", "text/plain", nf);
                return;
            }
            string mime = "application/octet-stream";
            if (path.EndsWith(".html")) mime = "text/html; charset=utf-8";
            else if (path.EndsWith(".css")) mime = "text/css; charset=utf-8";
            else if (path.EndsWith(".js")) mime = "application/javascript; charset=utf-8";
            else if (path.EndsWith(".svg")) mime = "image/svg+xml";
            else if (path.EndsWith(".png")) mime = "image/png";
            await WriteHttpResponseAsync(stream, "200 OK", mime, data);
        }

        private static async Task WriteHttpResponseAsync(NetworkStream stream, string status, string mime, byte[] body)
        {
            string h = "HTTP/1.1 " + status + "\r\nContent-Type: " + mime + "\r\nContent-Length: " + body.Length +
                       "\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n";
            byte[] hb = Encoding.ASCII.GetBytes(h);
            await stream.WriteAsync(hb, 0, hb.Length);
            await stream.WriteAsync(body, 0, body.Length);
            await stream.FlushAsync();
        }

        public static byte[] LoadEmbeddedResource(string exactOrSuffix)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            string[] names = asm.GetManifestResourceNames();
            for (int i = 0; i < names.Length; i++)
            {
                if (names[i].Equals(exactOrSuffix, StringComparison.OrdinalIgnoreCase) ||
                    names[i].EndsWith("." + exactOrSuffix, StringComparison.OrdinalIgnoreCase))
                {
                    using (Stream s = asm.GetManifestResourceStream(names[i]))
                    {
                        if (s == null) return null;
                        byte[] buf = new byte[s.Length];
                        int pos = 0;
                        while (pos < buf.Length)
                        {
                            int n = s.Read(buf, pos, buf.Length - pos);
                            if (n <= 0) break;
                            pos += n;
                        }
                        return buf;
                    }
                }
            }
            return null;
        }

        private static string ComputeWsAccept(string key)
        {
            using (SHA1 sha = SHA1.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"));
                return Convert.ToBase64String(hash);
            }
        }

        private static async Task<bool> ReadExactAsync(Stream s, byte[] buf, int offset, int count)
        {
            int got = 0;
            while (got < count)
            {
                int n = await s.ReadAsync(buf, offset + got, count - got);
                if (n <= 0) return false;
                got += n;
            }
            return true;
        }

        private async Task PumpServerWsAsync(NetworkStream stream, ServerWsPipe pipe, HostSession session)
        {
            byte[] hdr = new byte[2];
            byte[] mask = new byte[4];
            MemoryStream frag = null;
            int fragOpcode = 0;

            while (_running && pipe.IsOpen && !session.Closed)
            {
                if (!await ReadExactAsync(stream, hdr, 0, 2)) break;
                bool fin = (hdr[0] & 0x80) != 0;
                int opcode = hdr[0] & 0x0F;
                bool masked = (hdr[1] & 0x80) != 0;
                long len = hdr[1] & 0x7F;

                if (len == 126)
                {
                    byte[] ex = new byte[2];
                    if (!await ReadExactAsync(stream, ex, 0, 2)) break;
                    len = (ex[0] << 8) | ex[1];
                }
                else if (len == 127)
                {
                    byte[] ex = new byte[8];
                    if (!await ReadExactAsync(stream, ex, 0, 8)) break;
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | ex[i];
                }
                if (len < 0 || len > 16 * 1024 * 1024) break;
                if (masked && !await ReadExactAsync(stream, mask, 0, 4)) break;

                byte[] payload = new byte[len];
                if (len > 0 && !await ReadExactAsync(stream, payload, 0, (int)len)) break;
                if (masked)
                {
                    for (int i = 0; i < payload.Length; i++) payload[i] ^= mask[i & 3];
                }

                if (opcode == 0x8) break; // Close
                if (opcode == 0x9) { await pipe.SendPongAsync(payload); continue; } // Ping
                if (opcode == 0xA) continue; // Pong

                if (opcode == 0x0)
                {
                    if (frag != null)
                    {
                        if (frag.Length + payload.Length > 16 * 1024 * 1024) break;
                        frag.Write(payload, 0, payload.Length);
                        if (fin)
                        {
                            byte[] full = frag.ToArray();
                            frag.Dispose(); frag = null;
                            await session.OnMessageAsync(fragOpcode == 0x2, full);
                        }
                    }
                }
                else if (!fin)
                {
                    fragOpcode = opcode;
                    frag = new MemoryStream();
                    frag.Write(payload, 0, payload.Length);
                }
                else
                {
                    await session.OnMessageAsync(opcode == 0x2, payload);
                }
            }
            if (frag != null) frag.Dispose();
        }

        // ==================== LAN UDP DISCOVERY ====================
        private void StartLanDiscovery()
        {
            try
            {
                _udp = new UdpClient();
                _udp.Client.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);
                _udp.EnableBroadcast = true;
                _udp.Client.Bind(new IPEndPoint(IPAddress.Any, DISCOVERY_PORT));
            }
            catch { return; }

            Task.Run(async delegate ()
            {
                while (_running)
                {
                    try
                    {
                        UdpReceiveResult r = await _udp.ReceiveAsync();
                        string s = Encoding.UTF8.GetString(r.Buffer);
                        Dictionary<string, object> msg = _json.Deserialize<Dictionary<string, object>>(s);
                        if (msg == null || !msg.ContainsKey("t") || Convert.ToString(msg["t"]) != "pd_beacon") continue;
                        string id = Convert.ToString(msg["id"]);
                        if (string.IsNullOrEmpty(id) || id == Config.id) continue;
                        string ip = r.RemoteEndPoint.Address.ToString();
                        int port = msg.ContainsKey("port") ? Convert.ToInt32(msg["port"]) : 47891;
                        _lanPeers[id] = new LanPeer
                        {
                            id = id,
                            name = msg.ContainsKey("name") ? Convert.ToString(msg["name"]) : "Device",
                            os = msg.ContainsKey("os") ? Convert.ToString(msg["os"]) : "unknown",
                            ip = ip,
                            port = port,
                            wsUrl = "ws://" + ip + ":" + port + "/ws",
                            lastSeen = DateTime.UtcNow.Ticks
                        };
                        PushLanPeers();
                    }
                    catch
                    {
                        if (!_running) break;
                    }
                }
            });

            Task.Run(async delegate ()
            {
                while (_running)
                {
                    BroadcastDiscoveryNow();
                    PruneLanPeers();
                    await Task.Delay(2600);
                }
            });
        }

        public void BroadcastDiscoveryNow()
        {
            if (_udp == null) return;
            try
            {
                string payload = _json.Serialize(new Dictionary<string, object>
                {
                    { "t", "pd_beacon" },
                    { "id", Config.id },
                    { "name", Config.alias },
                    { "os", "windows" },
                    { "port", ActivePort }
                });
                byte[] bytes = Encoding.UTF8.GetBytes(payload);
                _udp.Send(bytes, bytes.Length, new IPEndPoint(IPAddress.Broadcast, DISCOVERY_PORT));
            }
            catch { }
        }

        private void PruneLanPeers()
        {
            long cutoff = DateTime.UtcNow.AddSeconds(-10).Ticks;
            bool changed = false;
            foreach (KeyValuePair<string, LanPeer> kv in _lanPeers)
            {
                if (kv.Value.lastSeen < cutoff)
                {
                    LanPeer removed;
                    if (_lanPeers.TryRemove(kv.Key, out removed)) changed = true;
                }
            }
            if (changed) PushLanPeers();
        }

        private void PushLanPeers()
        {
            List<object> list = new List<object>();
            foreach (KeyValuePair<string, LanPeer> kv in _lanPeers)
            {
                list.Add(new
                {
                    id = kv.Value.id,
                    name = kv.Value.name,
                    os = kv.Value.os,
                    ip = kv.Value.ip,
                    port = kv.Value.port,
                    wsUrl = kv.Value.wsUrl
                });
            }
            EmitUiEvent("lan_devices", list);
        }

        // ==================== CLOUDFLARE QUICK TUNNEL ====================
        public static string FindCloudflaredPath()
        {
            string exeDir = Path.GetDirectoryName(System.Windows.Forms.Application.ExecutablePath);
            string localBin = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PulseDesk", "bin", "cloudflared.exe");
            string[] candidates = new string[]
            {
                Path.Combine(exeDir, "cloudflared.exe"),
                localBin,
                @"C:\Program Files (x86)\cloudflared\cloudflared.exe",
                @"C:\Program Files\cloudflared\cloudflared.exe"
            };
            for (int i = 0; i < candidates.Length; i++)
            {
                if (File.Exists(candidates[i])) return candidates[i];
            }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                try
                {
                    string p = Path.Combine(dirs[i].Trim(), "cloudflared.exe");
                    if (File.Exists(p)) return p;
                }
                catch { }
            }
            return null;
        }

        public void InstallCloudflaredAndStart()
        {
            Task.Run(delegate ()
            {
                try
                {
                    TunnelState = "downloading";
                    EmitUiEvent("tunnel_status", new { state = "downloading", url = "", cfAvailable = false, msg = "Downloading official cloudflared..." });
                    string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PulseDesk", "bin");
                    Directory.CreateDirectory(dir);
                    string dest = Path.Combine(dir, "cloudflared.exe");
                    using (WebClient wc = new WebClient())
                    {
                        wc.DownloadFile("https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe", dest);
                    }
                    TunnelState = "off";
                    EmitUiEvent("tunnel_status", new { state = "off", url = "", cfAvailable = true, msg = "cloudflared installed! Starting tunnel..." });
                    StartTunnel();
                }
                catch (Exception ex)
                {
                    TunnelState = "off";
                    EmitUiEvent("tunnel_status", new { state = "error", url = "", cfAvailable = false, msg = "Download failed: " + ex.Message });
                }
            });
        }

        public void StartTunnel()
        {
            string cf = FindCloudflaredPath();
            if (cf == null)
            {
                InstallCloudflaredAndStart();
                return;
            }
            StopTunnel();
            TunnelState = "starting";
            TunnelUrl = "";
            EmitUiEvent("tunnel_status", new { state = "starting", url = "", cfAvailable = true });

            Task.Run(delegate ()
            {
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo
                    {
                        FileName = cf,
                        Arguments = "tunnel --url http://127.0.0.1:" + ActivePort + " --no-autoupdate",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        RedirectStandardError = true,
                        RedirectStandardOutput = true
                    };
                    Process p = new Process();
                    p.StartInfo = psi;
                    _cfProc = p;
                    Regex rx = new Regex(@"https://[a-z0-9-]+\.trycloudflare\.com", RegexOptions.IgnoreCase);

                    DataReceivedEventHandler handler = delegate (object s, DataReceivedEventArgs e)
                    {
                        if (string.IsNullOrEmpty(e.Data)) return;
                        Match m = rx.Match(e.Data);
                        if (m.Success && string.IsNullOrEmpty(TunnelUrl))
                        {
                            TunnelUrl = m.Value.Replace("https://", "wss://") + "/ws";
                            TunnelState = "online";
                            EmitUiEvent("tunnel_status", new { state = "online", url = TunnelUrl, cfAvailable = true, msg = "Global Tunnel is LIVE!" });
                        }
                    };
                    p.ErrorDataReceived += handler;
                    p.OutputDataReceived += handler;
                    p.Start();
                    p.BeginErrorReadLine();
                    p.BeginOutputReadLine();
                    p.WaitForExit();
                    if (_cfProc == p)
                    {
                        _cfProc = null;
                        TunnelState = "off";
                        TunnelUrl = "";
                        EmitUiEvent("tunnel_status", new { state = "off", url = "", cfAvailable = true });
                    }
                }
                catch (Exception ex)
                {
                    TunnelState = "off";
                    TunnelUrl = "";
                    EmitUiEvent("tunnel_status", new { state = "error", url = "", cfAvailable = true, msg = "Tunnel error: " + ex.Message });
                }
            });
        }

        public void StopTunnel()
        {
            Process p = _cfProc;
            _cfProc = null;
            if (p != null)
            {
                try { if (!p.HasExited) p.Kill(); } catch { }
                try { p.Dispose(); } catch { }
            }
            TunnelState = "off";
            TunnelUrl = "";
            EmitUiEvent("tunnel_status", new { state = "off", url = "", cfAvailable = FindCloudflaredPath() != null });
        }

        // ==================== RELAY CLIENT (9-DIGIT ID) ====================
        public void SyncRelayConnections(bool reset = false)
        {
            if (!_running || Config.relays == null) return;
            foreach (var item in _relaySockets)
            {
                if (reset || !Config.relays.Contains(item.Key))
                {
                    try { item.Value.Abort(); } catch { }
                }
            }
            foreach (string address in Config.relays)
            {
                string url = (address ?? "").Trim();
                if (!url.StartsWith("ws://") && !url.StartsWith("wss://")) continue;
                if (_activeRelayLoops.TryAdd(url, true))
                {
                    string capturedUrl = url;
                    Task.Run(delegate () { return RunRelayHostLoopAsync(capturedUrl); });
                }
            }
        }

        private async Task RunRelayHostLoopAsync(string url)
        {
            while (_running && Config.relays.Contains(url))
            {
                ClientWebSocket ws = null;
                try
                {
                    ws = new ClientWebSocket();
                    _relaySockets[url] = ws;
                    if (!Config.relays.Contains(url)) break;
                    using (var dial = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token))
                    {
                        dial.CancelAfter(10000);
                        await ws.ConnectAsync(new Uri(url), dial.Token);
                    }
                    string reg = _json.Serialize(new Dictionary<string, object>
                    {
                        { "t", "register" },
                        { "id", Config.id },
                        { "name", Config.alias },
                        { "os", "windows" },
                        { "ver", "1.2.0" },
                        { "caps", new string[] { "screen", "input", "clipboard", "files", "multi_mon" } }
                    });
                    byte[] rb = Encoding.UTF8.GetBytes(reg);
                    await ws.SendAsync(new ArraySegment<byte>(rb), WebSocketMessageType.Text, true, _cts.Token);

                    byte[] recv = new byte[16 * 1024];
                    while (_running && ws.State == WebSocketState.Open)
                    {
                        MemoryStream ms = new MemoryStream();
                        WebSocketReceiveResult r;
                        do
                        {
                            r = await ws.ReceiveAsync(new ArraySegment<byte>(recv), _cts.Token);
                            if (r.MessageType == WebSocketMessageType.Close) break;
                            ms.Write(recv, 0, r.Count);
                        } while (!r.EndOfMessage);
                        if (r.MessageType == WebSocketMessageType.Close) break;
                        string text = Encoding.UTF8.GetString(ms.ToArray());
                        Dictionary<string, object> msg = _json.Deserialize<Dictionary<string, object>>(text);
                        if (!Config.relays.Contains(url)) break;
                        if (msg != null && msg.ContainsKey("t") && Convert.ToString(msg["t"]) == "incoming_relay")
                        {
                            string sid = Convert.ToString(msg["sid"]);
                            string joinKey = msg.ContainsKey("joinKey") ? Convert.ToString(msg["joinKey"]) : "";
                            Task.Run(delegate () { return JoinRelaySessionAsync(url, sid, joinKey); });
                        }
                    }
                }
                catch { }
                finally
                {
                    ClientWebSocket previous;
                    _relaySockets.TryRemove(url, out previous);
                    if (ws != null) { try { ws.Dispose(); } catch { } }
                }
                await Task.Delay(2000);
            }
            bool rem;
            _activeRelayLoops.TryRemove(url, out rem);
            if (_running && Config.relays.Contains(url)) SyncRelayConnections();
        }

        private async Task JoinRelaySessionAsync(string relayUrl, string sid, string joinKey)
        {
            ClientWebSocket ws = null;
            try
            {
                ws = new ClientWebSocket();
                await ws.ConnectAsync(new Uri(relayUrl), _cts.Token);
                string join = _json.Serialize(new Dictionary<string, object> { { "t", "host_join" }, { "joinKey", joinKey }, { "sid", sid } });
                byte[] jb = Encoding.UTF8.GetBytes(join);
                await ws.SendAsync(new ArraySegment<byte>(jb), WebSocketMessageType.Text, true, _cts.Token);

                await PumpRelaySessionAsync(ws, "Relay");
            }
            catch { if (ws != null) ws.Dispose(); }
        }

        private async Task PumpRelaySessionAsync(ClientWebSocket ws, string route)
        {
            HostSession session = null;
            try
            {
                ClientWsPipe pipe = new ClientWsPipe(ws);
                session = new HostSession(this, pipe, route);
                _sessions[session.Sid] = session;

                byte[] buf = new byte[64 * 1024];
                while (_running && ws.State == WebSocketState.Open && !session.Closed)
                {
                    using (MemoryStream ms = new MemoryStream())
                    {
                        WebSocketReceiveResult r;
                        do
                        {
                            r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), _cts.Token);
                            if (r.MessageType == WebSocketMessageType.Close) break;
                            ms.Write(buf, 0, r.Count);
                        } while (!r.EndOfMessage);
                        if (r.MessageType == WebSocketMessageType.Close) break;
                        await session.OnMessageAsync(r.MessageType == WebSocketMessageType.Binary, ms.ToArray());
                    }
                }
            }
            catch { }
            finally
            {
                if (session != null) session.Close();
                else if (ws != null) { try { ws.Dispose(); } catch { } }
            }
        }

        // ==================== SESSION MGMT ====================
        public void RegisterPending(HostSession s) { _pending[s.Sid] = s; }

        public void RespondIncoming(string sid, bool accepted, string permsJson)
        {
            HostSession s;
            if (!_pending.TryRemove(sid, out s)) return;
            if (!accepted)
            {
                Task.Run(delegate () { return s.RejectAsync("Rejected by host user."); });
                return;
            }
            IncomingPerms perms = new IncomingPerms();
            try
            {
                Dictionary<string, object> d = _json.Deserialize<Dictionary<string, object>>(permsJson);
                if (d != null)
                {
                    if (d.ContainsKey("input")) perms.input = Convert.ToBoolean(d["input"]);
                    if (d.ContainsKey("clipboard")) perms.clipboard = Convert.ToBoolean(d["clipboard"]);
                    if (d.ContainsKey("files")) perms.files = Convert.ToBoolean(d["files"]);
                    if (d.ContainsKey("sys")) perms.sys = Convert.ToBoolean(d["sys"]);
                }
            }
            catch { }
            Task.Run(delegate () { return s.ApproveAsync(perms); });
        }

        public void DisconnectIncoming(string sid)
        {
            HostSession s;
            if (_sessions.TryGetValue(sid, out s))
            {
                Task.Run(async delegate ()
                {
                    Task notice = s.SendJsonAsync(new { t = "bye" });
                    await Task.WhenAny(notice, Task.Delay(800));
                    s.Close();
                });
            }
        }

        public void RemoveSession(HostSession s)
        {
            HostSession dummy;
            _pending.TryRemove(s.Sid, out dummy);
            _sessions.TryRemove(s.Sid, out dummy);
            EmitUiEvent("incoming_cancel", new { sid = s.Sid });
            NotifyClientsChanged();
        }

        public void NotifyClientsChanged()
        {
            List<object> list = new List<object>();
            foreach (KeyValuePair<string, HostSession> kv in _sessions)
            {
                if (kv.Value.Authed)
                {
                    list.Add(new
                    {
                        sid = kv.Value.Sid,
                        name = kv.Value.RemoteName,
                        os = kv.Value.RemoteOs,
                        route = kv.Value.Route
                    });
                }
            }
            EmitUiEvent("clients_changed", list);
        }
    }
}
