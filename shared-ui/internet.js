'use strict';

// A native host is reachable through an attended, loopback-only socket.
// PeerJS exchanges WebRTC signaling. Only the two devices carry the session.
window.PulseInternet = (() => {
  const PREFIX = 'pulsedesk-v2-';
  const LABEL = 'pulsedesk-session-2';
  const pending = new Set();
  const incoming = new Set();
  let peer, deskId, port, onStatus, ice, timer, retry = 1000, generation = 0;
  const status = value => { if (onStatus) onStatus(value); };

  // PeerJS returns a Uint8Array for reassembled messages and an ArrayBuffer
  // for smaller ones. Keep the native WebSocket protocol identical in both cases.
  function packet(data) {
    if (!ArrayBuffer.isView(data)) return data;
    const {buffer,byteOffset,byteLength} = data;
    return byteOffset === 0 && byteLength === buffer.byteLength
      ? buffer : buffer.slice(byteOffset, byteOffset + byteLength);
  }

  function receive(dc) {
    if (dc.label !== LABEL || !/^pulsedesk-v2-[1-9]\d{8}$/.test(dc.peer) ||
        dc.serialization !== 'binary' || incoming.size >= 3 || !deskId) {
      dc.close();
      return;
    }
    const remoteId = dc.peer.slice(PREFIX.length);
    let socket, stopped = false, approved = false, hello = false;
    const timeout = setTimeout(close, 70000);
    function close() {
      if (stopped) return;
      stopped = true;
      incoming.delete(close);
      clearTimeout(timeout);
      if (socket) socket.close();
      dc.close();
    }
    incoming.add(close);
    dc.on('error', close);
    dc.on('close', close);
    dc.on('open', () => {
      if (stopped) return;
      try { socket = new WebSocket('ws://127.0.0.1:' + port + '/attended'); }
      catch (_) { close(); return; }
      socket.binaryType = 'arraybuffer';
      socket.onclose = socket.onerror = close;
      socket.onopen = () => dc.send(JSON.stringify({t:'pipe_ready',hostId:deskId}));
      socket.onmessage = e => {
        if (!dc.open || dc.bufferSize > 320) return close();
        if (!approved && typeof e.data === 'string' && JSON.parse(e.data).t === 'auth_ok') {
          approved = true;
          clearTimeout(timeout);
        }
        dc.send(e.data);
      };
    });
    dc.on('data', raw => {
      const data = packet(raw);
      if (stopped || socket?.readyState !== WebSocket.OPEN) return close();
      if (typeof data !== 'string') {
        if (approved && data instanceof ArrayBuffer && data.byteLength < 65536) socket.send(data);
        else close();
        return;
      }
      if (data.length > (approved ? 262144 : 2048)) return close();
      let msg;
      try { msg = JSON.parse(data); } catch (_) { return close(); }
      if (!msg || typeof msg.t !== 'string') return close();
      if (msg.t === 'hello') {
        if (hello) return close();
        hello = true;
        // Never pass credentials supplied by an internet caller to a host.
        socket.send(JSON.stringify({t:'hello', fromId:remoteId, fromOs:String(msg.fromOs||'').slice(0,15),
          fromName:String(msg.fromName||'Controller').slice(0,48)}));
      } else if (approved || msg.t === 'ping' || msg.t === 'bye') socket.send(data);
      else close();
    });
  }

  function connectDirectory() {
    if (!deskId) return;
    const current = ++generation;
    status('connecting');
    try {
      peer = new Peer(PREFIX + deskId, {
        host:'0.peerjs.com', port:443, secure:true, path:'/', key:'peerjs',
        config:{iceServers:ice}, debug:0
      });
    } catch (_) {
      status('unavailable');
      return;
    }
    const p = peer;
    function disconnected() {
      if (generation !== current || !deskId || timer) return;
      status('retrying');
      timer = setTimeout(() => {
        timer = null;
        if (current !== generation) return;
        if (!p.destroyed && p.disconnected) {
          try { p.reconnect(); return; } catch (_) {}
        }
        if (!p.open) connectDirectory();
      },retry);
      retry = Math.min(30000,retry*2);
    }
    p.on('open', () => {
      if (current !== generation) return;
      clearTimeout(timer); timer=null; retry=1000;
      status('online');
      for (const attempt of [...pending]) attempt.start();
    });
    p.on('connection', dc => current===generation ? receive(dc) : dc.close());
    p.on('call', call => call.close());
    p.on('disconnected',disconnected);
    p.on('error', err => {
      if (generation !== current) return;
      if (err.type === 'peer-unavailable') {
        for (const attempt of [...pending]) attempt.fail();
      } else if (err.type === 'unavailable-id') {
        status('conflict');
        disconnected();
      } else if (p.destroyed || !p.open) disconnected();
    });
    p.on('close', disconnected);
  }

  function configure(id, hostPort, servers, changed) {
    port=hostPort;
    if (id === deskId) return;
    generation++;
    clearTimeout(timer); timer=null; retry=1000;
    for (const close of [...incoming]) close();
    for (const attempt of [...pending]) attempt.fail();
    if (peer) peer.destroy();
    peer=null;
    deskId=id;
    ice=servers;
    onStatus=changed;
    if (id) connectDirectory();
    else status('off');
  }

  // Match the WebSocket interface used by the route selector and frame decoder.
  function dial(id) {
    let dc;
    const link = {
      readyState:WebSocket.CONNECTING,
      get bufferedAmount(){return (dc?.dataChannel?.bufferedAmount || 0) + (dc?.bufferSize || 0)*16000;},
      send(data) {
        if (link.readyState !== WebSocket.OPEN || !dc?.open) throw Error('Closed data channel');
        dc.send(data);
      },
      close() {
        if (link.readyState === WebSocket.CLOSED) return;
        pending.delete(attempt);
        link.readyState=WebSocket.CLOSED;
        if (dc) dc.close();
        link.onclose?.();
      }
    };
    const attempt = {
      fail:()=>link.close(),
      start() {
        if (dc || !peer?.open || !pending.has(attempt)) return;
        try {
          dc=peer.connect(PREFIX + id,{label:LABEL, serialization:'binary', reliable:true});
          dc.on('open',()=>{
            if (!pending.delete(attempt)) return dc.close();
            link.readyState=WebSocket.OPEN;
            link.onopen?.();
          });
          dc.on('data',data=>link.onmessage?.({data:packet(data)}));
          dc.on('error',attempt.fail);
          dc.on('close',attempt.fail);
        } catch (_) { attempt.fail(); }
      }
    };
    pending.add(attempt);
    queueMicrotask(attempt.start);
    return link;
  }
  return {configure,dial};
})();

