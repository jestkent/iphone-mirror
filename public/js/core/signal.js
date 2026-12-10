// WebSocket client for the signaling room, with reconnects and liveness
// checks. Phones drop sockets often (backgrounding, network changes), so a
// lost socket is normal: the WebRTC connection carries on without it.

// Close codes that mean "don't retry" (see src/room.js).
const TERMINAL = new Set([4000, 4400, 4401, 4403, 4404, 4409, 4410, 4423, 4430]);

export class Signal {
  constructor({ makeUrl, onOpen, onMessage, onClose, onStatus }) {
    this.makeUrl = makeUrl;
    this.onOpen = onOpen;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.onStatus = onStatus;
    this.ws = null;
    this.stopped = true;
    this.attempt = 0;
    this.retryTimer = null;
    this.pingTimer = null;
    this.pongDue = 0;
    this.status = 'idle';
  }

  get isOpen() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.onStatus?.(s);
  }

  connect() {
    this.stopped = false;
    this.open();
  }

  open() {
    clearTimeout(this.retryTimer);
    if (this.stopped) return;
    let ws;
    try {
      ws = new WebSocket(this.makeUrl());
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    this.setStatus('connecting');
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.attempt = 0;
      this.setStatus('open');
      this.startPing();
      this.onOpen?.();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws || typeof e.data !== 'string') return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m?.t === 'pong') {
        this.pongDue = 0;
        return;
      }
      this.onMessage?.(m);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      const terminal = TERMINAL.has(e.code);
      this.setStatus(terminal ? 'closed' : 'reconnecting');
      this.onClose?.(e.code, e.reason, terminal);
      if (!terminal) this.scheduleRetry();
    };
    ws.onerror = () => {};
  }

  scheduleRetry() {
    if (this.stopped) return;
    const delay = Math.min(8000, 400 * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
    this.attempt += 1;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => this.ping(), 20_000);
  }

  stopPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.pongDue = 0;
  }

  ping(timeoutMs = 8000) {
    if (!this.isOpen) return;
    try { this.ws.send('{"t":"ping"}'); } catch { return; }
    const due = Date.now() + timeoutMs;
    this.pongDue = due;
    setTimeout(() => {
      if (this.pongDue === due) this.drop();
    }, timeoutMs + 50);
  }

  // The socket looks open but isn't answering: discard it and reconnect.
  drop() {
    const ws = this.ws;
    if (!ws) return;
    this.ws = null;
    this.stopPing();
    try { ws.close(); } catch { /* ignore */ }
    this.setStatus('reconnecting');
    this.onClose?.(1006, 'timeout', false);
    this.attempt = 0;
    this.scheduleRetry();
  }

  // Call when the page becomes visible again: frozen pages often come back
  // with dead sockets.
  checkNow() {
    if (this.stopped) return;
    if (!this.ws) {
      clearTimeout(this.retryTimer);
      this.attempt = 0;
      this.open();
    } else if (this.isOpen) {
      this.ping(4000);
    }
  }

  send(obj) {
    if (!this.isOpen) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.stopPing();
    const ws = this.ws;
    this.ws = null;
    this.setStatus('idle');
    try { ws?.close(1000, 'bye'); } catch { /* ignore */ }
  }
}

export function wsUrl(roomId, params) {
  const u = new URL(`/ws/${roomId}`, location.href);
  u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
  return u.toString();
}
