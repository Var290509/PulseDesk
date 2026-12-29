'use strict';

/* PulseDesk Unified Client Engine & UI Controller
 * Works seamlessly inside:
 *  - Windows Desktop EXE (WebView2 + window.PulseNative)
 *  - Android APK (Android WebView + window.PulseNative)
 *  - Any Web Browser (Web Controller fallback mode)
 */

(function () {
  const $ = (id) => document.getElementById(id);
  const NATIVE = window.PulseNative || null;
  const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || window.innerWidth <= 680;
  if (IS_MOBILE) document.body.classList.add('is-mobile');

  const STORAGE_SAVED = 'pulsedesk_saved_v1';
  const STORAGE_RECENT = 'pulsedesk_recent_v1';
  const STORAGE_THEME = 'pulsedesk_theme_v1';
  const STORAGE_RELAYS = 'pulsedesk_relays_v1';

  const DEFAULT_ICE = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:global.stun.twilio.com:3478' }
  ];

  // ==================== STATE ====================
  let deviceInfo = {
    id: '000000000',
    name: 'Browser Client',
    os: 'web',
    version: '1.2.0',
    onlineState: 'connecting',
    lanIps: [],
    hostPort: 47891,
    pin: '------',
    token: '',
    tunnelState: 'off',
    tunnelUrl: '',
    cfAvailable: false,
    relays: [],
    turnUrl: '',
    settings: {
      askAccept: true,
      allowToken: true,
      allowInput: true,
      allowFiles: true,
      unattended: false,
      autoTunnel: false,
      autoStart: false,
      preset: 'auto',
      touchMode: 'direct',
      hostPort: 47891
    },
    android: { captureReady: false, accessReady: false }
  };

  let nearbyDevices = [];
  let savedDevices = loadJson(STORAGE_SAVED, []);
  let recentDevices = loadJson(STORAGE_RECENT, []);
  let activeIncomingClients = [];
  let pendingIncoming = null;

  // Active controller session state
  let sess = null;
  let qrStream = null;
  let qrScanRaf = 0;

  // ==================== HELPERS ====================
  function loadJson(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (_) {
      return fallback;
    }
  }
  function saveJson(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch (_) {}
  }

  function formatId(raw) {
    const d = String(raw || '').replace(/\D+/g, '');
    if (d.length === 9) return d.slice(0, 3) + ' ' + d.slice(3, 6) + ' ' + d.slice(6, 9);
    return raw || '--- --- ---';
  }
  function normalizeId(raw) {
    return String(raw || '').replace(/\D+/g, '');
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function formatBytes(n) {
    if (!n || n < 1024) return (n || 0) + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function timeAgo(ts) {
    if (!ts) return 'Recently';
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return 'Just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function toast(msg, kind) {
    const el = document.createElement('div');
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.textContent = msg;
    $('toastWrap').appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s';
      setTimeout(() => el.remove(), 260);
    }, 3000);
  }

  async function copyText(text, label) {
    if (!text) return;
    try {
      if (NATIVE && NATIVE.copyText) {
        NATIVE.copyText(String(text));
      } else if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(String(text));
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast((label || 'Copied') + '!', 'ok');
    } catch (_) {
      toast('Copy failed', 'err');
    }
  }

  function b64UrlEncode(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64UrlDecode(b64) {
    let s = b64.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function buildSmartToken() {
    const routes = [];
    if (deviceInfo.tunnelUrl) {
      let t = deviceInfo.tunnelUrl.trim().replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
      if (!t.endsWith('/ws')) t = t.replace(/\/+$/, '') + '/ws';
      routes.push(t);
    }
    const port = deviceInfo.hostPort || 47891;
    (deviceInfo.lanIps || []).forEach((ip) => {
      if (ip && ip !== '127.0.0.1') routes.push('ws://' + ip + ':' + port + '/ws');
    });
    if (routes.length === 0 && !NATIVE) {
      // Browser client mode fallback
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      routes.push(proto + '//' + location.host + '/ws');
    }
    const payload = {
      v: 1,
      id: normalizeId(deviceInfo.id),
      name: deviceInfo.name,
      os: deviceInfo.os,
      tok: deviceInfo.settings.allowToken ? (deviceInfo.token || '') : '',
      routes: routes,
      relays: deviceInfo.relays || []
    };
    return 'pd1:' + b64UrlEncode(JSON.stringify(payload));
  }

  function parseTarget(raw) {
    try { return parseAddress(raw); } catch (_) { return null; }
  }

  function parseAddress(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;

    if (s.startsWith('pd1:')) {
      try {
        if (s.length > 32768) return null;
        const obj = JSON.parse(b64UrlDecode(s.slice(4)));
        if (obj.v !== 1 || normalizeId(obj.id).length !== 9) return null;
        return {
          kind: 'smart',
          id: normalizeId(obj.id || ''),
          name: obj.name || formatId(obj.id),
          os: obj.os || 'unknown',
          tok: obj.tok || '',
          routes: Array.isArray(obj.routes) ? obj.routes : [],
          relays: Array.isArray(obj.relays) && obj.relays.length ? obj.relays : (deviceInfo.relays || [])
        };
      } catch (_) {
        return null;
      }
    }

    if (/^https?:\/\//i.test(s)) {
      let ws = s.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
      const u = new URL(ws);
      if (!u.pathname || u.pathname === '/') u.pathname = '/ws';
      return { kind: 'direct', name: u.host, routes: [u.toString()], relays: [] };
    }

    if (/^wss?:\/\//i.test(s)) {
      const u = new URL(s);
      if (!u.pathname || u.pathname === '/') u.pathname = '/ws';
      return { kind: 'direct', name: u.host, routes: [u.toString()], relays: [] };
    }

    // Try IPv4 or hostname with optional :port
    if (/^[a-zA-Z0-9.-]+(:\d{2,5})?$/.test(s) && (s.includes('.') || s.includes(':'))) {
      const hasPort = s.includes(':');
      const addr = hasPort ? s : (s + ':47891');
      const isCloud = /\.trycloudflare\.com$/i.test(s.split(':')[0]);
      const url = (isCloud ? 'wss://' : 'ws://') + (isCloud ? s.split(':')[0] : addr) + '/ws';
      return { kind: 'direct', name: s, routes: [url], relays: [] };
    }

    // Numeric 9-digit Desk ID
    const digits = normalizeId(s);
    if (digits.length === 9 && /^[\d -]+$/.test(s)) {
      const routes = [];
      const lanMatch = nearbyDevices.find((d) => normalizeId(d.id) === digits);
      if (lanMatch && lanMatch.wsUrl) routes.push(lanMatch.wsUrl);
      const relays = deviceInfo.relays || [];
      return {
        kind: 'id',
        id: digits,
        name: (lanMatch && lanMatch.name) || formatId(digits),
        os: (lanMatch && lanMatch.os) || 'unknown',
        routes: routes,
        relays: relays
      };
    }

    return null;
  }

  function classifyRoute(url) {
    if (!url) return { key: 'direct', label: 'Direct', color: 'ok' };
    if (/trycloudflare\.com/i.test(url)) return { key: 'tunnel', label: 'Edge Tunnel', color: 'tunnel' };
    if (/^ws:\/\/(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(url)) {
      return { key: 'lan', label: 'LAN Direct', color: 'ok' };
    }
    if (/\/relay/i.test(url)) return { key: 'relay', label: 'Relay', color: 'warn' };
    return { key: 'direct', label: 'Direct', color: 'p2p' };
  }

  function osIconSvg(os) {
    if (os === 'android') {
      return '<svg class="ico" viewBox="0 0 24 24" style="width:22px;height:22px"><rect x="6" y="3" width="12" height="18" rx="2.5"/><path d="M11 18h2"/></svg>';
    }
    return '<svg class="ico" viewBox="0 0 24 24" style="width:22px;height:22px"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 20h8M12 17v3"/></svg>';
  }

  // ==================== NATIVE BRIDGE CALLS ====================
  function nativeCall(method, ...args) {
    if (!NATIVE || typeof NATIVE[method] !== 'function') return null;
    try {
      const res = NATIVE[method](...args);
      if (typeof res === 'string' && (res.startsWith('{') || res.startsWith('['))) {
        try { return JSON.parse(res); } catch (_) { return res; }
      }
      return res;
    } catch (err) {
      console.warn('nativeCall failed', method, err);
      return null;
    }
  }

  function refreshDeviceInfo() {
    if (NATIVE) {
      const info = nativeCall('getDeviceInfo');
      if (info && typeof info === 'object') {
        deviceInfo = Object.assign({}, deviceInfo, info);
      }
    } else {
      // Browser-only controller mode
      deviceInfo.os = 'web';
      deviceInfo.id = deviceInfo.id !== '000000000' ? deviceInfo.id : ('9' + String(Math.floor(10000000 + Math.random() * 89999999)));
      deviceInfo.name = 'Web Browser';
      deviceInfo.relays = loadJson(STORAGE_RELAYS, []);
    }
    renderDeviceUI();
  }

  // Events pushed from native Windows C# or Android Java host
  window.__pulseEvent = function (type, payload) {
    let data = payload;
    if (typeof payload === 'string') {
      try { data = JSON.parse(payload); } catch (_) {}
    }
    switch (type) {
      case 'device_info':
        if (data && typeof data === 'object') {
          deviceInfo = Object.assign({}, deviceInfo, data);
          renderDeviceUI();
        }
        break;
      case 'tunnel_status':
        deviceInfo.tunnelState = data.state || 'off';
        deviceInfo.tunnelUrl = data.url || '';
        if (data.cfAvailable !== undefined) deviceInfo.cfAvailable = data.cfAvailable;
        if (data.msg) toast(data.msg, data.state === 'error' ? 'err' : (data.state === 'online' ? 'ok' : ''));
        renderDeviceUI();
        break;
      case 'lan_devices':
        nearbyDevices = Array.isArray(data) ? data : [];
        renderNearby();
        break;
      case 'incoming_request':
        showIncomingModal(data);
        break;
      case 'incoming_cancel':
        if (pendingIncoming && pendingIncoming.sid === data.sid) {
          pendingIncoming = null;
          closeModal('modalIncoming');
        }
        break;
      case 'clients_changed':
        activeIncomingClients = Array.isArray(data) ? data : [];
        renderClientsBadge();
        break;
      case 'network_changed':
        if (sess && sess.target) {
          toast('Network changed — checking fastest route...', '');
          if (!sess.ws || sess.ws.readyState !== WebSocket.OPEN) {
            attemptReconnect(true);
          } else {
            sendJson({ t: 'ping', ts: Date.now() });
          }
        }
        break;
      case 'android_status':
        deviceInfo.android = Object.assign({}, deviceInfo.android, data);
        renderDeviceUI();
        break;
      case 'diag_result':
        renderDiagnostics(data);
        break;
      case 'toast':
        toast(data.msg || String(data), data.kind || '');
        break;
    }
  };

  // ==================== RENDERING ====================
  function internetEnabled() {
    return Boolean(NATIVE && deviceInfo.settings.onlineAccess !== false && /^[1-9]\d{8}$/.test(deviceInfo.id));
  }

  function renderOnlineStatus() {
    $('onlineCard').hidden = !NATIVE;
    if (!NATIVE) {
      $('rbOnlineVal').textContent = 'App only';
      $('globalStatusText').textContent = 'Controller';
      return;
    }
    $('setOnline').checked = internetEnabled();
    const state = internetEnabled() ? deviceInfo.onlineState : 'off';
    const label = {online:'ID online', retrying:'ID reconnecting', connecting:'Connecting ID',
      off:'Internet ID off', conflict:'ID in use', unavailable:'ID unavailable'};
    const active = state === 'online';
    $('rbOnline').classList.toggle('on',active);
    $('rbOnlineVal').textContent = active ? 'Online' : state === 'off' ? 'Off' : label[state] || 'Connecting';
    $('globalStatusPill').className = 'status-pill ' + (active ? 'ok' : state === 'off' ? '' : 'warn');
    $('globalStatusText').textContent = label[state] || 'Connecting ID';
    $('globalStatusDot').className = 'live-dot ' + (active ? 'pulse' : state === 'off' ? 'off' : 'warn');
    $('onlineDetails').textContent = 'PeerJS Cloud helps devices find each other. Screen and input travel directly over WebRTC. The host approves every internet ID request. Turn off to stop these sessions.';
    $('tunnelBar').style.display = deviceInfo.tunnelState === 'online' ? '' : 'none';
  }

  function renderDeviceUI() {
    const osName = deviceInfo.os === 'windows' ? 'Windows' : (deviceInfo.os === 'android' ? 'Android' : 'Web Client');
    $('platformBadge').textContent = osName;
    document.body.classList.toggle('controller-only', !NATIVE);
    $('tunnelSettings').hidden = deviceInfo.os !== 'windows';
    $('setAutoTunnel').closest('.setting-row').hidden = deviceInfo.os !== 'windows';
    $('hostDot').className = 'live-dot ' + (deviceInfo.os === 'android' && !deviceInfo.android.captureReady ? 'off' : 'pulse');
    $('rbLan').classList.toggle('on', Boolean(deviceInfo.lanIps.length));
    $('myDeskId').textContent = formatId(deviceInfo.id);
    $('setDeskIdText').textContent = formatId(deviceInfo.id);
    $('deviceAliasChip').textContent = deviceInfo.name || osName;
    $('myPinChip').textContent = 'PIN: ' + (deviceInfo.pin || '------');

    const lanText = (deviceInfo.lanIps && deviceInfo.lanIps.length)
      ? deviceInfo.lanIps[0] + ':' + deviceInfo.hostPort
      : (NATIVE ? 'LAN: No Wi-Fi' : 'Controller Mode');
    $('lanIpChip').textContent = lanText;
    $('rbLanVal').textContent = (deviceInfo.lanIps && deviceInfo.lanIps.length) ? 'Ready' : (NATIVE ? 'Offline' : 'Browser');

    // Tunnel UI
    const ts = deviceInfo.tunnelState || 'off';
    const tDot = $('tunnelDot');
    const tUrl = $('tunnelUrlText');
    const tBtn = $('btnToggleTunnel');
    const netBtn = $('btnNetStartTunnel');
    const cfChip = $('cfStatusChip');

    tDot.className = 'live-dot ' + (ts === 'online' ? 'tunnel pulse' : (ts === 'starting' || ts === 'downloading' ? 'warn pulse' : 'off'));
    if (ts === 'online') {
      tUrl.textContent = deviceInfo.tunnelUrl || 'Connected';
      $('netTunnelUrl').value = deviceInfo.tunnelUrl || '';
      tBtn.textContent = 'Stop';
      tBtn.className = 'btn btn-sm btn-danger';
      netBtn.textContent = 'Stop Tunnel';
      cfChip.textContent = 'Online';
      cfChip.className = 'chip tunnel';
    } else if (ts === 'starting' || ts === 'downloading') {
      tUrl.textContent = ts === 'downloading' ? 'Downloading official cloudflared...' : 'Establishing encrypted Cloudflare Edge tunnel...';
      tBtn.textContent = 'Starting...';
      tBtn.className = 'btn btn-sm btn-secondary';
      netBtn.textContent = 'Starting...';
      cfChip.textContent = ts === 'downloading' ? 'Downloading' : 'Connecting';
      cfChip.className = 'chip warn';
    } else {
      tUrl.textContent = deviceInfo.os === 'windows'
        ? (deviceInfo.cfAvailable ? 'Start a temporary tunnel to this PC' : 'Download cloudflared and start a tunnel')
        : (deviceInfo.os === 'android' ? 'Use Relay Servers or connect to a PC tunnel' : 'Available on Windows Desktop app');
      $('netTunnelUrl').value = '';
      tBtn.textContent = 'Enable';
      tBtn.className = 'btn btn-sm btn-primary';
      netBtn.textContent = 'Start Tunnel';
      cfChip.textContent = deviceInfo.cfAvailable ? 'Ready' : (deviceInfo.os === 'windows' ? 'Not Installed' : 'Desktop Only');
      cfChip.className = 'chip';
    }

    $('btnNetInstallCf').style.display = (deviceInfo.os === 'windows' && !deviceInfo.cfAvailable) ? '' : 'none';
    if (!NATIVE || deviceInfo.os === 'android') {
      $('tunnelBar').style.display = deviceInfo.os === 'android' ? 'none' : 'flex';
      if (!NATIVE) $('btnToggleTunnel').disabled = true;
    }

    // Relays UI
    const relays = deviceInfo.relays || [];
    $('rbRelay').className = relays.length ? 'route-box on' : 'route-box';
    $('rbRelayVal').textContent = relays.length ? (relays.length + (relays.length === 1 ? ' Node' : ' Nodes')) : 'Optional';
    if (document.activeElement !== $('relayUrlsInput')) {
      $('relayUrlsInput').value = relays.join('\n');
    }
    PulseInternet.configure(internetEnabled() ? deviceInfo.id : '', deviceInfo.hostPort, DEFAULT_ICE, state => {
      deviceInfo.onlineState = state;
      renderOnlineStatus();
    });
    renderOnlineStatus();
    // Settings inputs
    const st = deviceInfo.settings || {};
    if (document.activeElement !== $('setAlias')) $('setAlias').value = deviceInfo.name || '';
    $('setAutoStart').checked = Boolean(st.autoStart);
    $('setAutoTunnel').checked = Boolean(st.autoTunnel);
    $('setUnattended').checked = Boolean(st.unattended);
    $('setAskAccept').checked = st.askAccept !== false;
    $('setAllowToken').checked = st.allowToken !== false;
    document.querySelector('.link-note').textContent = st.allowToken
      ? 'Share privately. Anyone with your link or QR code can connect automatically.'
      : 'Automatic link access is off. New callers need approval or credentials.';
    $('setAllowInput').checked = st.allowInput !== false;
    $('setAllowFiles').checked = st.allowFiles !== false;
    $('setQualityPreset').value = st.preset || 'auto';
    $('setTouchMode').value = st.touchMode || 'direct';
    if (document.activeElement !== $('setHostPort')) $('setHostPort').value = st.hostPort || deviceInfo.hostPort || 47891;
    $('rowStartWin').style.display = deviceInfo.os === 'windows' ? '' : 'none';

    // Android-specific banners & cards
    const isAnd = deviceInfo.os === 'android';
    $('androidBanner').style.display = isAnd ? '' : 'none';
    $('androidSettingsCard').style.display = isAnd ? '' : 'none';
    if (isAnd && deviceInfo.android) {
      const cap = Boolean(deviceInfo.android.captureReady);
      const acc = Boolean(deviceInfo.android.accessReady);
      const chip = $('androidHostChip');
      if (cap && acc) {
        chip.textContent = 'Ready to Host';
        chip.className = 'chip ok';
      } else {
        chip.textContent = cap ? 'View Only' : 'Setup Needed';
        chip.className = 'chip warn';
      }
      $('btnAndroidCapture').textContent = cap ? 'Stop capture' : 'Enable Capture';
      $('btnAndroidCapture').className = 'btn btn-sm ' + (cap ? 'btn-ok' : 'btn-primary');
      $('btnAndroidAccess').textContent = acc ? 'Control settings' : 'Enable Control';
      $('btnAndroidAccess').className = 'btn btn-sm ' + (acc ? 'btn-ok' : 'btn-primary');
      $('btnAndCapSettings').textContent = cap ? 'Stop' : 'Enable';
      $('andCapDesc').textContent = cap ? 'Screen sharing service is running live.' : 'Required to stream your Android screen.';
      $('andAccDesc').textContent = acc ? 'Accessibility touch & key injection is enabled.' : 'Required for remote tap, swipe, Back, Home & typing.';
    }

    renderRecent();
    renderSaved();
  }

  function renderNearby() {
    const grid = $('nearbyGrid');
    $('nearbyCount').textContent = String(nearbyDevices.length);
    if (!nearbyDevices.length) {
      grid.innerHTML = '<div class="empty-state">Open PulseDesk on another device on this Wi-Fi to see it here.</div>';
      return;
    }
    grid.innerHTML = nearbyDevices.map((d, i) => `
      <div class="device-card" data-nearby="${i}">
        <div class="device-card-top">
          <div class="device-thumb">${osIconSvg(d.os)}<span class="os-dot"></span></div>
          <div class="device-info">
            <div class="device-name">${escapeHtml(d.name || 'Device')}</div>
            <div class="device-id">${escapeHtml(formatId(d.id))}</div>
          </div>
        </div>
        <div class="device-footer">
          <span style="color:var(--ok);font-weight:600">LAN Direct · ${escapeHtml(d.ip || '')}</span>
          <span>Connect →</span>
        </div>
      </div>
    `).join('');
    grid.querySelectorAll('[data-nearby]').forEach((el) => {
      el.addEventListener('click', () => {
        const d = nearbyDevices[Number(el.dataset.nearby)];
        if (d) {
          startConnection({
            kind: 'direct',
            id: normalizeId(d.id),
            name: d.name || formatId(d.id),
            os: d.os || 'unknown',
            routes: [d.wsUrl || ('ws://' + d.ip + ':' + (d.port || 47891) + '/ws')],
            relays: deviceInfo.relays || []
          });
        }
      });
    });
  }

  function renderRecent() {
    const grid = $('recentGrid');
    if (!recentDevices.length) {
      grid.innerHTML = '<div class="empty-state">Devices you connect to will appear here.</div>';
      return;
    }
    grid.innerHTML = recentDevices.slice(0, 8).map((d, i) => `
      <div class="device-card" data-recent="${i}">
        <div class="device-card-top">
          <div class="device-thumb">${osIconSvg(d.os)}<span class="os-dot"></span></div>
          <div class="device-info">
            <div class="device-name">${escapeHtml(d.name || formatId(d.id))}</div>
            <div class="device-id">${escapeHtml(d.id ? formatId(d.id) : (d.label || 'Direct'))}</div>
          </div>
        </div>
        <div class="device-footer">
          <span>${escapeHtml(d.lastRoute || 'SmartLink')}</span>
          <span>${escapeHtml(timeAgo(d.ts))}</span>
        </div>
      </div>
    `).join('');
    grid.querySelectorAll('[data-recent]').forEach((el) => {
      el.addEventListener('click', () => {
        const d = recentDevices[Number(el.dataset.recent)];
        if (d && d.rawTarget) {
          $('remoteTargetInput').value = d.rawTarget;
          connectFromInput();
        }
      });
    });
  }

  function renderSaved() {
    const grid = $('savedGrid');
    const q = ($('deviceSearchInput').value || '').trim().toLowerCase();
    const list = savedDevices.filter((d) =>
      !q || (d.name || '').toLowerCase().includes(q) || (d.target || '').toLowerCase().includes(q) || (d.tag || '').toLowerCase().includes(q)
    );
    if (!list.length) {
      grid.innerHTML = '<div class="empty-state">Save a device to connect to it again from here.</div>';
      return;
    }
    grid.innerHTML = list.map((d, i) => `
      <div class="device-card" data-saved-connect="${escapeHtml(d.target)}">
        <div class="device-card-top">
          <div class="device-thumb">${osIconSvg(d.os)}</div>
          <div class="device-info">
            <div class="device-name">${escapeHtml(d.name)}</div>
            <div class="device-id">${escapeHtml(d.target.startsWith('pd1:') ? 'Smart Link Token' : d.target)}</div>
          </div>
          <button class="icon-btn danger" data-saved-del="${i}" title="Remove">
            <svg class="ico" viewBox="0 0 24 24" style="width:15px;height:15px"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>
          </button>
        </div>
        <div class="device-footer">
          <span>${escapeHtml(d.tag || 'Saved')}</span>
          <span>Connect →</span>
        </div>
      </div>
    `).join('');
    grid.querySelectorAll('[data-saved-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        savedDevices.splice(savedDevices.indexOf(list[Number(btn.dataset.savedDel)]), 1);
        saveJson(STORAGE_SAVED, savedDevices);
        renderSaved();
      });
    });
    grid.querySelectorAll('[data-saved-connect]').forEach((card) => {
      card.addEventListener('click', () => {
        const parsed = parseTarget(card.dataset.savedConnect);
        if (parsed) startConnection(parsed, card.dataset.savedConnect);
      });
    });
  }

  function renderClientsBadge() {
    const btn = $('btnActiveClients');
    if (activeIncomingClients.length > 0) {
      btn.style.display = '';
      $('activeClientsCount').textContent = activeIncomingClients.length + ' Connected';
    } else {
      btn.style.display = 'none';
    }
    const list = $('clientsList');
    list.innerHTML = activeIncomingClients.map((c) => `
      <div class="diag-item">
        <div>
          <div style="font-weight:700">${escapeHtml(c.name || 'Controller')}</div>
          <div style="font-size:11.5px;color:var(--text-muted)">${escapeHtml(c.os || '')} · ${escapeHtml(c.route || 'Direct')}</div>
        </div>
        <button class="btn btn-danger btn-sm" data-kick="${escapeHtml(c.sid)}">Kick</button>
      </div>
    `).join('') || '<div style="font-size:12.5px;color:var(--text-muted)">No active incoming sessions.</div>';
    list.querySelectorAll('[data-kick]').forEach((b) => {
      b.addEventListener('click', () => nativeCall('disconnectIncoming', b.dataset.kick));
    });
  }

  function addRecent(rawTarget, targetObj, routeLabel) {
    if (sess.routeInfo.key === 'online') rawTarget = targetObj.id;
    // A Smart Link is a bearer credential. Session history stores a route, not its token.
    if (rawTarget.startsWith('pd1:')) {
      rawTarget = sess.routeInfo.key === 'relay' ? targetObj.id : sess.routeUrl;
    }
    const key = targetObj.id || rawTarget;
    recentDevices = recentDevices.filter((x) => (x.id || x.rawTarget) !== key);
    recentDevices.unshift({
      id: targetObj.id || '',
      name: targetObj.name || formatId(targetObj.id || rawTarget),
      os: targetObj.os || 'unknown',
      rawTarget: rawTarget,
      lastRoute: routeLabel,
      ts: Date.now()
    });
    recentDevices = recentDevices.slice(0, 16);
    saveJson(STORAGE_RECENT, recentDevices);
    renderRecent();
  }

  // ==================== INCOMING REQUEST MODAL ====================
  function showIncomingModal(data) {
    if (pendingIncoming && pendingIncoming.sid !== data.sid) {
      nativeCall('respondIncoming', data.sid, false, '{}');
      return;
    }
    pendingIncoming = data;
    $('incCallerName').textContent = data.name || 'Incoming Controller';
    $('incCallerMeta').textContent = 'ID: ' + formatId(data.fromId || '') + ' · ' + (data.os || 'Unknown') + ' · ' + (data.route || 'Direct');
    $('incPermInput').disabled = !deviceInfo.settings.allowInput || (deviceInfo.os === 'android' && !deviceInfo.android.accessReady);
    $('incPermInput').checked = !$('incPermInput').disabled;
    $('incPermClip').disabled = $('incPermFiles').disabled = !deviceInfo.settings.allowFiles;
    $('incPermClip').checked = data.route !== 'Internet ID' && deviceInfo.settings.allowFiles !== false;
    $('incPermFiles').checked = data.route !== 'Internet ID' && deviceInfo.settings.allowFiles !== false;
    openModal('modalIncoming');
  }

  // ==================== MODALS & TABS ====================
  function openModal(id) { $(id).classList.add('active'); }
  function closeModal(id) { $(id).classList.remove('active'); }

  document.querySelectorAll('[data-close]').forEach((el) => {
    el.addEventListener('click', () => closeModal(el.dataset.close));
  });

  document.querySelectorAll('.nav-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll('.nav-btn[data-tab]').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
      btn.classList.add('active');
      $('view-' + tab).classList.add('active');
    });
  });

  // Theme toggle
  function applyTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    saveJson(STORAGE_THEME, t);
  }
  applyTheme(loadJson(STORAGE_THEME, 'dark'));
  $('themeToggle').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // ==================== QR CODE SHARE & SCAN ====================
  function openQrShare() {
    const link = buildSmartToken();
    $('qrShareLink').value = link;
    const box = $('qrShareContainer');
    box.innerHTML = '';
    try {
      if (typeof qrcode === 'function') {
        const qr = qrcode(0, 'M');
        qr.addData(link);
        qr.make();
        box.innerHTML = qr.createSvgTag(4, 2);
      } else {
        box.textContent = 'QR library unavailable';
      }
    } catch (e) {
      box.textContent = 'Smart Link too long for QR — use Copy Smart Link.';
    }
    openModal('modalQrShare');
  }

  async function openQrScanner() {
    openModal('modalQrScan');
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        toast('Camera not available — use "From Image".', '');
        return;
      }
      qrStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const video = $('qrVideo');
      video.srcObject = qrStream;
      await video.play();
      const canvas = $('qrScanCanvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const tick = () => {
        if (!qrStream) return;
        if (video.readyState === video.HAVE_ENOUGH_DATA && typeof jsQR === 'function') {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(img.data, img.width, img.height);
          if (code && code.data) {
            stopQrScanner();
            $('remoteTargetInput').value = code.data;
            toast('QR scanned! Connecting...', 'ok');
            connectFromInput();
            return;
          }
        }
        qrScanRaf = requestAnimationFrame(tick);
      };
      qrScanRaf = requestAnimationFrame(tick);
    } catch (e) {
      toast('Camera permission denied — use "From Image".', 'err');
    }
  }

  function stopQrScanner() {
    if (qrScanRaf) cancelAnimationFrame(qrScanRaf);
    qrScanRaf = 0;
    if (qrStream) {
      qrStream.getTracks().forEach((t) => t.stop());
      qrStream = null;
    }
    $('qrVideo').srcObject = null;
    closeModal('modalQrScan');
  }

  $('btnQrUpload').addEventListener('click', () => $('qrImageInput').click());
  $('qrImageInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => {
      const c = $('qrScanCanvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height);
      if (typeof jsQR === 'function') {
        const res = jsQR(data.data, data.width, data.height);
        if (res && res.data) {
          stopQrScanner();
          $('remoteTargetInput').value = res.data;
          toast('QR read from image! Connecting...', 'ok');
          connectFromInput();
          return;
        }
      }
      toast('No QR code found in image.', 'err');
    };
    img.src = URL.createObjectURL(file);
  });

  // ==================== DIAGNOSTICS ====================
  function renderDiagnostics(results) {
    const list = $('diagList');
    if (!Array.isArray(results) || !results.length) {
      list.innerHTML = '<div class="diag-item"><span>No diagnostics returned.</span></div>';
      return;
    }
    list.innerHTML = results.map((r) => `
      <div class="diag-item">
        <span>${escapeHtml(r.name)}</span>
        <strong style="color:${r.ok ? 'var(--ok)' : 'var(--warn)'}">${escapeHtml(r.detail)}</strong>
      </div>
    `).join('');
  }

  async function runDiagnostics() {
    const list = $('diagList');
    list.innerHTML = '<div class="diag-item"><span>Probing routes...</span></div>';
    const results = [];

    // Probe local LAN
    results.push({
      name: 'Local LAN Interfaces',
      ok: Boolean(deviceInfo.lanIps && deviceInfo.lanIps.length),
      detail: (deviceInfo.lanIps && deviceInfo.lanIps.length) ? deviceInfo.lanIps.join(', ') : (NATIVE ? 'None detected' : 'Browser client')
    });

    if (deviceInfo.tunnelState && deviceInfo.tunnelState !== 'off') results.push({
      name: 'Global Edge Tunnel',
      ok: deviceInfo.tunnelState === 'online',
      detail: deviceInfo.tunnelState === 'online' ? 'Online (' + deviceInfo.tunnelUrl + ')' : 'Offline'
    });

    if (NATIVE) {
      results.push({name:'Internet ID', ok:deviceInfo.onlineState === 'online',
        detail:$('globalStatusText').textContent});
    }
    // Probe each configured Relay server via WebSocket ping
    const relays = deviceInfo.relays || [];
    for (const r of relays) {
      const res = await probeWs(r);
      results.push({ name: 'Relay: ' + r, ok: res.ok, detail: res.detail });
    }


    // Probe STUN ICE availability via RTCPeerConnection
    if (window.RTCPeerConnection) {
      const stunOk = await probeStun();
      results.push({ name: 'WebRTC Multi-STUN ICE', ok: stunOk.ok, detail: stunOk.detail });
    }

    renderDiagnostics(results);
  }

  function probeWs(url) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      let done = false;
      const finish = (ok, detail) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { ws.close(); } catch (_) {}
        resolve({ ok, detail });
      };
      let ws;
      const timer = setTimeout(() => finish(false, 'Timeout'), 4500);
      try {
        ws = new WebSocket(url);
        ws.onopen = () => {
          const ms = Math.round(performance.now() - t0);
          finish(true, ms + ' ms');
        };
        ws.onerror = () => finish(false, 'Unreachable');
      } catch (e) {
        finish(false, 'Invalid URL');
      }
    });
  }

  function probeStun() {
    return new Promise((resolve) => {
      const t0 = performance.now();
      let done = false;
      let pc;
      const finish = (ok, detail) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { if (pc) pc.close(); } catch (_) {}
        resolve({ ok, detail });
      };
      const timer = setTimeout(() => finish(false, 'No srflx candidate (firewall/offline)'), 4000);
      try {
        pc = new RTCPeerConnection({ iceServers: DEFAULT_ICE });
        pc.createDataChannel('probe');
        pc.onicecandidate = (ev) => {
          if (ev.candidate && ev.candidate.candidate && ev.candidate.candidate.includes('typ srflx')) {
            finish(true, 'Public NAT mapped (' + Math.round(performance.now() - t0) + ' ms)');
          }
        };
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => finish(false, 'Offer error'));
      } catch (_) {
        finish(false, 'Unsupported');
      }
    });
  }

  // ==================== SMARTLINK MULTI-PATH RACER ====================
  function connectFromInput() {
    const raw = $('remoteTargetInput').value.trim();
    if (!raw) {
      toast('Enter a Desk ID, IP, Tunnel URL, or Smart Link.', 'err');
      return;
    }
    const target = parseTarget(raw);
    if (!target) {
      toast('Invalid Desk ID or address format.', 'err');
      return;
    }
    if (target.id === normalizeId(deviceInfo.id)) {
      toast('Enter the Desk ID shown on the other device.', 'err');
      return;
    }
    if (target.kind === 'id' && !target.routes.length && !target.relays.length && !internetEnabled()) {
      toast('ID unavailable. Check the other device and internet access in Network.', 'err');
      return;
    }
    startConnection(target, raw);
  }

  function openSessionUI(title, sub) {
    $('overlayRetry').style.display = 'none';
    $('sessionView').classList.add('active');
    $('sessionOverlay').classList.add('active');
    $('overlaySpinner').style.display = '';
    $('overlayAuthForm').style.display = 'none';
    $('overlayTitle').textContent = title || 'Connecting...';
    $('overlaySub').textContent = sub || 'Racing available routes for lowest latency.';
    closeDrawer();
  }

  function startConnection(target, rawTarget) {
    endSession(true);

    sess = {
      target: target,
      rawTarget: rawTarget || (target.routes[0] || target.id || ''),
      ws: null,
      routeUrl: '',
      routeInfo: { key: 'direct', label: 'Direct', color: 'ok' },
      authed: false,
      ready: false,
      viewPreference: false,
      userEnded: false,
      reconnecting: false,
      reconnectAttempt: 0,
      reconnectTimer: null,
      pingTimer: null,
      statsTimer: null,
      racers: [],
      hostMeta: { w: 1280, h: 720, os: target.os || 'windows', monitors: [] },
      perms: { input: true, clipboard: true, files: true },
      viewOnly: false,
      touchMode: (deviceInfo.settings && deviceInfo.settings.touchMode) || 'direct',
      activeMon: 0,
      preset: (deviceInfo.settings && deviceInfo.settings.preset) || 'auto',
      lastAdaptiveCfg: 0,
      rttMs: 0,
      rttHistory: [],
      frameCount: 0,
      byteCount: 0,
      lastStatsTs: performance.now(),
      fps: 0,
      bps: 0,
      zoom: 1,
      panX: 0,
      panY: 0,
      cursorX: 0.5,
      cursorY: 0.5,
      mods: { ctrl: false, alt: false, shift: false, meta: false },
      incomingFiles: new Map(),
      lastClipSent: '',
      decoding: false,
      pendingFrame: null,
      encW: 0,
      encH: 0,
      pc: null,
      dc: null,
      rtcActive: false
    };

    canvas.width = 0;
    canvas.style.transform = '';
    $('sbRtt').textContent = '– ms';
    $('sbFps').textContent = '– fps';
    document.querySelector('.session-tools').scrollLeft = 0;
    $('sbTouchLabel').textContent = sess.touchMode === 'trackpad' ? 'Trackpad' : 'Touch';
    $('stPresetSelect').value = sess.preset;
    $('chatMessages').innerHTML = '';
    $('fileTransferList').innerHTML = '<div style="font-size:12px;color:var(--text-muted);text-align:center;padding:18px">No transfers yet.</div>';

    openSessionUI('Connecting to ' + (target.name || formatId(target.id)) + '...', 'Checking which route can reach the remote device.');
    raceAndConnect();
  }

  function closeSocket(ws) {
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try { ws.close(); } catch (_) {}
  }

  function cleanupRacers(winner) {
    clearTimeout(sess.raceTimer);
    sess.racers.forEach(ws => { if (ws !== winner) closeSocket(ws); });
    sess.racers = [];
  }

  function raceAndConnect() {
    const s = sess;
    if (!s || s.userEnded) return;
    cleanupRacers();
    const target = s.target;
    const lan = nearbyDevices.find(d => normalizeId(d.id) === target.id);
    const routes = new Set(target.routes);
    if (lan && lan.wsUrl) routes.add(lan.wsUrl);
    const candidates = [...routes].map(url => ({url, relay: false}));
    if (target.id) {
      for (const url of new Set(target.relays)) candidates.push({url, relay:true});
      if (internetEnabled()) candidates.push({url:'webrtc', online:true});
    }
    let remaining = candidates.length;
    if (!remaining) {
      showOverlayError('No routes available', 'Check that both apps show ID online, or use a local address.');
      return;
    }
    const race = s.racers;
    const current = () => sess === s && !s.userEnded && s.racers === race;
    const finish = reason => {
      if (!current()) return;
      cleanupRacers();
      if (s.reconnecting) scheduleReconnect();
      else showOverlayError('Unable to connect', reason);
    };
    s.raceTimer = setTimeout(() => finish('No direct route. Check that both apps show ID online. Some networks block direct connections.'), candidates.some(c => c.online) ? 18000 : 9500);

    function dial({url, relay, online}) {
      if (!current()) return;
      let ws, failed = false;
      const fail = reason => {
        if (failed || !current()) return;
        failed = true;
        if (ws) closeSocket(ws);
        if (--remaining === 0) finish(reason);
      };
      try {
        ws = online ? PulseInternet.dial(target.id) : new WebSocket(url);
        race.push(ws);
      } catch (_) { fail('Invalid network address.'); return; }
      const route = online ? {key:'online', label:'Internet ID', color:'ok'} : relay ? {key: 'relay', label: 'Relay', color: 'warn'} : classifyRoute(url);
      const probe = Date.now();
      let probing = false;
      const ping = () => {
        probing = true;
        ws.send(JSON.stringify({t: 'ping', ts: probe}));
      };
      ws.onopen = () => {
        if (online) return; // Wait for the attended host socket to be ready.
        else if (relay) ws.send(JSON.stringify({ t: 'dial', target: target.id,
          fromId: normalizeId(deviceInfo.id), fromName: deviceInfo.name, fromOs: deviceInfo.os }));
        else ping();
      };
      ws.onmessage = ev => {
        if (!current() || failed) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch (_) { return; }
        if (!msg) return;
        if ((relay || online) && msg.t === 'pipe_ready') return ping();
        if (msg.t === 'dial_fail' || msg.t === 'relay_closed') return fail(msg.reason || 'Relay unavailable.');
        // A TCP upgrade alone does not prove that a working host is at the other end.
        if (!probing || msg.t !== 'pong' || msg.ts !== probe) return;
        if (target.id && msg.id && normalizeId(msg.id) !== target.id) return fail('Desk ID changed. Request a new link.');
        cleanupRacers(ws);
        s.ws = ws;
        s.routeUrl = url;
        s.routeInfo = route;
        attachSessionSocket(ws);
        sendHello();
      };
      ws.onerror = ws.onclose = () => fail(online
        ? 'Device unavailable. Check the 9-digit ID and make sure both apps show ID online.'
        : 'Cannot reach the device via ' + route.label + '. Check the address and network.');
    }
    candidates.forEach(candidate => dial(candidate));
  }

  function showOverlayError(title, sub) {
    stopTimers();
    sess.userEnded = true;
    sess.ready = sess.authed = false;
    if (sess.ws) closeSocket(sess.ws);
    $('overlayRetry').style.display = title === 'Access Denied' ? 'none' : '';
    $('sessionOverlay').classList.add('active');
    $('overlaySpinner').style.display = 'none';
    $('overlayAuthForm').style.display = 'none';
    $('overlayTitle').textContent = title;
    $('overlaySub').textContent = sub;
  }

  function attachSessionSocket(ws) {
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev) => {
      if (!sess || sess.ws !== ws || sess.userEnded) return;
      sess.lastRx = Date.now();
      if (ev.data instanceof ArrayBuffer) {
        handleBinaryPacket(ev.data);
      } else if (typeof ev.data === 'string') {
        handleJsonPacket(ev.data);
      }
    };
    ws.onclose = () => {
      if (!sess || sess.userEnded) return;
      if (sess.ws === ws) {
        stopTimers();
        if (sess.authed || sess.reconnecting) {
          attemptReconnect(false);
        } else {
          showOverlayError('Disconnected', 'Connection was closed before authentication completed.');
        }
      }
    };
    ws.onerror = () => {};
  }

  function sendHello(extra) {
    if (!sess) return;
    const s = sess;
    clearTimeout(s.authTimer);
    s.authTimer = setTimeout(() => {
      if (sess === s && !s.authed) showOverlayError('Request timed out', 'Try again when the host is ready.');
    }, 60000);
    sendJson(Object.assign({
      t: 'hello',
      proto: 1,
      fromId: normalizeId(deviceInfo.id),
      fromName: deviceInfo.name,
      fromOs: deviceInfo.os,
      mode: 'control',
      token: sess.routeInfo.key === 'online' ? '' : sess.target.tok || '',
      route: sess.routeInfo.label
    }, extra || {}));
  }

  function sendJson(obj) {
    if (!sess) return false;
    if (!sess.ready && ['mouse','gesture','key','text','hotkey'].includes(obj.t)) return false;
    const str = JSON.stringify(obj);
    if (sess.dc && sess.dc.readyState === 'open' && sess.rtcActive && obj.t !== 'ping' && obj.t !== 'pong') {
      try { sess.dc.send(str); return true; } catch (_) {}
    }
    if (sess.ws && sess.ws.readyState === WebSocket.OPEN) {
      try { sess.ws.send(str); return true; } catch (_) {}
    }
    return false;
  }

  function sendBinary(buf) {
    if (!sess) return false;
    if (sess.ws && sess.ws.readyState === WebSocket.OPEN) {
      try { sess.ws.send(buf); return true; } catch (_) {}
    }
    return false;
  }

  function handleJsonPacket(text) {
    if (!sess) return;
    let msg;
    try { msg = JSON.parse(text); } catch (_) { return; }

    if (!msg || (!sess.authed && !['auth_ok','auth_pending','auth_need_pw','auth_deny','relay_closed','bye'].includes(msg.t))) return;
    if (sess.authed && String(msg.t).startsWith('auth_')) return;
    switch (msg.t) {
      case 'auth_ok':
        if (sess.target.id && normalizeId(msg.host?.id) !== sess.target.id) {
          showOverlayError('Desk ID changed', 'Ask the host for an updated link.');
          return;
        }
        clearTimeout(sess.authTimer);
        sess.authed = true;
        sess.hostMeta = msg.host || sess.hostMeta;
        sess.perms = sess.hostMeta.perms || {};
        sess.viewOnly = sess.viewPreference || !sess.perms.input;
        $('overlayTitle').textContent = 'Opening remote screen';
        $('overlaySub').textContent = 'Access granted. Waiting for the first frame…';
        $('overlayAuthForm').style.display = 'none';
        $('overlayPwInput').value = '';
        updateSessionBadges();
        startTimers();
        applyPresetConfig(sess.preset);
        sendJson({ t: 'req_frame' });
        break;

      case 'auth_pending':
        $('overlaySpinner').style.display = '';
        $('overlayAuthForm').style.display = 'none';
        $('overlayTitle').textContent = 'Waiting for Approval...';
        $('overlaySub').textContent = 'Please click Accept on ' + (sess.target.name || 'the remote device') + '.';
        break;

      case 'auth_need_pw':
        if (sess.routeInfo.key === 'online') {
          showOverlayError('Approval required', 'Internet ID requests cannot ask for passwords.');
          return;
        }
        $('overlaySpinner').style.display = 'none';
        $('overlayTitle').textContent = 'Authentication Required';
        $('overlaySub').textContent = 'Enter the Unattended Password or 6-digit PIN for ' + (msg.hostName || sess.target.name) + '.';
        $('overlayAuthForm').style.display = 'flex';
        $('overlayPwInput').value = '';
        setTimeout(() => $('overlayPwInput').focus(), 80);
        break;

      case 'auth_deny':
        showOverlayError('Access Denied', msg.reason || 'The remote device rejected the connection.');
        sess.userEnded = true;
        break;

      case 'pong':
        if (msg.ts) {
          sess.rttMs = Math.max(1, Math.round(Date.now() - msg.ts));
          sess.rttHistory.push(sess.rttMs);
          if (sess.rttHistory.length > 40) sess.rttHistory.shift();
          $('sbRtt').textContent = sess.rttMs + 'ms';
          $('stRtt').textContent = sess.rttMs + ' ms';
          if (sess.preset === 'auto') maybeAdaptStream();
          drawSparkline();
        }
        break;

      case 'ping':
        sendJson({ t: 'pong', ts: msg.ts });
        break;

      case 'clip':
        if (msg.s !== undefined && msg.s !== sess.lastClipSent) {
          sess.lastClipSent = msg.s;
          if (NATIVE && NATIVE.setClipboard) nativeCall('setClipboard', msg.s);
          else if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(msg.s).catch(() => {});
          toast('Clipboard synced from remote', 'ok');
        }
        break;

      case 'chat':
        appendChat(msg.s || '', msg.from || sess.hostMeta.name || 'Remote', false);
        break;

      case 'file_start':
        sess.incomingFiles.set(msg.tid, { name: msg.name || 'file', size: msg.size || 0, got: 0, chunks: [] });
        renderXferProgress(msg.tid, msg.name, 0, msg.size, 'Receiving');
        openDrawer('files');
        break;

      case 'file_end':
        finishIncomingFile(msg.tid);
        break;

      case 'monitors':
        sess.hostMeta.monitors = msg.list || [];
        updateSessionBadges();
        break;

      case 'relay_closed':
        if (!sess.userEnded) attemptReconnect(false);
        break;

      case 'bye':
        toast('Remote session ended.', '');
        endSession(false);
        break;
    }
  }

  // ==================== BINARY FRAME & FILE DECODER ====================
  function handleBinaryPacket(buf) {
    if (!sess || !sess.authed || buf.byteLength < 2) return;
    const u8 = new Uint8Array(buf);
    const pType = u8[0];

    if (pType === 0x01 && buf.byteLength > 18) {
      // Video JPEG frame
      const view = new DataView(buf);
      const fid = view.getUint32(1, false);
      const encW = view.getUint16(11, false);
      const encH = view.getUint16(13, false);
      sess.byteCount += buf.byteLength;
      sess.encW = encW;
      sess.encH = encH;

      const jpegBytes = new Uint8Array(buf, 18);
      sess.pendingFrame = { fid, jpegBytes };
      if (!sess.decoding) drainNextFrame();
    } else if (pType === 0x02 && buf.byteLength > 3) {
      // File chunk: [0]=0x02 [1]=tidLen [2..2+tidLen]=tid [..]=data
      const tidLen = u8[1];
      if (buf.byteLength < 2 + tidLen) return;
      const tid = new TextDecoder().decode(new Uint8Array(buf, 2, tidLen));
      const f = sess.incomingFiles.get(tid);
      if (!f) return;
      const chunk = new Uint8Array(buf, 2 + tidLen);
      f.chunks.push(chunk);
      f.got += chunk.byteLength;
      sess.byteCount += buf.byteLength;
      renderXferProgress(tid, f.name, f.got, f.size, 'Receiving');
    }
  }

  async function drainNextFrame() {
    if (!sess || !sess.pendingFrame) {
      if (sess) sess.decoding = false;
      return;
    }
    const socket = sess.ws;
    const current = () => sess && sess.ws === socket && sess.authed;
    sess.decoding = true;
    const { fid, jpegBytes } = sess.pendingFrame;
    sess.pendingFrame = null;
    try {
      const blob = new Blob([jpegBytes], { type: 'image/jpeg' });
      const canvas = $('remoteCanvas');
      const ctx = canvas.getContext('2d', { alpha: false });
      if (window.createImageBitmap) {
        const bmp = await createImageBitmap(blob);
        if (!current()) { bmp.close(); return; }
        if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
          canvas.width = bmp.width;
          canvas.height = bmp.height;
        }
        ctx.drawImage(bmp, 0, 0);
        bmp.close();
      } else {
        await new Promise((res, rej) => {
          const url = URL.createObjectURL(blob);
          const img = new Image();
          img.onload = () => {
            if (!current()) { URL.revokeObjectURL(url); res(); return; }
            if (canvas.width !== img.width || canvas.height !== img.height) {
              canvas.width = img.width;
              canvas.height = img.height;
            }
            ctx.drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            res();
          };
          img.onerror = () => { URL.revokeObjectURL(url); rej(); };
          img.src = url;
        });
      }
      if (!current()) return;
      if (!sess.ready) {
        sess.ready = true;
        sess.reconnecting = false;
        sess.reconnectAttempt = 0;
        $('sessionOverlay').classList.remove('active');
        canvas.focus({ preventScroll: true });
        updateVirtualCursorEl();
        addRecent(sess.rawTarget, sess.hostMeta, sess.routeInfo.label);
        toast((sess.viewOnly ? 'View only' : 'Control enabled') + ' · ' + sess.routeInfo.label, 'ok');
      }
      sess.frameCount++;
      sendJson({ t: 'ack', fid });
    } catch (_) {
      if (current()) sendJson({t: 'req_frame'});
    }
    if (!current()) return;
    if (sess.pendingFrame) {
      drainNextFrame();
    } else if (sess) {
      sess.decoding = false;
    }
  }

  // ==================== ADAPTIVE STREAMING & RECONNECT ====================
  function applyPresetConfig(preset) {
    if (!sess) return;
    sess.preset = preset;
    const map = {
      ultra: { fps: 35, q: 88, scale: 1.0 },
      balanced: { fps: 30, q: 72, scale: 0.9 },
      fast: { fps: 45, q: 62, scale: 0.8 },
      saver: { fps: 12, q: 40, scale: 0.6 },
      auto: { fps: 30, q: 72, scale: 0.85 }
    };
    const cfg = map[preset] || map.auto;
    sendJson({ t: 'cfg', preset: preset, fps: cfg.fps, q: cfg.q, scale: cfg.scale, mon: sess.activeMon });
  }

  function maybeAdaptStream() {
    if (!sess || Date.now() - sess.lastAdaptiveCfg < 3000) return;
    sess.lastAdaptiveCfg = Date.now();
    const r = sess.rttMs;
    let cfg;
    if (r < 25) cfg = { fps: 40, q: 82, scale: 1.0 };
    else if (r < 75) cfg = { fps: 28, q: 70, scale: 0.88 };
    else if (r < 150) cfg = { fps: 18, q: 56, scale: 0.72 };
    else cfg = { fps: 10, q: 40, scale: 0.56 };
    sendJson({ t: 'cfg', preset: 'auto', fps: cfg.fps, q: cfg.q, scale: cfg.scale, mon: sess.activeMon });
  }

  function startTimers() {
    stopTimers();
    sess.lastStatsTs = performance.now();
    sess.firstFrameStart = sess.lastRx = Date.now();
    sendJson({t: 'ping', ts: Date.now()});
    sess.pingTimer = setInterval(() => {
      if (!sess) return;
      if (Date.now() - sess.lastRx > 8500) return attemptReconnect(false);
      if (!sess.ready) {
        if (Date.now() - sess.firstFrameStart > 12000) {
          showOverlayError('No screen received', 'Check capture permissions on the host and try again.');
          return;
        }
        sendJson({t: 'req_frame'});
      }
      if (sess && sess.ws && sess.ws.readyState === WebSocket.OPEN) {
        sendJson({ t: 'ping', ts: Date.now() });
      }
    }, 2000);
    sess.statsTimer = setInterval(() => {
      if (!sess) return;
      const now = performance.now();
      const dt = Math.max(0.2, (now - sess.lastStatsTs) / 1000);
      sess.fps = Math.round(sess.frameCount / dt);
      sess.bps = Math.round(sess.byteCount / dt / 1024);
      sess.frameCount = 0;
      sess.byteCount = 0;
      sess.lastStatsTs = now;
      $('sbFps').textContent = sess.fps + 'fps';
      $('stFps').textContent = sess.fps + ' FPS';
      $('stBps').textContent = sess.bps + ' KB/s';
      $('stRes').textContent = sess.encW ? (sess.encW + ' × ' + sess.encH) : '--';
    }, 1000);
  }

  function stopTimers() {
    if (!sess) return;
    clearTimeout(sess.authTimer);
    if (sess.pingTimer) { clearInterval(sess.pingTimer); sess.pingTimer = null; }
    if (sess.statsTimer) { clearInterval(sess.statsTimer); sess.statsTimer = null; }
    if (sess.reconnectTimer) { clearTimeout(sess.reconnectTimer); sess.reconnectTimer = null; }
  }

  function attemptReconnect(immediate) {
    if (!sess || sess.userEnded) return;
    stopTimers();
    cleanupRacers();
    resetInput();
    if (sess.ws) closeSocket(sess.ws);
    sess.ws = sess.pendingFrame = null;
    sess.decoding = sess.ready = sess.authed = false;
    sess.reconnecting = true;
    sess.incomingFiles.clear();
    closeDrawer();
    $('sessionOverlay').classList.add('active');
    $('overlaySpinner').style.display = '';
    $('overlayAuthForm').style.display = 'none';
    $('overlayTitle').textContent = 'Reconnecting...';
    $('overlaySub').textContent = 'Checking available routes again…';
    if (immediate) {
      sess.reconnectAttempt = 0;
      raceAndConnect();
    } else {
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (!sess || sess.userEnded) return;
    sess.reconnectAttempt++;
    const delay = Math.min(5000, 400 * Math.pow(1.6, Math.min(sess.reconnectAttempt, 6)));
    $('overlaySub').textContent = 'Attempt #' + sess.reconnectAttempt + ' — retrying fastest path...';
    sess.reconnectTimer = setTimeout(() => raceAndConnect(), delay);
  }

  function updateSessionBadges() {
    if (!sess) return;
    $('sbRouteLabel').textContent = sess.routeInfo.label;
    $('stRoute').textContent = sess.routeInfo.label;
    $('sbRouteDot').className = 'live-dot pulse' + (sess.routeInfo.color === 'tunnel' ? ' tunnel' : (sess.routeInfo.color === 'warn' ? ' warn' : ''));
    const mons = sess.hostMeta.monitors || [];
    if (mons.length > 1) {
      $('sbMonitorBtn').style.display = '';
      $('sbMonLabel').textContent = 'Mon ' + (sess.activeMon + 1);
    } else {
      $('sbMonitorBtn').style.display = 'none';
    }
    $('sbViewOnlyBtn').disabled = !sess.perms.input;
    $('sbFilesBtn').disabled = !sess.perms.files;
    $('sbClipBtn').disabled = !sess.perms.clipboard;
    $('sbViewOnlyBtn').classList.toggle('active', sess.viewOnly);
    $('sbViewOnlyBtn').querySelector('span').textContent = sess.viewOnly ? 'View Only' : 'Control';
    $('virtualCursor').style.display = sess.touchMode === 'trackpad' ? 'block' : 'none';
  }

  function drawSparkline() {
    const c = $('rttSpark');
    if (!c || !sess) return;
    const ctx = c.getContext('2d');
    const w = c.width, h = c.height;
    ctx.clearRect(0, 0, w, h);
    const data = sess.rttHistory;
    if (data.length < 2) return;
    const max = Math.max(40, ...data);
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 2;
    ctx.beginPath();
    data.forEach((v, i) => {
      const x = (i / Math.max(1, data.length - 1)) * (w - 8) + 4;
      const y = h - 6 - (v / max) * (h - 14);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }

  function endSession(silent) {
    if (!sess) return;
    const s = sess;
    resetInput();
    $('overlayPwInput').value = '';
    s.userEnded = true;
    stopTimers();
    cleanupRacers(null);
    if (s.ws) {
      try { s.ws.send(JSON.stringify({ t: 'bye', reason: 'user' })); } catch (_) {}
      try { s.ws.close(); } catch (_) {}
    }
    if (s.pc) { try { s.pc.close(); } catch (_) {} }
    sess = null;
    $('sessionView').classList.remove('active');
    $('sessionOverlay').classList.remove('active');
    $('virtualCursor').style.display = 'none';
    closeDrawer();
    if (!silent) toast('Session ended.', '');
  }

  // Browser online/offline instant handoff
  window.addEventListener('online', () => {
    if (sess && !sess.userEnded && (!sess.ws || sess.ws.readyState !== WebSocket.OPEN)) {
      attemptReconnect(true);
    }
  });
  window.addEventListener('offline', () => {
    if (sess && !sess.userEnded) {
      toast('Network offline — waiting to reconnect...', 'err');
    }
  });

  // ==================== INPUT HANDLING (MOUSE, TOUCH, TRACKPAD, KEYBOARD) ====================
  const canvas = $('remoteCanvas');
  const stage = $('sessionStage');
  function resetInput() {
    if (touchState) clearTimeout(touchState.longTimer);
    touchState = null;
    if (sess) sess.mouseDown = false;
    if (sess && sess.ready && !sess.viewOnly) sendJson({ t: 'release_input' });
  }
  window.addEventListener('blur', resetInput);
  stage.addEventListener('touchcancel', resetInput);

  function canvasNormCoords(clientX, clientY) {
    const r = canvas.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width)));
    const y = Math.min(1, Math.max(0, (clientY - r.top) / Math.max(1, r.height)));
    return { x, y };
  }

  function applyZoomTransform() {
    if (!sess) return;
    canvas.style.transform = sess.zoom > 1.01
      ? `translate(${sess.panX}px, ${sess.panY}px) scale(${sess.zoom})`
      : '';
  }

  let lastMoveSent = 0;
  canvas.addEventListener('mousemove', (e) => {
    if (!sess?.ready || sess.viewOnly || e.sourceCapabilities?.firesTouchEvents) return;
    const now = performance.now();
    if (now - lastMoveSent < 16) return;
    lastMoveSent = now;
    const p = canvasNormCoords(e.clientX, e.clientY);
    sess.cursorX = p.x; sess.cursorY = p.y;
    sendJson({ t: 'mouse', e: 'move', x: p.x, y: p.y });
  });

  canvas.addEventListener('mousedown', (e) => {
    if (!sess?.ready || sess.viewOnly || e.sourceCapabilities?.firesTouchEvents) return;
    e.preventDefault();
    canvas.focus();
    sess.mouseDown = true;
    const p = canvasNormCoords(e.clientX, e.clientY);
    sendJson({ t: 'mouse', e: 'down', x: p.x, y: p.y, b: e.button });
  });

  window.addEventListener('mouseup', (e) => {
    if (!sess?.mouseDown) return;
    sess.mouseDown = false;
    if (!sess?.ready || sess.viewOnly || e.sourceCapabilities?.firesTouchEvents) return;
    e.preventDefault();
    const p = canvasNormCoords(e.clientX, e.clientY);
    sendJson({ t: 'mouse', e: 'up', x: p.x, y: p.y, b: e.button });
  });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    if (!sess || !sess.authed) return;
    e.preventDefault();
    if (e.ctrlKey) {
      sess.zoom = Math.min(4, Math.max(1, sess.zoom + (e.deltaY < 0 ? 0.25 : -0.25)));
      if (sess.zoom === 1) { sess.panX = 0; sess.panY = 0; }
      applyZoomTransform();
      return;
    }
    if (sess.viewOnly) return;
    const p = canvasNormCoords(e.clientX, e.clientY);
    sendJson({ t: 'mouse', e: 'wheel', x: p.x, y: p.y, dx: Math.round(e.deltaX), dy: Math.round(-e.deltaY) });
  }, { passive: false });

  // Mobile Touch Engine (Direct Touch + Trackpad + Pinch Zoom)
  let touchState = null;
  function updateVirtualCursorEl() {
    if (!sess) return;
    const r = canvas.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const vc = $('virtualCursor');
    vc.style.left = (r.left - sr.left + sess.cursorX * r.width) + 'px';
    vc.style.top = (r.top - sr.top + sess.cursorY * r.height) + 'px';
  }

  stage.addEventListener('touchstart', (e) => {
    if (!sess?.ready) return;
    if (e.target.closest('.session-bar,.session-drawer,.mobile-kb-bar,.session-overlay')) return;
    if (e.touches.length === 1) {
      const t = e.touches[0];
      const norm = canvasNormCoords(t.clientX, t.clientY);
      touchState = {
        mode: 'single',
        sx: t.clientX, sy: t.clientY,
        lx: t.clientX, ly: t.clientY,
        startNorm: norm,
        startTime: Date.now(),
        moved: false,
        dragging: false,
        longTimer: setTimeout(() => {
          if (touchState && !touchState.moved && !sess.viewOnly) {
            if (sess.touchMode === 'trackpad') {
              sendJson({ t: 'mouse', e: 'down', x: sess.cursorX, y: sess.cursorY, b: 2 });
              sendJson({ t: 'mouse', e: 'up', x: sess.cursorX, y: sess.cursorY, b: 2 });
            } else {
              sendJson({ t: 'mouse', e: 'down', x: norm.x, y: norm.y, b: 2 });
              sendJson({ t: 'mouse', e: 'up', x: norm.x, y: norm.y, b: 2 });
            }
            touchState.longFired = true;
            if (navigator.vibrate) navigator.vibrate(25);
          }
        }, 520)
      };
    } else if (e.touches.length === 2) {
      resetInput();
      const a = e.touches[0], b = e.touches[1];
      const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
      touchState = {
        mode: 'pinch',
        startDist: dist,
        startZoom: sess.zoom,
        lastMidY: (a.clientY + b.clientY) / 2,
        lastMidX: (a.clientX + b.clientX) / 2,
        startTime: Date.now(),
        moved: false
      };
    }
  }, { passive: false });

  stage.addEventListener('touchmove', (e) => {
    if (!sess || !sess.authed || !touchState) return;
    if (e.target.closest('.session-bar,.session-drawer,.mobile-kb-bar,.session-overlay')) return;
    e.preventDefault();

    if (touchState.mode === 'single' && e.touches.length === 1) {
      const t = e.touches[0];
      const dx = t.clientX - touchState.lx;
      const dy = t.clientY - touchState.ly;
      const totalDist = Math.hypot(t.clientX - touchState.sx, t.clientY - touchState.sy);
      touchState.lx = t.clientX; touchState.ly = t.clientY;
      if (totalDist > 7) {
        touchState.moved = true;
        clearTimeout(touchState.longTimer);
      }
      if (sess.viewOnly || touchState.longFired) return;

      if (sess.touchMode === 'trackpad') {
        const r = canvas.getBoundingClientRect();
        const speed = 1.45;
        sess.cursorX = Math.min(1, Math.max(0, sess.cursorX + (dx * speed) / Math.max(120, r.width)));
        sess.cursorY = Math.min(1, Math.max(0, sess.cursorY + (dy * speed) / Math.max(120, r.height)));
        updateVirtualCursorEl();
        sendJson({ t: 'mouse', e: 'move', x: sess.cursorX, y: sess.cursorY });
      } else if (sess.hostMeta.os !== 'android' && touchState.moved) {
        // Direct touch drag on PC
        const p = canvasNormCoords(t.clientX, t.clientY);
        if (!touchState.dragging) {
          touchState.dragging = true;
          sendJson({ t: 'mouse', e: 'down', x: touchState.startNorm.x, y: touchState.startNorm.y, b: 0 });
        }
        sendJson({ t: 'mouse', e: 'move', x: p.x, y: p.y });
      }
    } else if (touchState.mode === 'pinch' && e.touches.length === 2) {
      const a = e.touches[0], b = e.touches[1];
      const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
      const midX = (a.clientX + b.clientX) / 2;
      const midY = (a.clientY + b.clientY) / 2;
      const scaleRatio = dist / Math.max(10, touchState.startDist);
      if (Math.abs(scaleRatio - 1) > 0.14) {
        touchState.moved = true;
        sess.zoom = Math.min(4, Math.max(1, touchState.startZoom * scaleRatio));
        if (sess.zoom <= 1.02) { sess.panX = 0; sess.panY = 0; }
        applyZoomTransform();
      } else {
        const mdx = midX - touchState.lastMidX;
        const mdy = midY - touchState.lastMidY;
        if (Math.abs(mdy) > 4 || Math.abs(mdx) > 4) {
          touchState.moved = true;
          if (sess.zoom > 1.05) {
            sess.panX += mdx;
            sess.panY += mdy;
            applyZoomTransform();
          } else if (!sess.viewOnly) {
            sendJson({ t: 'mouse', e: 'wheel', x: sess.cursorX, y: sess.cursorY, dx: Math.round(mdx * 2), dy: Math.round(mdy * 4) });
          }
        }
      }
      touchState.lastMidX = midX;
      touchState.lastMidY = midY;
    }
  }, { passive: false });

  stage.addEventListener('touchend', (e) => {
    if (!sess || !sess.authed || !touchState) return;
    if (touchState.longTimer) clearTimeout(touchState.longTimer);

    if (touchState.mode === 'single' && !touchState.longFired && !sess.viewOnly) {
      const endNorm = canvasNormCoords(touchState.lx, touchState.ly);
      if (touchState.dragging) {
        sendJson({ t: 'mouse', e: 'up', x: endNorm.x, y: endNorm.y, b: 0 });
      } else if (!touchState.moved) {
        const tx = sess.touchMode === 'trackpad' ? sess.cursorX : endNorm.x;
        const ty = sess.touchMode === 'trackpad' ? sess.cursorY : endNorm.y;
        sendJson({ t: 'mouse', e: 'down', x: tx, y: ty, b: 0 });
        sendJson({ t: 'mouse', e: 'up', x: tx, y: ty, b: 0 });
      } else if (sess.hostMeta.os === 'android' && sess.touchMode === 'direct') {
        sendJson({
          t: 'gesture', e: 'swipe',
          x: touchState.startNorm.x, y: touchState.startNorm.y,
          x2: endNorm.x, y2: endNorm.y,
          dur: Math.min(800, Math.max(120, Date.now() - touchState.startTime))
        });
      }
    } else if (touchState.mode === 'pinch' && !touchState.moved && !sess.viewOnly) {
      // 2-finger tap = right click
      sendJson({ t: 'mouse', e: 'down', x: sess.cursorX, y: sess.cursorY, b: 2 });
      sendJson({ t: 'mouse', e: 'up', x: sess.cursorX, y: sess.cursorY, b: 2 });
    }
    touchState = null;
  });

  // Keyboard Forwarding
  window.addEventListener('keydown', (e) => {
    if (!sess || !sess.authed || sess.viewOnly) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && document.activeElement.id !== 'hiddenKbInput') return;
    if (document.activeElement && document.activeElement.id === 'hiddenKbInput') return;
    e.preventDefault();
    sendJson({
      t: 'key', e: 'down',
      code: e.code, key: e.key, vk: e.keyCode || 0,
      ctrl: e.ctrlKey || sess.mods.ctrl,
      alt: e.altKey || sess.mods.alt,
      shift: e.shiftKey || sess.mods.shift,
      meta: e.metaKey || sess.mods.meta
    });
  });

  window.addEventListener('keyup', (e) => {
    if (!sess || !sess.authed || sess.viewOnly) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && document.activeElement.id !== 'hiddenKbInput') return;
    if (document.activeElement && document.activeElement.id === 'hiddenKbInput') return;
    e.preventDefault();
    sendJson({
      t: 'key', e: 'up',
      code: e.code, key: e.key, vk: e.keyCode || 0,
      ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey
    });
  });

  // Mobile soft keyboard input forwarder
  const hkb = $('hiddenKbInput');
  hkb.addEventListener('input', () => {
    if (!sess || !sess.authed || sess.viewOnly) return;
    const val = hkb.value;
    if (val) {
      sendJson({ t: 'text', s: val });
      hkb.value = '';
    }
  });
  hkb.addEventListener('keydown', (e) => {
    if (!sess || !sess.authed || sess.viewOnly) return;
    if (e.key === 'Backspace' || e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape') {
      e.preventDefault();
      sendJson({ t: 'key', e: 'down', code: e.key, key: e.key, vk: e.keyCode || 0 });
      sendJson({ t: 'key', e: 'up', code: e.key, key: e.key, vk: e.keyCode || 0 });
    }
  });

  // ==================== FILE TRANSFER ====================
  async function sendFileToRemote(file) {
    if (!sess?.ready || !sess.perms.files || !file) return;
    const socket = sess.ws;
    const tid = Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
    sendJson({ t: 'file_start', tid: tid, name: file.name, size: file.size, mime: file.type || '' });
    renderXferProgress(tid, file.name, 0, file.size, 'Sending');

    const tidBytes = new TextEncoder().encode(tid);
    const CHUNK = 48 * 1024;
    let offset = 0;
    while (offset < file.size) {
      if (sess?.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
      const slice = await file.slice(offset, offset + CHUNK).arrayBuffer();
      const pkt = new Uint8Array(2 + tidBytes.length + slice.byteLength);
      pkt[0] = 0x02;
      pkt[1] = tidBytes.length;
      pkt.set(tidBytes, 2);
      pkt.set(new Uint8Array(slice), 2 + tidBytes.length);
      if (sess?.ws !== socket || !sendBinary(pkt.buffer)) return;
      offset += slice.byteLength;
      renderXferProgress(tid, file.name, offset, file.size, 'Sending');
      // Yield gently so control packets stay snappy
      while (socket.bufferedAmount > 512 * 1024) {
        if (sess?.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (sess?.ws !== socket || !sendJson({ t: 'file_end', tid })) return;
    renderXferProgress(tid, file.name, file.size, file.size, 'Sent');
    toast('Sent ' + file.name, 'ok');
  }

  function finishIncomingFile(tid) {
    if (!sess) return;
    const f = sess.incomingFiles.get(tid);
    if (!f) return;
    sess.incomingFiles.delete(tid);
    const blob = new Blob(f.chunks);
    renderXferProgress(tid, f.name, f.size, f.size, 'Received');
    if (NATIVE && NATIVE.saveIncomingFile) {
      const reader = new FileReader();
      reader.onload = () => {
        const b64 = String(reader.result || '').split(',')[1] || '';
        nativeCall('saveIncomingFile', tid, f.name, b64);
        toast('Saved ' + f.name + ' to Downloads', 'ok');
      };
      reader.readAsDataURL(blob);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = f.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Downloaded ' + f.name, 'ok');
    }
  }

  function renderXferProgress(tid, name, got, total, status) {
    const list = $('fileTransferList');
    if (list.querySelector('.xfer-empty') || !list.querySelector('[data-tid]')) {
      if (!list.querySelector('[data-tid]')) list.innerHTML = '';
    }
    let el = list.querySelector(`[data-tid="${tid}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'xfer-item';
      el.dataset.tid = tid;
      list.prepend(el);
    }
    const pct = total > 0 ? Math.min(100, Math.round((got / total) * 100)) : 100;
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:8px">
        <strong style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(name)}</strong>
        <span style="color:var(--text-muted);white-space:nowrap">${escapeHtml(status)} ${pct}%</span>
      </div>
      <div style="font-size:11px;color:var(--text-muted)">${formatBytes(got)} / ${formatBytes(total)}</div>
      <div class="xfer-bar"><div style="width:${pct}%"></div></div>
    `;
  }

  // ==================== CHAT & DRAWERS ====================
  function appendChat(text, from, isMe) {
    const box = $('chatMessages');
    const el = document.createElement('div');
    el.className = 'chat-msg ' + (isMe ? 'me' : 'them');
    el.innerHTML = `<div>${escapeHtml(text)}</div><div class="chat-meta">${escapeHtml(from)} · ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>`;
    box.appendChild(el);
    box.parentElement.scrollTop = box.parentElement.scrollHeight;
    if (!isMe && $('panelChat').style.display === 'none') {
      toast(from + ': ' + text, '');
    }
  }

  function openDrawer(kind) {
    const drawer = $('sessionDrawer');
    ['panelStats', 'panelKeys', 'panelFiles', 'panelChat'].forEach((id) => $(id).style.display = 'none');
    $('chatFooter').style.display = 'none';
    const titles = { stats: 'Connection Telemetry', keys: 'Keyboard & Actions', files: 'File Transfer', chat: 'Session Chat' };
    $('drawerTitle').textContent = titles[kind] || '';
    if (kind === 'stats') { $('panelStats').style.display = 'flex'; drawSparkline(); }
    if (kind === 'keys') $('panelKeys').style.display = 'flex';
    if (kind === 'files') $('panelFiles').style.display = 'flex';
    if (kind === 'chat') { $('panelChat').style.display = 'flex'; $('chatFooter').style.display = 'flex'; }
    drawer.classList.add('active');
  }
  function closeDrawer() { $('sessionDrawer').classList.remove('active'); }

  // ==================== WIRE UP BUTTONS ====================
  $('btnCopyId').addEventListener('click', () => copyText(formatId(deviceInfo.id), 'Desk ID copied'));
  $('btnCopySmartLink').addEventListener('click', () => copyText(buildSmartToken(), 'Smart Link copied'));
  $('btnQrCopy').addEventListener('click', () => copyText($('qrShareLink').value, 'Smart Link copied'));
  $('btnNetCopyLink').addEventListener('click', () => copyText(buildSmartToken(), 'Smart Link copied'));
  $('btnShowQr').addEventListener('click', openQrShare);
  $('btnShareQrTop').addEventListener('click', openQrShare);
  $('btnScanQr').addEventListener('click', openQrScanner);
  $('btnQrStop').addEventListener('click', stopQrScanner);
  $('btnActiveClients').addEventListener('click', () => openModal('modalClients'));
  $('globalStatusPill').addEventListener('click', () => document.querySelector('.nav-btn[data-tab="network"]').click());

  $('btnRefreshPin').addEventListener('click', () => {
    const res = nativeCall('regeneratePin');
    if (res && res.pin) {
      deviceInfo.pin = res.pin;
      renderDeviceUI();
      toast('One-Time PIN rotated', 'ok');
    } else {
      refreshDeviceInfo();
    }
  });

  function toggleTunnel() {
    if (!NATIVE || deviceInfo.os !== 'windows') {
      toast('One-click Global Tunnel runs inside PulseDesk Windows EXE.', '');
      return;
    }
    if (deviceInfo.tunnelState === 'online' || deviceInfo.tunnelState === 'starting') {
      nativeCall('stopTunnel');
    } else {
      nativeCall('startTunnel');
    }
  }
  $('btnToggleTunnel').addEventListener('click', toggleTunnel);
  $('btnNetStartTunnel').addEventListener('click', toggleTunnel);
  $('btnNetInstallCf').addEventListener('click', () => nativeCall('installCloudflared'));

  $('btnConnect').addEventListener('click', connectFromInput);
  $('remoteTargetInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') connectFromInput();
  });

  $('btnScanLan').addEventListener('click', () => {
    nativeCall('scanLanNow');
    toast('Scanning local network...', '');
  });

  $('btnAddDevice').addEventListener('click', () => openModal('modalAddDevice'));
  $('btnAddDeviceHome').addEventListener('click', () => openModal('modalAddDevice'));
  $('btnSaveNewDevice').addEventListener('click', () => {
    const name = $('addDevName').value.trim();
    const target = $('addDevTarget').value.trim();
    const tag = $('addDevTag').value.trim();
    if (!target) { toast('Enter a Desk ID or link.', 'err'); return; }
    savedDevices.unshift({ name: name || target, target: target, tag: tag, os: 'unknown' });
    saveJson(STORAGE_SAVED, savedDevices);
    $('addDevName').value = ''; $('addDevTarget').value = ''; $('addDevTag').value = '';
    closeModal('modalAddDevice');
    renderSaved();
    toast('Device saved!', 'ok');
  });
  $('deviceSearchInput').addEventListener('input', renderSaved);

  // Incoming modal buttons
  $('btnIncAccept').addEventListener('click', () => {
    if (!pendingIncoming) return;
    nativeCall('respondIncoming', pendingIncoming.sid, true, JSON.stringify({
      input: $('incPermInput').checked,
      clipboard: $('incPermClip').checked,
      files: $('incPermFiles').checked,
      sys: $('incPermInput').checked
    }));
    pendingIncoming = null;
    closeModal('modalIncoming');
  });
  $('btnIncReject').addEventListener('click', () => {
    if (!pendingIncoming) return;
    nativeCall('respondIncoming', pendingIncoming.sid, false, '{}');
    pendingIncoming = null;
    closeModal('modalIncoming');
  });

  // Network & Relay settings
  $('setOnline').addEventListener('change', () => {
    const enabled = $('setOnline').checked;
    if (!enabled && sess && (sess.routeInfo.key === 'online' || !sess.ready)) endSession(true);
    const saved = nativeCall('saveSettings', JSON.stringify({onlineAccess: enabled}));
    if (saved?.settings) deviceInfo = Object.assign({}, deviceInfo, saved);
    renderDeviceUI();
  });
  $('btnRunDiag').addEventListener('click', runDiagnostics);
  $('btnSaveRelays').addEventListener('click', () => {
    const lines = $('relayUrlsInput').value.split('\n').map((s) => s.trim()).filter(Boolean);
    if (lines.some(url => !/^wss?:\/\//i.test(url) || !parseTarget(url))) {
      toast('Enter a valid ws:// or wss:// relay address per line.', 'err');
      return;
    }
    deviceInfo.relays = lines;
    saveJson(STORAGE_RELAYS, lines);
    if (NATIVE) {
      nativeCall('saveSettings', JSON.stringify({ relays: lines }));
    }
    renderDeviceUI();
    toast('Relay servers saved!', 'ok');
  });

  // General Settings
  function saveAllSettings() {
    const port = Number($('setHostPort').value);
    if (!Number.isInteger(port) || port < 1024 || port > 65000) {
      $('setHostPort').value = deviceInfo.settings.hostPort || 47891;
      toast('Choose a port from 1024 to 65000.', 'err');
      return;
    }
    const st = Object.assign({}, deviceInfo.settings, {
      alias: $('setAlias').value.trim() || deviceInfo.name,
      autoStart: $('setAutoStart').checked,
      autoTunnel: $('setAutoTunnel').checked,
      unattended: $('setUnattended').checked,
      askAccept: $('setAskAccept').checked,
      allowToken: $('setAllowToken').checked,
      allowInput: $('setAllowInput').checked,
      allowFiles: $('setAllowFiles').checked,
      preset: $('setQualityPreset').value,
      touchMode: $('setTouchMode').value,
      hostPort: parseInt($('setHostPort').value, 10) || 47891
    });
    deviceInfo.name = st.alias;
    deviceInfo.settings = st;
    if (NATIVE) nativeCall('saveSettings', JSON.stringify(st));
    renderDeviceUI();
    toast('Settings saved!', 'ok');
  }
  $('btnSaveGeneralSettings').addEventListener('click', saveAllSettings);
  ['setAutoStart', 'setAutoTunnel', 'setUnattended', 'setAskAccept', 'setAllowToken', 'setAllowInput', 'setAllowFiles'].forEach((id) => {
    $(id).addEventListener('change', saveAllSettings);
  });

  $('btnSavePassword').addEventListener('click', () => {
    const pw = $('setPasswordInput').value;
    if (!pw || pw.length < 4) { toast('Use at least 4 characters.', 'err'); return; }
    if (NATIVE) nativeCall('saveSettings', JSON.stringify({ newPassword: pw, unattended: true }));
    deviceInfo.settings.unattended = true;
    $('setUnattended').checked = true;
    $('setPasswordInput').value = '';
    toast('Unattended password updated (salted SHA-256 hash).', 'ok');
  });

  $('btnRegenId').addEventListener('click', () => {
    const r = nativeCall('regenerateId');
    if (r && r.id) { deviceInfo.id = r.id; renderDeviceUI(); toast('Desk ID regenerated', 'ok'); }
  });
  $('btnRegenToken').addEventListener('click', () => {
    const r = nativeCall('regenerateToken');
    if (r && r.token) { deviceInfo.token = r.token; renderDeviceUI(); toast('Smart Link token rotated', 'ok'); }
  });

  // Android permission buttons
  $('btnAndroidCapture').addEventListener('click', () => {
    if (deviceInfo.android.captureReady) nativeCall('stopScreenCapture');
    else nativeCall('requestScreenCapture');
  });
  $('btnAndCapSettings').addEventListener('click', () => {
    if (deviceInfo.android.captureReady) nativeCall('stopScreenCapture');
    else nativeCall('requestScreenCapture');
  });
  $('btnAndroidAccess').addEventListener('click', () => nativeCall('openAccessibilitySettings'));
  $('btnAndAccSettings').addEventListener('click', () => nativeCall('openAccessibilitySettings'));
  $('btnAndBattery').addEventListener('click', () => nativeCall('requestBatteryOptimization'));

  // Session toolbar buttons
  $('sbToggleCollapse').addEventListener('click', () => $('sessionBar').classList.toggle('collapsed'));
  $('sbDisconnectBtn').addEventListener('click', () => endSession(false));
  $('overlayRetry').addEventListener('click', () => {
    if (sess) startConnection(sess.target, sess.rawTarget);
  });
  $('overlayCancelBtn').addEventListener('click', () => endSession(true));
  $('overlayPwSubmit').addEventListener('click', () => {
    const v = $('overlayPwInput').value;
    if (!v) return;
    $('overlaySpinner').style.display = '';
    $('overlayAuthForm').style.display = 'none';
    $('overlayTitle').textContent = 'Verifying...';
    sendHello({ password: v, pin: v });
  });
  $('overlayPwInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('overlayPwSubmit').click();
  });

  $('sbStatsBtn').addEventListener('click', () => openDrawer('stats'));
  $('sbKeysBtn').addEventListener('click', () => openDrawer('keys'));
  $('sbFilesBtn').addEventListener('click', () => openDrawer('files'));
  $('sbChatBtn').addEventListener('click', () => openDrawer('chat'));
  $('drawerCloseBtn').addEventListener('click', closeDrawer);

  $('sbViewOnlyBtn').addEventListener('click', () => {
    if (!sess) return;
    if (!sess.perms.input) return;
    resetInput();
    sess.viewPreference = sess.viewOnly = !sess.viewOnly;
    updateSessionBadges();
    toast(sess.viewOnly ? 'View-Only mode enabled' : 'Remote control enabled', '');
  });

  function toggleTouchMode() {
    if (!sess) return;
    sess.touchMode = sess.touchMode === 'trackpad' ? 'direct' : 'trackpad';
    $('sbTouchLabel').textContent = sess.touchMode === 'trackpad' ? 'Trackpad' : 'Touch';
    $('mbModeBtn').textContent = sess.touchMode === 'trackpad' ? 'Touch' : 'Trackpad';
    updateVirtualCursorEl();
    updateSessionBadges();
  }
  $('sbTouchModeBtn').addEventListener('click', toggleTouchMode);
  $('mbModeBtn').addEventListener('click', toggleTouchMode);

  $('mbKeyboardBtn').addEventListener('click', () => hkb.focus());
  $('mbRightClickBtn').addEventListener('click', () => {
    if (!sess || sess.viewOnly) return;
    sendJson({ t: 'mouse', e: 'down', x: sess.cursorX, y: sess.cursorY, b: 2 });
    sendJson({ t: 'mouse', e: 'up', x: sess.cursorX, y: sess.cursorY, b: 2 });
  });
  $('mbResetZoomBtn').addEventListener('click', () => {
    if (!sess) return;
    sess.zoom = 1; sess.panX = 0; sess.panY = 0;
    applyZoomTransform();
  });

  $('sbMonitorBtn').addEventListener('click', () => {
    if (!sess || !sess.hostMeta.monitors || sess.hostMeta.monitors.length < 2) return;
    sess.activeMon = (sess.activeMon + 1) % sess.hostMeta.monitors.length;
    sendJson({ t: 'mon', index: sess.activeMon });
    updateSessionBadges();
  });

  $('sbClipBtn').addEventListener('click', async () => {
    if (!sess) return;
    let txt = '';
    if (NATIVE && NATIVE.getClipboard) txt = NATIVE.getClipboard() || '';
    else if (navigator.clipboard && navigator.clipboard.readText) {
      try { txt = await navigator.clipboard.readText(); } catch (_) {}
    }
    if (txt) {
      sess.lastClipSent = txt;
      sendJson({ t: 'clip', s: txt });
      toast('Clipboard pushed to remote!', 'ok');
    } else {
      sendJson({ t: 'req_clip' });
      toast('Requested remote clipboard', '');
    }
  });

  $('sbShotBtn').addEventListener('click', () => {
    if (!sess) return;
    const dataUrl = canvas.toDataURL('image/png');
    if (NATIVE && NATIVE.saveScreenshot) {
      nativeCall('saveScreenshot', dataUrl);
      toast('Screenshot saved!', 'ok');
    } else {
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = 'PulseDesk-' + Date.now() + '.png';
      a.click();
      toast('Screenshot downloaded!', 'ok');
    }
  });

  $('sbFullBtn').addEventListener('click', () => {
    if (!document.fullscreenElement) $('sessionView').requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  });

  $('stPresetSelect').addEventListener('change', (e) => applyPresetConfig(e.target.value));
  $('stForceReroute').addEventListener('click', () => {
    if (!sess) return;
    toast('Re-racing all routes...', '');
    attemptReconnect(true);
  });

  // Keys panel
  document.querySelectorAll('[data-mod]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!sess) return;
      const m = btn.dataset.mod;
      sess.mods[m] = !sess.mods[m];
      btn.classList.toggle('latched', sess.mods[m]);
    });
  });
  document.querySelectorAll('[data-hotkey]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!sess || sess.viewOnly) return;
      sendJson({ t: 'hotkey', name: btn.dataset.hotkey });
    });
  });
  $('btnSendText').addEventListener('click', () => {
    if (!sess || sess.viewOnly) return;
    const v = $('sendTextInput').value;
    if (!v) return;
    sendJson({ t: 'text', s: v });
    $('sendTextInput').value = '';
  });

  // Files panel
  $('btnPickSendFile').addEventListener('click', () => $('hiddenFileInput').click());
  $('hiddenFileInput').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) sendFileToRemote(f);
    e.target.value = '';
  });

  // Chat panel
  function sendChat() {
    if (!sess) return;
    const v = $('chatInput').value.trim();
    if (!v) return;
    sendJson({ t: 'chat', s: v, from: deviceInfo.name, ts: Date.now() });
    appendChat(v, 'You', true);
    $('chatInput').value = '';
  }
  $('btnSendChat').addEventListener('click', sendChat);
  $('chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });

  // ==================== INIT ====================
  refreshDeviceInfo();
  if (!NATIVE && /^https?:$/.test(location.protocol)) {
    $('remoteTargetInput').value = location.origin;
    document.querySelector('.connect-hint').textContent = 'Connect to the PC serving this page, or enter another PulseDesk address.';
  }
  renderNearby();
  renderRecent();
  renderSaved();
  setInterval(() => {
    if (NATIVE && deviceInfo.os === 'android') {
      const s = nativeCall('getAndroidHostStatus');
      if (s && JSON.stringify(s) !== JSON.stringify(deviceInfo.android)) { deviceInfo.android = s; renderDeviceUI(); }
    }
  }, 4000);
})();
