package com.pulsedesk.app;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

import java.util.Collections;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

public class HostEngine {
    public interface UiCallback {
        void emit(String type, JSONObject payload);
        void toast(String msg, String kind);
    }

    private static final int DISCOVERY_PORT = 47890;
    private static volatile HostEngine sActive;

    private final Context _ctx;
    private final SharedPreferences _prefs;
    private final UiCallback _ui;
    private final ExecutorService _pool = Executors.newCachedThreadPool();
    private final AtomicBoolean _running = new AtomicBoolean(false);
    private final SecureRandom _rng = new SecureRandom();

    private ServerSocket _serverSocket;
    private DatagramSocket _udpSocket;
    private WifiManager.MulticastLock _mcastLock;
    private ConnectivityManager.NetworkCallback _netCb;

    private final ConcurrentHashMap<String, PeerSession> _sessions = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, PeerSession> _pending = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, JSONObject> _lanPeers = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, WsStream> _relaySockets = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, Boolean> _relayLoops = new ConcurrentHashMap<>();

    public volatile String deskId;
    public volatile String alias;
    public volatile String token;
    public volatile String pin;
    public volatile String pwSalt;
    public volatile String pwHash;
    public volatile boolean unattended;
    public volatile boolean askAccept = true;
    public volatile boolean allowToken = true;
    public volatile boolean allowInput = true;
    public volatile boolean allowFiles = true;
    public volatile String preset = "auto";
    public volatile String touchMode = "direct";
    public volatile int hostPort = 47891;
    public volatile String turnUrl = "";
    private volatile boolean onlineAccess = true;
    public volatile List<String> relays = new ArrayList<>();

    public static void notifyAndroidStatusStatic() {
        HostEngine e = sActive;
        if (e != null) e.emitAndroidStatus();
    }

    public HostEngine(Context ctx, UiCallback ui) {
        _ctx = ctx.getApplicationContext();
        _prefs = _ctx.getSharedPreferences("pulsedesk_cfg", Context.MODE_PRIVATE);
        _ui = ui;
        sActive = this;
        loadConfig();
    }

    private void loadConfig() {
        onlineAccess = _prefs.getBoolean("onlineAccess", true);
        deskId = _prefs.getString("id", "");
        if (deskId.length() < 9) { deskId = genId(); _prefs.edit().putString("id", deskId).apply(); }
        alias = _prefs.getString("alias", Build.MODEL != null ? Build.MODEL : "Android Phone");
        token = _prefs.getString("token", "");
        if (token.isEmpty()) { token = genToken(); _prefs.edit().putString("token", token).apply(); }
        pin = _prefs.getString("pin", "");
        if (pin.isEmpty()) { pin = genPin(); _prefs.edit().putString("pin", pin).apply(); }
        pwSalt = _prefs.getString("pwSalt", "");
        pwHash = _prefs.getString("pwHash", "");
        unattended = _prefs.getBoolean("unattended", false);
        askAccept = _prefs.getBoolean("askAccept", true);
        allowToken = _prefs.getBoolean("allowToken", true);
        allowInput = _prefs.getBoolean("allowInput", true);
        allowFiles = _prefs.getBoolean("allowFiles", true);
        preset = _prefs.getString("preset", "auto");
        touchMode = _prefs.getString("touchMode", "direct");
        hostPort = _prefs.getInt("hostPort", 47891);
        turnUrl = _prefs.getString("turnUrl", "");

        relays = new ArrayList<>();
        try {
            JSONArray arr = new JSONArray(_prefs.getString("relays", "[]"));
            for (int i = 0; i < arr.length(); i++) {
                String u = arr.optString(i, "").trim();
                if (!u.isEmpty()) relays.add(u);
            }
        } catch (Throwable ignored) {}
    }

    public String saveSettingsJson(String raw) {
        try {
            JSONObject d = new JSONObject(raw);
            SharedPreferences.Editor ed = _prefs.edit();
            if (d.has("onlineAccess")) {
                onlineAccess = d.getBoolean("onlineAccess");
                ed.putBoolean("onlineAccess", onlineAccess);
                syncRelays();
            }
            if (d.has("alias")) { alias = d.getString("alias"); ed.putString("alias", alias); }
            if (d.has("unattended")) { unattended = d.getBoolean("unattended"); ed.putBoolean("unattended", unattended); }
            if (d.has("askAccept")) { askAccept = d.getBoolean("askAccept"); ed.putBoolean("askAccept", askAccept); }
            if (d.has("allowToken")) { allowToken = d.getBoolean("allowToken"); ed.putBoolean("allowToken", allowToken); }
            if (d.has("allowInput")) { allowInput = d.getBoolean("allowInput"); ed.putBoolean("allowInput", allowInput); }
            if (d.has("allowFiles")) { allowFiles = d.getBoolean("allowFiles"); ed.putBoolean("allowFiles", allowFiles); }
            if (d.has("preset")) { preset = d.getString("preset"); ed.putString("preset", preset); }
            if (d.has("touchMode")) { touchMode = d.getString("touchMode"); ed.putString("touchMode", touchMode); }
            if (d.has("hostPort")) ed.putInt("hostPort", Math.max(1024, Math.min(65000, d.getInt("hostPort"))));
            if (d.has("turnUrl")) { turnUrl = d.getString("turnUrl"); ed.putString("turnUrl", turnUrl); }
            if (d.has("newPassword")) {
                byte[] s = new byte[16];
                _rng.nextBytes(s);
                pwSalt = Base64.encodeToString(s, Base64.NO_WRAP);
                pwHash = sha256(pwSalt + ":" + d.getString("newPassword"));
                unattended = true;
                ed.putString("pwSalt", pwSalt).putString("pwHash", pwHash).putBoolean("unattended", true);
            }
            if (d.has("relays")) {
                JSONArray arr = d.getJSONArray("relays");
                List<String> list = new ArrayList<>();
                for (int i = 0; i < arr.length(); i++) {
                    String u = arr.optString(i, "").trim();
                    if (!u.isEmpty()) list.add(u);
                }
                relays = list;
                ed.putString("relays", arr.toString());
                syncRelays();
            }
            ed.apply();
        } catch (Throwable ignored) {}
        return getDeviceInfoJson();
    }

    public String regenerateId() { deskId = genId(); resetRelays(); _prefs.edit().putString("id", deskId).apply(); return "{\"id\":\"" + deskId + "\"}"; }
    public synchronized String regeneratePin() { pin = genPin(); _prefs.edit().putString("pin", pin).apply(); return "{\"pin\":\"" + pin + "\"}"; }
    public String regenerateToken() { token = genToken(); _prefs.edit().putString("token", token).apply(); return "{\"token\":\"" + token + "\"}"; }

    private synchronized boolean consumePin(String value) {
        if (value.isEmpty() || !value.trim().equals(pin)) return false;
        regeneratePin();
        try { _ui.emit("device_info", new JSONObject(getDeviceInfoJson())); } catch (Exception ignored) {}
        return true;
    }

    private String genId() {
        int v = Math.abs(_rng.nextInt(899999999)) + 100000000;
        return String.valueOf(v);
    }
    private String genPin() {
        int v = Math.abs(_rng.nextInt(899999)) + 100000;
        return String.valueOf(v);
    }
    private String genToken() {
        byte[] b = new byte[18];
        _rng.nextBytes(b);
        return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    private static String sha256(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] h = md.digest(s.getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(h, Base64.NO_WRAP);
        } catch (Throwable e) {
            return "";
        }
    }

    private boolean verifyPassword(String pw) {
        if (pwSalt == null || pwSalt.isEmpty() || pwHash == null || pwHash.isEmpty()) return false;
        return sha256(pwSalt + ":" + pw).equals(pwHash);
    }

    public JSONObject getAndroidStatusObj() {
        JSONObject o = new JSONObject();
        try {
            o.put("captureReady", ScreenCaptureService.isRunning());
            o.put("accessReady", RemoteControlService.isRunning());
        } catch (Throwable ignored) {}
        return o;
    }

    public void emitAndroidStatus() {
        _ui.emit("android_status", getAndroidStatusObj());
    }

    public List<String> getLanIps() {
        List<String> out = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> nics = NetworkInterface.getNetworkInterfaces();
            while (nics != null && nics.hasMoreElements()) {
                NetworkInterface nic = nics.nextElement();
                if (!nic.isUp() || nic.isLoopback()) continue;
                Enumeration<InetAddress> addrs = nic.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress a = addrs.nextElement();
                    if (a instanceof Inet4Address && !a.isLoopbackAddress()) {
                        String s = a.getHostAddress();
                        if (s != null && !s.startsWith("169.254.") && !out.contains(s)) out.add(s);
                    }
                }
            }
        } catch (Throwable ignored) {}
        return out;
    }

    public String getDeviceInfoJson() {
        try {
            JSONObject o = new JSONObject();
            o.put("id", deskId);
            o.put("name", alias);
            o.put("os", "android");
            o.put("version", "1.2.0");
            JSONArray ips = new JSONArray();
            for (String ip : getLanIps()) ips.put(ip);
            o.put("lanIps", ips);
            o.put("hostPort", hostPort);
            o.put("pin", pin);
            o.put("token", token);
            o.put("tunnelState", "off");
            o.put("tunnelUrl", "");
            o.put("cfAvailable", false);
            JSONArray rArr = new JSONArray();
            for (String r : relays) rArr.put(r);
            o.put("relays", rArr);
            o.put("turnUrl", turnUrl);

            JSONObject st = new JSONObject();
            st.put("askAccept", askAccept);
            st.put("onlineAccess", onlineAccess);
            st.put("allowToken", allowToken);
            st.put("allowInput", allowInput);
            st.put("allowFiles", allowFiles);
            st.put("unattended", unattended);
            st.put("autoTunnel", false);
            st.put("autoStart", false);
            st.put("preset", preset);
            st.put("touchMode", touchMode);
            st.put("hostPort", _prefs.getInt("hostPort", 47891));
            o.put("settings", st);
            o.put("android", getAndroidStatusObj());
            return o.toString();
        } catch (Throwable e) {
            return "{}";
        }
    }

    public void start() {
        if (!_running.compareAndSet(false, true)) return;
        registerNetworkCallback();
        startWsServer();
        startLanDiscovery();
        syncRelays();
    }

    public void stop() {
        _running.set(false);
        resetRelays();
        try { if (_serverSocket != null) _serverSocket.close(); } catch (Throwable ignored) {}
        try { if (_udpSocket != null) _udpSocket.close(); } catch (Throwable ignored) {}
        try { if (_mcastLock != null && _mcastLock.isHeld()) _mcastLock.release(); } catch (Throwable ignored) {}
        try {
            if (_netCb != null) {
                ConnectivityManager cm = (ConnectivityManager) _ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) cm.unregisterNetworkCallback(_netCb);
            }
        } catch (Throwable ignored) {}
        for (PeerSession s : _sessions.values()) s.close();
        _sessions.clear();
        _pending.clear();
        if (sActive == this) sActive = null;
    }

    private void registerNetworkCallback() {
        try {
            ConnectivityManager cm = (ConnectivityManager) _ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return;
            _netCb = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    _ui.emit("network_changed", new JSONObject());
                    try { _ui.emit("device_info", new JSONObject(getDeviceInfoJson())); } catch (Exception ignored) {}
                    resetRelays();
                    broadcastBeacon();
                    syncRelays();
                }
                @Override
                public void onLost(Network network) {
                    _ui.emit("network_changed", new JSONObject());
                }
            };
            cm.registerDefaultNetworkCallback(_netCb);
        } catch (Throwable ignored) {}
    }

    // ==================== EMBEDDED PURE-JAVA WS SERVER ====================
    private void startWsServer() {
        _pool.execute(() -> {
            int[] ports = new int[]{hostPort, 47892, 0};
            for (int p : ports) {
                try {
                    _serverSocket = new ServerSocket();
                    _serverSocket.setReuseAddress(true);
                    _serverSocket.bind(new InetSocketAddress(p));
                    hostPort = _serverSocket.getLocalPort();
                    break;
                } catch (Throwable ignored) {}
            }
            if (_serverSocket == null || !_serverSocket.isBound()) return;
            try { _ui.emit("device_info", new JSONObject(getDeviceInfoJson())); } catch (Exception ignored) {}

            while (_running.get()) {
                try {
                    Socket sock = _serverSocket.accept();
                    sock.setTcpNoDelay(true);
                    _pool.execute(() -> handleServerClient(sock));
                } catch (Throwable ignored) {
                    if (!_running.get()) break;
                }
            }
        });
    }

    private void handleServerClient(Socket sock) {
        try {
            sock.setSoTimeout(10000);
            InputStream in = sock.getInputStream();
            OutputStream out = sock.getOutputStream();
            StringBuilder hdr = new StringBuilder();
            int prev = 0, cur;
            while (hdr.length() < 8192 && (cur = in.read()) != -1) {
                hdr.append((char) cur);
                if (hdr.length() >= 4 && hdr.substring(hdr.length() - 4).equals("\r\n\r\n")) break;
                prev = cur;
            }
            String req = hdr.toString();
            String[] lines = req.split("\r\n");
            String wsKey = null;
            boolean isUpgrade = false;
            for (int i = 1; i < lines.length; i++) {
                int c = lines[i].indexOf(':');
                if (c <= 0) continue;
                String k = lines[i].substring(0, c).trim().toLowerCase();
                String v = lines[i].substring(c + 1).trim();
                if (k.equals("upgrade") && v.equalsIgnoreCase("websocket")) isUpgrade = true;
                if (k.equals("sec-websocket-key")) wsKey = v;
            }

            if (!isUpgrade || wsKey == null) {
                String body = "{\"ok\":true,\"app\":\"PulseDesk\",\"os\":\"android\",\"id\":\"" + deskId + "\"}";
                String resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " + body.length() + "\r\nConnection: close\r\n\r\n" + body;
                out.write(resp.getBytes(StandardCharsets.UTF_8));
                out.flush();
                sock.close();
                return;
            }

            MessageDigest md = MessageDigest.getInstance("SHA-1");
            String accept = Base64.encodeToString(
                    md.digest((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)),
                    Base64.NO_WRAP
            );
            String hs = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n";
            out.write(hs.getBytes(StandardCharsets.US_ASCII));
            out.flush();

            sock.setSoTimeout(90000);
            WsStream stream = new WsStream(sock, in, out, false);
            boolean attended = req.startsWith("GET /attended ");
            if (attended && (!onlineAccess || !sock.getInetAddress().isLoopbackAddress())) { stream.close(); return; }
            PeerSession session = new PeerSession(stream, attended ? "Internet ID" : "LAN Direct");
            _sessions.put(session.sid, session);
            pumpWs(stream, session);
            session.close();
        } catch (Throwable ignored) {
            try { sock.close(); } catch (Throwable ignored2) {}
        }
    }

    // ==================== LAN UDP DISCOVERY ====================
    private void startLanDiscovery() {
        _pool.execute(() -> {
            try {
                WifiManager wm = (WifiManager) _ctx.getSystemService(Context.WIFI_SERVICE);
                if (wm != null) {
                    _mcastLock = wm.createMulticastLock("pulsedesk_udp");
                    _mcastLock.setReferenceCounted(false);
                    _mcastLock.acquire();
                }
                _udpSocket = new DatagramSocket(null);
                _udpSocket.setReuseAddress(true);
                _udpSocket.setBroadcast(true);
                _udpSocket.bind(new InetSocketAddress(DISCOVERY_PORT));
            } catch (Throwable e) {
                return;
            }

            byte[] buf = new byte[2048];
            while (_running.get()) {
                try {
                    DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                    _udpSocket.receive(pkt);
                    String s = new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8);
                    JSONObject msg = new JSONObject(s);
                    if (!"pd_beacon".equals(msg.optString("t"))) continue;
                    String id = msg.optString("id", "");
                    if (id.isEmpty() || id.equals(deskId)) continue;
                    String ip = pkt.getAddress().getHostAddress();
                    int port = msg.optInt("port", 47891);
                    JSONObject peer = new JSONObject();
                    peer.put("id", id);
                    peer.put("name", msg.optString("name", "Device"));
                    peer.put("os", msg.optString("os", "unknown"));
                    peer.put("ip", ip);
                    peer.put("port", port);
                    peer.put("wsUrl", "ws://" + ip + ":" + port + "/ws");
                    peer.put("lastSeen", System.currentTimeMillis());
                    _lanPeers.put(id, peer);
                    emitLanPeers();
                } catch (Throwable ignored) {
                    if (!_running.get()) break;
                }
            }
        });

        _pool.execute(() -> {
            while (_running.get()) {
                broadcastBeacon();
                pruneLanPeers();
                try { Thread.sleep(2800); } catch (InterruptedException ignored) { break; }
            }
        });
    }

    public void broadcastBeacon() {
        _pool.execute(() -> {
            if (_udpSocket == null || _udpSocket.isClosed()) return;
            try {
                JSONObject b = new JSONObject();
                b.put("t", "pd_beacon");
                b.put("id", deskId);
                b.put("name", alias);
                b.put("os", "android");
                b.put("port", hostPort);
                byte[] bytes = b.toString().getBytes(StandardCharsets.UTF_8);
                DatagramPacket pkt = new DatagramPacket(bytes, bytes.length, InetAddress.getByName("255.255.255.255"), DISCOVERY_PORT);
                _udpSocket.send(pkt);
            } catch (Throwable ignored) {}
        });
    }

    private void pruneLanPeers() {
        long cutoff = System.currentTimeMillis() - 10000L;
        boolean changed = false;
        Iterator<Map.Entry<String, JSONObject>> it = _lanPeers.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, JSONObject> e = it.next();
            if (e.getValue().optLong("lastSeen", 0) < cutoff) {
                it.remove();
                changed = true;
            }
        }
        if (changed) emitLanPeers();
    }

    private void emitLanPeers() {
        try {
            JSONArray arr = new JSONArray();
            for (JSONObject p : _lanPeers.values()) arr.put(p);
            // Pass array via custom JSON string wrapper in MainActivity
            _ui.emit("lan_devices", new JSONObject().put("__array", arr));
        } catch (Throwable ignored) {}
    }

    // ==================== RELAY CLIENT (9-DIGIT ID) ====================
    private void resetRelays() {
        for (WsStream ws : _relaySockets.values()) ws.close();
    }

    public void syncRelays() {
        if (!_running.get()) return;
        for (Map.Entry<String, WsStream> e : _relaySockets.entrySet()) {
            if (!relays.contains(e.getKey())) e.getValue().close();
        }
        for (String r : relays) {
            String url = r.trim();
            if (!url.startsWith("ws://") && !url.startsWith("wss://")) continue;
            if (_relayLoops.putIfAbsent(url, Boolean.TRUE) == null) {
                _pool.execute(() -> runRelayLoop(url));
            }
        }
    }

    private WsStream connectWsClient(String rawUrl) throws Exception {
        URI uri = new URI(rawUrl);
        boolean tls = "wss".equalsIgnoreCase(uri.getScheme());
        String host = uri.getHost();
        int port = uri.getPort();
        if (port <= 0) port = tls ? 443 : 80;
        String path = uri.getRawPath();
        if (path == null || path.isEmpty()) path = "/";
        if (uri.getRawQuery() != null && !uri.getRawQuery().isEmpty()) path += "?" + uri.getRawQuery();

        Socket sock;
        if (tls) {
            SSLSocket ssl = (SSLSocket) SSLSocketFactory.getDefault().createSocket();
            ssl.connect(new InetSocketAddress(host, port), 8000);
            ssl.setTcpNoDelay(true);
            ssl.setSoTimeout(10000);
            SSLParameters params = ssl.getSSLParameters();
            params.setEndpointIdentificationAlgorithm("HTTPS");
            try { params.setServerNames(Collections.singletonList(new SNIHostName(host))); }
            catch (IllegalArgumentException ignored) {}
            ssl.setSSLParameters(params);
            ssl.startHandshake();
            sock = ssl;
        } else {
            sock = new Socket();
            sock.connect(new InetSocketAddress(host, port), 8000);
            sock.setTcpNoDelay(true);
        }

        sock.setSoTimeout(10000);
        byte[] keyBytes = new byte[16];
        _rng.nextBytes(keyBytes);
        String key = Base64.encodeToString(keyBytes, Base64.NO_WRAP);
        OutputStream out = sock.getOutputStream();
        String req = "GET " + path + " HTTP/1.1\r\n" +
                "Host: " + host + (port == 80 || port == 443 ? "" : ":" + port) + "\r\n" +
                "Upgrade: websocket\r\n" +
                "Connection: Upgrade\r\n" +
                "Sec-WebSocket-Key: " + key + "\r\n" +
                "Sec-WebSocket-Version: 13\r\n\r\n";
        out.write(req.getBytes(StandardCharsets.US_ASCII));
        out.flush();

        InputStream in = sock.getInputStream();
        StringBuilder sb = new StringBuilder();
        int c;
        while (sb.length() < 8192 && (c = in.read()) != -1) {
            sb.append((char) c);
            if (sb.length() >= 4 && sb.substring(sb.length() - 4).equals("\r\n\r\n")) break;
        }
        if (!sb.toString().contains(" 101 ")) {
            sock.close();
            throw new IOException("WS handshake failed");
        }
        sock.setSoTimeout(60000);
        return new WsStream(sock, in, out, true);
    }

    private void runRelayLoop(String url) {
        while (_running.get() && relays.contains(url)) {
            WsStream ws = null;
            try {
                ws = connectWsClient(url);
                _relaySockets.put(url, ws);
                if (!_running.get() || !relays.contains(url)) break;
                JSONObject reg = new JSONObject().put("t","register").put("id",deskId)
                        .put("name",alias).put("os","android").put("ver","1.2.0");
                ws.sendText(reg.toString());
                pumpRawWs(ws, (isBin, data) -> {
                    if (isBin) return;
                    try {
                        JSONObject msg = new JSONObject(new String(data, StandardCharsets.UTF_8));
                        if ("incoming_relay".equals(msg.optString("t"))) {
                            String sid = msg.optString("sid", "");
                            String joinKey = msg.optString("joinKey", "");
                            if (!sid.isEmpty() && relays.contains(url)) _pool.execute(() -> joinRelaySession(url, sid, joinKey));
                        }
                    } catch (Exception ignored) {}
                });
            } catch (Exception ignored) {
            } finally {
                if (ws != null) {
                    _relaySockets.remove(url, ws);
                    ws.close();
                }
            }
            try { Thread.sleep(2000); } catch (InterruptedException e) { break; }
        }
        _relayLoops.remove(url);
        if (_running.get() && relays.contains(url)) syncRelays();
    }

    private void joinRelaySession(String url, String sid, String joinKey) {
        WsStream ws = null;
        PeerSession session = null;
        try {
            ws = connectWsClient(url);
            JSONObject join = new JSONObject();
            join.put("t", "host_join");
            join.put("sid", sid);
            join.put("joinKey", joinKey);
            ws.sendText(join.toString());

            session = new PeerSession(ws, "Relay");
            _sessions.put(session.sid, session);
            pumpWs(ws, session);
        } catch (Throwable ignored) {
        } finally {
            if (session != null) session.close();
            else if (ws != null) ws.close();
        }
    }

    // ==================== RFC-6455 STREAM HELPER ====================
    private interface FrameHandler {
        void onFrame(boolean isBinary, byte[] payload);
    }

    private class WsStream {
        final Socket sock;
        final DataInputStream in;
        final OutputStream out;
        final boolean maskOutbound;
        final Object writeLock = new Object();
        volatile boolean closed = false;

        WsStream(Socket sock, InputStream in, OutputStream out, boolean maskOutbound) {
            this.sock = sock;
            this.in = new DataInputStream(in);
            this.out = out;
            this.maskOutbound = maskOutbound;
        }

        void sendText(String s) { sendFrame(0x1, s.getBytes(StandardCharsets.UTF_8)); }
        void sendBinary(byte[] b) { sendFrame(0x2, b); }
        void sendPong(byte[] b) { sendFrame(0xA, b != null ? b : new byte[0]); }

        private void sendFrame(int opcode, byte[] payload) {
            if (closed) return;
            synchronized (writeLock) {
                if (closed) return;
                try {
                    int len = payload.length;
                    ByteArrayOutputStream hdr = new ByteArrayOutputStream(14);
                    hdr.write(0x80 | opcode);
                    int maskBit = maskOutbound ? 0x80 : 0x00;
                    if (len < 126) {
                        hdr.write(maskBit | len);
                    } else if (len <= 65535) {
                        hdr.write(maskBit | 126);
                        hdr.write((len >> 8) & 0xFF);
                        hdr.write(len & 0xFF);
                    } else {
                        hdr.write(maskBit | 127);
                        long l = len;
                        for (int i = 7; i >= 0; i--) hdr.write((int) ((l >> (8 * i)) & 0xFF));
                    }
                    if (maskOutbound) {
                        byte[] mask = new byte[4];
                        _rng.nextBytes(mask);
                        hdr.write(mask);
                        out.write(hdr.toByteArray());
                        byte[] masked = new byte[len];
                        for (int i = 0; i < len; i++) masked[i] = (byte) (payload[i] ^ mask[i & 3]);
                        out.write(masked);
                    } else {
                        out.write(hdr.toByteArray());
                        if (len > 0) out.write(payload);
                    }
                    out.flush();
                } catch (Throwable e) {
                    close();
                }
            }
        }

        void close() {
            if (closed) return;
            closed = true;
            try { sock.close(); } catch (Throwable ignored) {}
        }
    }

    private void pumpWs(WsStream ws, PeerSession session) {
        pumpRawWs(ws, session::onMessage);
    }

    private void pumpRawWs(WsStream ws, FrameHandler handler) {
        ByteArrayOutputStream frag = null;
        int fragOp = 0;
        try {
            while (_running.get() && !ws.closed) {
                int b0 = ws.in.readUnsignedByte();
                int b1 = ws.in.readUnsignedByte();
                boolean fin = (b0 & 0x80) != 0;
                int op = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7F;
                if (len == 126) len = ws.in.readUnsignedShort();
                else if (len == 127) len = ws.in.readLong();
                if (len < 0 || len > 16 * 1024 * 1024) break;
                byte[] mask = null;
                if (masked) {
                    mask = new byte[4];
                    ws.in.readFully(mask);
                }
                byte[] payload = new byte[(int) len];
                if (len > 0) ws.in.readFully(payload);
                if (masked) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                }
                if (op == 0x8) break;
                if (op == 0x9) { ws.sendPong(payload); continue; }
                if (op == 0xA) continue;
                if (op == 0x0) {
                    if (frag != null) {
                        if (frag.size() + payload.length > 16 * 1024 * 1024) break;
                        frag.write(payload);
                        if (fin) {
                            byte[] full = frag.toByteArray();
                            frag = null;
                            handler.onFrame(fragOp == 0x2, full);
                        }
                    }
                } else if (!fin) {
                    fragOp = op;
                    frag = new ByteArrayOutputStream();
                    frag.write(payload);
                } else {
                    handler.onFrame(op == 0x2, payload);
                }
            }
        } catch (Throwable ignored) {}
    }

    // ==================== PEER SESSION (ANDROID HOST) ====================
    private class PeerSession {
        final String sid = UUID.randomUUID().toString().replace("-", "").substring(0, 12);
        final WsStream ws;
        final String route;
        volatile boolean authed = false;
        volatile boolean closed = false;
        volatile boolean permInput = true;
        volatile boolean permClip = true;
        volatile boolean permFiles = true;
        String remoteName = "Controller";
        String remoteOs = "unknown";
        String remoteId = "";

        final AtomicLong frameSeq = new AtomicLong(0);
        final AtomicLong lastAck = new AtomicLong(0);
        volatile boolean dragDown = false;
        volatile boolean forceFrame = true;
        volatile int intervalMs = 55;
        volatile long lastReceived = System.nanoTime();
        double dragStartX = 0, dragStartY = 0;
        double lastX = 0, lastY = 0;
        long dragDownAt = 0;

        final ConcurrentHashMap<String, FileState> files = new ConcurrentHashMap<>();

        PeerSession(WsStream ws, String route) {
            this.ws = ws;
            this.route = route;
        }

        void sendJson(JSONObject o) { ws.sendText(o.toString()); }

        void onMessage(boolean isBin, byte[] data) {
            if (closed) return;
            lastReceived = System.nanoTime();
            if (isBin) { handleBinary(data); return; }
            try {
                JSONObject msg = new JSONObject(new String(data, StandardCharsets.UTF_8));
                String t = msg.optString("t", "");
                if (!authed && !"hello".equals(t) && !"ping".equals(t) && !"bye".equals(t) && !"relay_closed".equals(t)) return;
                switch (t) {
                    case "release_input": dragDown = false; break;
                    case "req_frame": forceFrame = true; break;
                    case "relay_closed": close(); break;
                    case "hello": if (!authed && !_pending.containsKey(sid)) handleHello(msg); break;
                    case "ping": sendJson(new JSONObject().put("t", "pong").put("id", deskId).put("ts", msg.opt("ts"))); break;
                    case "ack": {
                        long fid = msg.optLong("fid", 0);
                        if (fid <= frameSeq.get() && fid > lastAck.get()) lastAck.set(fid);
                        break;
                    }
                    case "cfg": {
                        ScreenCaptureService cap = ScreenCaptureService.getInstance();
                        intervalMs = Math.max(55, 1000 / Math.max(4, msg.optInt("fps", 18)));
                        if (cap != null) cap.updateQuality(msg.optInt("q", 68), msg.optDouble("scale", 0.65));
                        break;
                    }
                    case "mouse": handleMouseAsTouch(msg); break;
                    case "gesture": handleGesture(msg); break;
                    case "text": {
                        if (authed && permInput && RemoteControlService.isRunning()) {
                            RemoteControlService.getInstance().typeText(msg.optString("s", ""));
                        }
                        break;
                    }
                    case "hotkey": {
                        if (authed && permInput && RemoteControlService.isRunning()) {
                            RemoteControlService.getInstance().executeAction(msg.optString("name", ""));
                        }
                        break;
                    }
                    case "key": {
                        if (authed && permInput && RemoteControlService.isRunning() && "down".equals(msg.optString("e"))) {
                            String k = msg.optString("key", "");
                            RemoteControlService.getInstance().pressKey(k);
                        }
                        break;
                    }
                    case "clip": {
                        if (authed && permClip) setClipboard(msg.optString("s", ""));
                        break;
                    }
                    case "req_clip": {
                        if (authed && permClip) sendJson(new JSONObject().put("t", "clip").put("s", getClipboard()));
                        break;
                    }
                    case "chat": {
                        if (authed) _ui.toast(remoteName + ": " + msg.optString("s", ""), "");
                        break;
                    }
                    case "file_start": {
                        if (authed && permFiles) startFile(msg);
                        break;
                    }
                    case "file_end": {
                        if (authed && permFiles) endFile(msg.optString("tid", ""));
                        break;
                    }
                    case "bye": close(); break;
                }
            } catch (Throwable ignored) {}
        }

        private void handleHello(JSONObject msg) throws Exception {
            if (!ScreenCaptureService.isRunning()) {
                reject("Enable screen capture in PulseDesk on the Android device first.");
                return;
            }
            remoteName = msg.optString("fromName", "Remote Controller");
            remoteOs = msg.optString("fromOs", "unknown");
            remoteId = msg.optString("fromId", "");

            String tok = msg.optString("token", "");
            String p = msg.optString("pin", "");
            String pw = msg.optString("password", "");
            boolean ok = false;
            boolean attended = "Internet ID".equals(route);
            if (!attended && allowToken && !tok.isEmpty() && tok.equals(token)) ok = true;
            else if (!attended && consumePin(p)) ok = true;
            else if (!attended && unattended && !pw.isEmpty() && verifyPassword(pw)) ok = true;

            if (ok) {
                approve(allowInput, allowFiles, allowFiles);
                return;
            }
            if (attended || askAccept) {
                sendJson(new JSONObject().put("t", "auth_pending"));
                _pending.put(sid, this);
                JSONObject req = new JSONObject();
                req.put("sid", sid);
                req.put("fromId", remoteId);
                req.put("name", remoteName);
                req.put("os", remoteOs);
                req.put("route", route);
                _ui.emit("incoming_request", req);
            } else if (unattended) {
                sendJson(new JSONObject().put("t", "auth_need_pw").put("hostName", alias));
            } else {
                sendJson(new JSONObject().put("t", "auth_deny").put("reason", "Host declined."));
                close();
            }
        }

        synchronized void approve(boolean input, boolean clip, boolean filesOk) {
            if (closed || authed) return;
            if (!ScreenCaptureService.isRunning()) {
                reject("Screen sharing stopped on the Android device.");
                return;
            }
            permInput = input && allowInput && RemoteControlService.isRunning();
            permClip = clip && allowFiles;
            permFiles = filesOk && allowFiles;
            authed = true;
            try {
                ScreenCaptureService cap = ScreenCaptureService.getInstance();
                int w = cap != null ? cap.getSrcW() : 720;
                int h = cap != null ? cap.getSrcH() : 1280;
                JSONObject perms = new JSONObject().put("input", permInput).put("clipboard", permClip).put("files", permFiles).put("sys", permInput);
                JSONObject host = new JSONObject().put("id", deskId).put("name", alias).put("os", "android").put("w", w).put("h", h).put("monitors", new JSONArray()).put("perms", perms);
                sendJson(new JSONObject().put("t", "auth_ok").put("sid", sid).put("host", host));
            } catch (Throwable ignored) {}
            emitClients();
            startStream();
        }

        void reject(String reason) {
            try { sendJson(new JSONObject().put("t", "auth_deny").put("reason", reason)); } catch (Throwable ignored) {}
            close();
        }

        private void startStream() {
            _pool.execute(() -> {
                ScreenCaptureService source = ScreenCaptureService.getInstance();
                byte[] lastSentRef = null;
                long lastSentAt = 0;
                while (_running.get() && authed && !closed && !ws.closed) {
                    ScreenCaptureService cap = ScreenCaptureService.getInstance();
                    if (cap == null || source != cap || !ScreenCaptureService.isRunning() ||
                            (permInput && !RemoteControlService.isRunning()) ||
                            System.nanoTime() - lastReceived > 30000000000L) {
                        endByHost();
                        return;
                    }
                    if (cap != null) {
                        byte[] jpeg = cap.getLatestJpeg();
                        long inFlight = frameSeq.get() - lastAck.get();
                        boolean stale = (System.currentTimeMillis() - lastSentAt) > 1600;
                        if (jpeg != null && (forceFrame || jpeg != lastSentRef || (stale && inFlight > 0)) && (inFlight < 2 || stale)) {
                            forceFrame = false;
                            lastSentRef = jpeg;
                            lastSentAt = System.currentTimeMillis();
                            long fid = frameSeq.incrementAndGet();
                            byte[] pkt = new byte[18 + jpeg.length];
                            pkt[0] = 0x01;
                            writeU32(pkt, 1, fid);
                            writeU16(pkt, 5, 0);
                            writeU16(pkt, 7, cap.getSrcW());
                            writeU16(pkt, 9, cap.getSrcH());
                            writeU16(pkt, 11, cap.getEncW());
                            writeU16(pkt, 13, cap.getEncH());
                            writeU16(pkt, 15, 68);
                            pkt[17] = 1;
                            System.arraycopy(jpeg, 0, pkt, 18, jpeg.length);
                            ws.sendBinary(pkt);
                        }
                    }
                    try { Thread.sleep(intervalMs); } catch (InterruptedException e) { break; }
                }
            });
        }

        private void handleMouseAsTouch(JSONObject msg) {
            if (!authed || !permInput || !RemoteControlService.isRunning()) return;
            RemoteControlService acc = RemoteControlService.getInstance();
            String e = msg.optString("e", "");
            double x = msg.optDouble("x", 0.5);
            double y = msg.optDouble("y", 0.5);
            int btn = msg.optInt("b", 0);
            if ("down".equals(e)) {
                if (btn == 2) { acc.executeAction("back"); return; }
                dragDown = true; dragStartX = x; dragStartY = y; lastX = x; lastY = y; dragDownAt = System.currentTimeMillis();
            } else if ("move".equals(e) && dragDown) {
                lastX = x; lastY = y;
            } else if ("up".equals(e) && dragDown) {
                dragDown = false;
                double dist = Math.hypot(x - dragStartX, y - dragStartY);
                long dur = Math.max(40, Math.min(800, System.currentTimeMillis() - dragDownAt));
                if (dist > 0.025) acc.performSwipe(dragStartX, dragStartY, x, y, dur);
                else acc.performTap(x, y, dur);
            } else if ("dbl".equals(e)) {
                acc.performTap(x, y, 50);
            } else if ("wheel".equals(e)) {
                acc.performScroll(x, y, msg.optInt("dy", 0));
            }
        }

        private void handleGesture(JSONObject msg) {
            if (!authed || !permInput || !RemoteControlService.isRunning()) return;
            RemoteControlService acc = RemoteControlService.getInstance();
            String e = msg.optString("e", "");
            if ("swipe".equals(e)) {
                acc.performSwipe(msg.optDouble("x", 0.5), msg.optDouble("y", 0.5),
                        msg.optDouble("x2", 0.5), msg.optDouble("y2", 0.5), msg.optLong("dur", 220));
            } else {
                acc.performTap(msg.optDouble("x", 0.5), msg.optDouble("y", 0.5), 60);
            }
        }

        private void startFile(JSONObject msg) {
            String tid = msg.optString("tid", "");
            String name = new File(msg.optString("name", "file.bin")).getName();
            if (tid.isEmpty()) return;
            try {
                File dir = new File(_ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "PulseDesk");
                dir.mkdirs();
                File f = new File(dir, name);
                files.put(tid, new FileState(name, f, new FileOutputStream(f)));
            } catch (Throwable ignored) {}
        }

        private void handleBinary(byte[] data) {
            if (!authed || !permFiles || data.length < 3 || data[0] != 0x02) return;
            int tidLen = data[1] & 0xFF;
            if (data.length < 2 + tidLen) return;
            String tid = new String(data, 2, tidLen, StandardCharsets.UTF_8);
            FileState fs = files.get(tid);
            if (fs != null) {
                try { fs.fos.write(data, 2 + tidLen, data.length - 2 - tidLen); } catch (Throwable ignored) {}
            }
        }

        private void endFile(String tid) {
            FileState fs = files.remove(tid);
            if (fs != null) {
                try { fs.fos.flush(); fs.fos.close(); } catch (Throwable ignored) {}
                _ui.toast("File received: " + fs.name, "ok");
            }
        }

        void endByHost() {
            try { sendJson(new JSONObject().put("t", "bye")); } catch (Exception ignored) {}
            close();
        }

        synchronized void close() {
            if (closed) return;
            closed = true;
            authed = false;
            for (FileState f : files.values()) { try { f.fos.close(); } catch (Throwable ignored) {} }
            files.clear();
            ws.close();
            _pending.remove(sid);
            _sessions.remove(sid);
            try { _ui.emit("incoming_cancel", new JSONObject().put("sid", sid)); } catch (Throwable ignored) {}
            emitClients();
        }
    }

    private static class FileState {
        final String name;
        final File file;
        final FileOutputStream fos;
        FileState(String n, File f, FileOutputStream o) { name = n; file = f; fos = o; }
    }

    public void respondIncoming(String sid, boolean accepted, String permsJson) {
        PeerSession s = _pending.remove(sid);
        if (s == null) return;
        if (!accepted) { s.reject("Rejected on Android device."); return; }
        boolean i = false, c = false, f = false;
        try {
            JSONObject d = new JSONObject(permsJson);
            i = d.optBoolean("input", true);
            c = d.optBoolean("clipboard", true);
            f = d.optBoolean("files", true);
        } catch (Throwable ignored) {}
        s.approve(i, c, f);
    }

    public void disconnectIncoming(String sid) {
        PeerSession s = _sessions.get(sid);
        if (s != null) _pool.execute(s::endByHost);
    }

    private void emitClients() {
        try {
            JSONArray arr = new JSONArray();
            for (PeerSession s : _sessions.values()) {
                if (s.authed) {
                    arr.put(new JSONObject().put("sid", s.sid).put("name", s.remoteName).put("os", s.remoteOs).put("route", s.route));
                }
            }
            _ui.emit("clients_changed", new JSONObject().put("__array", arr));
        } catch (Throwable ignored) {}
    }

    public String getClipboard() {
        try {
            ClipboardManager cm = (ClipboardManager) _ctx.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null && cm.hasPrimaryClip() && cm.getPrimaryClip().getItemCount() > 0) {
                CharSequence cs = cm.getPrimaryClip().getItemAt(0).coerceToText(_ctx);
                return cs != null ? cs.toString() : "";
            }
        } catch (Throwable ignored) {}
        return "";
    }

    public void setClipboard(String txt) {
        try {
            ClipboardManager cm = (ClipboardManager) _ctx.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) cm.setPrimaryClip(ClipData.newPlainText("PulseDesk", txt));
        } catch (Throwable ignored) {}
    }

    public void saveBase64File(String name, String base64, String mime) {
        try {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            String safe = new File(name != null ? name : "file.bin").getName();
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.Downloads.DISPLAY_NAME, safe);
                cv.put(MediaStore.Downloads.MIME_TYPE, mime != null && !mime.isEmpty() ? mime : "application/octet-stream");
                cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/PulseDesk");
                Uri uri = _ctx.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (uri != null) {
                    try (OutputStream os = _ctx.getContentResolver().openOutputStream(uri)) {
                        if (os != null) os.write(bytes);
                    }
                    return;
                }
            }
            File dir = new File(_ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "PulseDesk");
            dir.mkdirs();
            try (FileOutputStream fos = new FileOutputStream(new File(dir, safe))) {
                fos.write(bytes);
            }
        } catch (Throwable ignored) {}
    }

    private static void writeU32(byte[] b, int o, long v) {
        b[o] = (byte) ((v >> 24) & 0xFF);
        b[o + 1] = (byte) ((v >> 16) & 0xFF);
        b[o + 2] = (byte) ((v >> 8) & 0xFF);
        b[o + 3] = (byte) (v & 0xFF);
    }
    private static void writeU16(byte[] b, int o, int v) {
        b[o] = (byte) ((v >> 8) & 0xFF);
        b[o + 1] = (byte) (v & 0xFF);
    }
}
