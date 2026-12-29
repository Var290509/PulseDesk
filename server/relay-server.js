'use strict';

/**
 * PulseDesk Signaling & Relay Server v1
 * Zero-config 9-digit Desk ID directory, WebRTC signaling bridge, and low-latency
 * binary WebSocket relay with multi-session support and automatic stale-socket eviction.
 *
 * Works out-of-the-box with zero external databases. Deploy anywhere (Render, Railway,
 * Fly.io, VPS, Docker, or a home PC with cloudflared).
 */

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = parseInt(process.env.PORT || '47895', 10);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PAYLOAD = 8 * 1024 * 1024; // 8 MB max frame
const HEARTBEAT_MS = 20000;

const DEFAULT_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:global.stun.twilio.com:3478' }
];

/** @type {Map<string, { ws: WebSocket, meta: object, lastSeen: number, sessions: Set<string> }>} */
const hosts = new Map();

/** @type {Map<string, { sid: string, hostId: string, hostWs: WebSocket, ctrlWs: WebSocket, createdAt: number, bytes: number }>} */
const sessions = new Map();

/** @type {WeakMap<WebSocket, { role: string, id?: string, sid?: string, peer?: WebSocket, alive: boolean }>} */
const socketInfo = new WeakMap();

let totalConnections = 0;
let totalRelayedBytes = 0;
const startedAt = Date.now();

function normalizeId(raw) {
  return String(raw || '').replace(/\D+/g, '').slice(0, 12);
}

function safeSend(ws, obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch (_) {
    return false;
  }
}

function safeSendRaw(ws, data, isBinary) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(data, { binary: isBinary });
    return true;
  } catch (_) {
    return false;
  }
}

function closeSession(sid, reason) {
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  const h = hosts.get(s.hostId);
  if (h) h.sessions.delete(sid);

  for (const socket of [s.ctrlWs, s.hostWs]) {
    if (!socket) continue;
    const info = socketInfo.get(socket);
    if (info && info.sid === sid) {
      info.sid = null;
      info.peer = null;
    }
    if (socket.readyState === WebSocket.OPEN) {
      safeSend(socket, { t: 'relay_closed', sid, reason: reason || 'closed' });
      socket.close(1000, 'session ended');
    }
  }
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = (req.url || '/').split('?')[0];

  if (url === '/health' || url === '/status' || url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      service: 'PulseDesk Signaling & Relay',
      version: '1.1.0',
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      onlineHosts: hosts.size,
      activeSessions: sessions.size,
      totalConnections,
      totalRelayedMB: +(totalRelayedBytes / (1024 * 1024)).toFixed(2)
    }, null, 2));
    return;
  }

  if (url.startsWith('/lookup/')) {
    const id = normalizeId(url.slice('/lookup/'.length));
    const h = hosts.get(id);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id,
      online: Boolean(h && h.ws.readyState === WebSocket.OPEN),
      name: h ? h.meta.name : null,
      os: h ? h.meta.os : null
    }));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

const wss = new WebSocketServer({noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false});

server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '/').split('?')[0];
  if (!['/relay', '/', '/ws'].includes(pathname)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

function handleConnection(ws) {
  totalConnections++;
  const meta = { role: 'unknown', id: null, sid: null, peer: null, alive: true };
  socketInfo.set(ws, meta);

  ws.on('pong', () => {
    meta.alive = true;
    if (meta.id && hosts.has(meta.id)) {
      hosts.get(meta.id).lastSeen = Date.now();
    }
  });

  ws.on('message', (data, isBinary) => {
    meta.alive = true;

    // Fast path: binary relay frame (video JPEG or file chunk)
    if (isBinary) {
      if (meta.peer && meta.peer.readyState === WebSocket.OPEN) {
        const len = data.length || data.byteLength || 0;
        totalRelayedBytes += len;
        if (meta.sid && sessions.has(meta.sid)) {
          sessions.get(meta.sid).bytes += len;
        }
        safeSendRaw(meta.peer, data, true);
      }
      return;
    }

    let msg;
    const text = data.toString('utf8');
    try {
      msg = JSON.parse(text);
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.t !== 'string') return;

    // Server-level heartbeat
    if (msg.t === 'relay_ping') {
      safeSend(ws, { t: 'relay_pong', ts: msg.ts || Date.now(), serverTs: Date.now() });
      return;
    }

    if (meta.role !== 'unknown' && ['register', 'dial', 'host_join'].includes(msg.t)) return;

    // Host registers its 9-digit Desk ID
    if (msg.t === 'register') {
      const id = normalizeId(msg.id);
      if (!id || id.length < 6) {
        safeSend(ws, { t: 'error', code: 'bad_id', msg: 'Invalid Desk ID.' });
        return;
      }

      const prev = hosts.get(id);
      if (prev && prev.ws !== ws && prev.ws.readyState === WebSocket.OPEN) {
        // Evict stale socket for same ID if token matches or replace cleanly
        safeSend(prev.ws, { t: 'relay_replaced', id });
        try { prev.ws.close(4000, 'replaced'); } catch (_) {}
      }

      meta.role = 'host';
      meta.id = id;
      hosts.set(id, {
        ws,
        meta: {
          id,
          name: String(msg.name || 'Device').slice(0, 48),
          os: String(msg.os || 'unknown').slice(0, 20),
          ver: String(msg.ver || '1.0.0').slice(0, 16),
          caps: Array.isArray(msg.caps) ? msg.caps.slice(0, 12) : []
        },
        lastSeen: Date.now(),
        sessions: new Set()
      });

      safeSend(ws, { t: 'registered', id, ice: DEFAULT_ICE, ts: Date.now() });
      return;
    }

    // Check online status of one or more Desk IDs (for Address Book presence!)
    if (msg.t === 'presence') {
      const ids = Array.isArray(msg.ids) ? msg.ids.slice(0, 64) : [];
      const result = {};
      for (const raw of ids) {
        const id = normalizeId(raw);
        const h = hosts.get(id);
        result[id] = Boolean(h && h.ws.readyState === WebSocket.OPEN);
      }
      safeSend(ws, { t: 'presence_res', status: result });
      return;
    }

    // Controller dials a host by 9-digit ID
    if (msg.t === 'dial') {
      const targetId = normalizeId(msg.target);
      const host = hosts.get(targetId);
      if (!host || host.ws.readyState !== WebSocket.OPEN) {
        safeSend(ws, { t: 'dial_fail', target: targetId, reason: 'Device is offline or not connected to this relay.' });
        return;
      }

      const sid = crypto.randomBytes(8).toString('hex');
      meta.role = 'controller';
      meta.sid = sid;
      meta.peer = null;

      const joinKey = crypto.randomBytes(24).toString('hex');
      sessions.set(sid, {
        sid,
        joinKey,
        hostId: targetId,
        hostWs: null,
        ctrlWs: ws,
        createdAt: Date.now(),
        bytes: 0
      });
      host.sessions.add(sid);

      safeSend(ws, { t: 'dial_ringing', sid, target: targetId, hostName: host.meta.name, hostOs: host.meta.os, ice: DEFAULT_ICE });
      safeSend(host.ws, {
        t: 'incoming_relay',
        joinKey,
        sid,
        fromId: normalizeId(msg.fromId || ''),
        fromName: String(msg.fromName || 'Remote Controller').slice(0, 48),
        fromOs: String(msg.fromOs || 'unknown').slice(0, 20),
        ice: DEFAULT_ICE
      });
      return;
    }

    // Host opens a dedicated secondary WebSocket pipe for one session (keeps control socket free & avoids mixing frames!)
    if (msg.t === 'host_join') {
      const sid = String(msg.sid || '');
      const s = sessions.get(sid);
      if (!s || s.hostWs || s.joinKey !== msg.joinKey || !s.ctrlWs || s.ctrlWs.readyState !== WebSocket.OPEN) {
        safeSend(ws, { t: 'relay_closed', sid, reason: 'session_gone' });
        ws.close(1008, 'session unavailable');
        return;
      }
      meta.role = 'host_session';
      meta.sid = sid;
      meta.id = s.hostId;
      meta.peer = s.ctrlWs;
      s.hostWs = ws;

      const ctrlMeta = socketInfo.get(s.ctrlWs);
      if (ctrlMeta) ctrlMeta.peer = ws;

      safeSend(ws, { t: 'pipe_ready', sid, ice: DEFAULT_ICE });
      safeSend(s.ctrlWs, { t: 'pipe_ready', sid, hostId: s.hostId, ice: DEFAULT_ICE });
      return;
    }

    // Forward every other JSON message verbatim to the paired peer!
    if (meta.peer && meta.peer.readyState === WebSocket.OPEN) {
      totalRelayedBytes += Buffer.byteLength(text, 'utf8');
      safeSendRaw(meta.peer, text, false);
    }
  });

  ws.on('close', () => {
    if (meta.role === 'host' && meta.id) {
      const cur = hosts.get(meta.id);
      if (cur && cur.ws === ws) {
        for (const sid of Array.from(cur.sessions)) {
          closeSession(sid, 'host_offline');
        }
        hosts.delete(meta.id);
      }
    } else if (meta.sid) {
      closeSession(meta.sid, meta.role === 'controller' ? 'controller_left' : 'host_left');
    }
  });

  ws.on('error', () => {});
}

wss.on('connection', handleConnection);


// Reap dead sockets reliably (prevents ghost "online" IDs after Wi-Fi/5G drops!)
const interval = setInterval(() => {
  for (const [sid, s] of sessions) {
    if (!s.hostWs && Date.now() - s.createdAt > 15000) closeSession(sid, 'join_timeout');
  }
  for (const client of wss.clients) {
    const info = socketInfo.get(client);
    if (!info) continue;
    if (!info.alive) {
      try { client.terminate(); } catch (_) {}
      continue;
    }
    info.alive = false;
    try { client.ping(); } catch (_) {}
  }
}, HEARTBEAT_MS);

wss.on('close', () => clearInterval(interval));

server.listen(PORT, HOST, () => {
  console.log(`PulseDesk Relay listening on http://${HOST}:${PORT} (WS path: /relay)`);
});
