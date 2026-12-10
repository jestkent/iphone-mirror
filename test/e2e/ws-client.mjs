// Minimal WebSocket test client (Node 22 has a global WebSocket).

export class Client {
  constructor(url, opts) {
    this.url = url;
    this.messages = [];
    this.waiters = [];
    this.closeCode = null;
    this.closeReason = '';
    this.ws = opts ? new WebSocket(url, opts) : new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve(this);
      this.ws.onerror = (e) => reject(new Error(`socket error ${e?.message || ''}`));
    });
    this.closed = new Promise((resolve) => {
      this.ws.onclose = (e) => {
        this.closeCode = e.code;
        this.closeReason = e.reason;
        resolve({ code: e.code, reason: e.reason });
      };
    });
    this.ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this.messages.push(m);
      for (const w of [...this.waiters]) {
        if (w.pred(m)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(m);
        }
      }
    };
  }

  next(pred, timeoutMs = 4000, label = 'message') {
    const fn = typeof pred === 'string' ? (m) => m.t === pred : pred;
    const found = this.messages.find(fn);
    if (found) {
      this.messages.splice(this.messages.indexOf(found), 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const w = { pred: fn, resolve };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error(`timed out waiting for ${typeof pred === 'string' ? pred : label}`));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  send(obj) {
    this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
  }

  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }

  async closedWithin(ms = 4000) {
    return Promise.race([
      this.closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('socket did not close')), ms)),
    ]);
  }
}

export function wsBase(httpBase) {
  return httpBase.replace(/^http/, 'ws');
}
