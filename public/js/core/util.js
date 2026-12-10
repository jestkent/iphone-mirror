// DOM, formatting and storage helpers.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}

function storageArea(kind) {
  try {
    return kind === 'session' ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

// Storage can be missing or throw (private mode, blocked site data). Every
// caller must cope with `null`.
export const store = {
  get(key, kind = 'local') {
    try {
      const raw = storageArea(kind)?.getItem(key);
      return raw == null ? null : JSON.parse(raw);
    } catch {
      return null;
    }
  },
  set(key, value, kind = 'local') {
    try {
      storageArea(kind)?.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  },
  del(key, kind = 'local') {
    try { storageArea(kind)?.removeItem(key); } catch { /* ignore */ }
  },
};

export function fmtClock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function fmtDuration(ms) {
  if (!Number.isFinite(ms)) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s % 60);
  return rest ? `${m} min ${rest} s` : `${m} min`;
}

export function fmtTime(t = Date.now()) {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtBitrate(bps) {
  if (!Number.isFinite(bps)) return '–';
  return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbps` : `${Math.round(bps / 1e3)} kbps`;
}

export function groupDigits(code) {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export class EventLog {
  constructor(limit = 500) {
    this.items = [];
    this.limit = limit;
    this.listeners = new Set();
  }
  add(kind, text) {
    const item = { t: Date.now(), kind, text };
    this.items.push(item);
    if (this.items.length > this.limit) this.items.shift();
    for (const fn of this.listeners) fn(item);
    return item;
  }
  onAdd(fn) {
    this.listeners.add(fn);
  }
  text() {
    return this.items.map((i) => `${new Date(i.t).toISOString()}  ${i.kind.padEnd(5)}  ${i.text}`).join('\n');
  }
}

export function describeBrowser(ua = navigator.userAgent) {
  const iPhone = /iPhone/.test(ua);
  const iPad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const edge = ua.match(/Edg(?:A|iOS)?\/(\d+)/);
  const firefox = ua.match(/(?:Firefox|FxiOS)\/(\d+)/);
  const chrome = ua.match(/(?:Chrome|CriOS)\/(\d+)/);
  const safari = ua.match(/Version\/(\d+(?:\.\d+)?)/);
  const device = iPhone ? 'iPhone' : iPad ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /CrOS/.test(ua) ? 'Chromebook' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC'
      : /Linux/.test(ua) ? 'Linux PC' : 'Device';
  const browser = edge ? `Edge ${edge[1]}` : firefox ? `Firefox ${firefox[1]}` : chrome ? `Chrome ${chrome[1]}`
    : safari ? `Safari ${safari[1]}` : 'browser';
  return { device, browser, label: `${device}, ${browser}` };
}

export function toast(message, ms = 3600) {
  let host = document.getElementById('toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'toast-host';
    host.className = 'toast-host';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.append(host);
  }
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = message;
  host.append(t);
  setTimeout(() => t.remove(), ms);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'sr-only';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

// Keep the screen awake while something is showing. Released automatically
// by the browser when the page is hidden; call again when visible.
export function createWakeLock() {
  let sentinel = null;
  let wanted = false;
  async function acquire() {
    if (!wanted || sentinel || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      sentinel = await navigator.wakeLock.request('screen');
      sentinel.addEventListener('release', () => { sentinel = null; });
    } catch {
      sentinel = null;
    }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') acquire(); });
  return {
    on() { wanted = true; acquire(); },
    off() { wanted = false; sentinel?.release().catch(() => {}); sentinel = null; },
  };
}

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

export function svgIcon(name) {
  const paths = {
    full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    exitfull: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
    pip: '<rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="7" height="6" rx="1"/>',
    stats: '<path d="M5 20V10M12 20V4M19 20v-7"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    gear: '<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
    users: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c.6-3.4 3-5.4 6-5.4s5.4 2 6 5.4"/><path d="M16 4.6a3.2 3.2 0 0 1 0 6.4M18 14.8c1.7.7 2.8 2.4 3.2 5.2"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    rotate: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v4h-4"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ''}</svg>`;
}
