// Cloudflare Realtime APIs: TURN credentials and the SFU (class mode).
// Secrets never leave the Worker; browsers only ever see short-lived
// TURN credentials and SFU session descriptions.

const DEFAULT_BASE = 'https://rtc.live.cloudflare.com/v1';

function base(env) {
  // CF_RTC_BASE exists only so tests can point at a mock server.
  return (env.CF_RTC_BASE || DEFAULT_BASE).replace(/\/+$/, '');
}

async function call(url, init, timeoutMs = 8000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  let body = null;
  const text = await res.text();
  if (text) {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  return { ok: res.ok, status: res.status, body };
}

export function turnConfigured(env) {
  return Boolean(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN);
}

export function sfuConfigured(env) {
  return Boolean(env.SFU_APP_ID && env.SFU_APP_TOKEN);
}

// Browsers time out on TURN URLs that use port 53, so drop those.
export function sanitizeIceServers(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((server) => server && typeof server === 'object')
    .map((server) => {
      const urls = (Array.isArray(server?.urls) ? server.urls : [server?.urls])
        .filter((u) => typeof u === 'string' && /^(stun|turns?):/.test(u) && !/:53(\?|$)/.test(u));
      const out = { urls };
      if (typeof server.username === 'string') out.username = server.username;
      if (typeof server.credential === 'string') out.credential = server.credential;
      return out;
    })
    .filter((server) => server.urls.length > 0);
}

export async function mintTurn(env, ttlSeconds) {
  if (!turnConfigured(env)) return null;
  const url = `${base(env)}/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`;
  const r = await call(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: Math.round(ttlSeconds) }),
  });
  if (!r.ok || !Array.isArray(r.body?.iceServers)) {
    console.warn('TURN mint failed', r.status);
    return null;
  }
  const iceServers = sanitizeIceServers(r.body.iceServers);
  const usernames = [...new Set(iceServers.map((s) => s.username).filter(Boolean))];
  return { iceServers, usernames };
}

export async function revokeTurn(env, username) {
  if (!turnConfigured(env) || !username) return false;
  const url = `${base(env)}/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/${encodeURIComponent(username)}/revoke`;
  const r = await call(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}` },
  });
  return r.ok;
}

export class Sfu {
  constructor(env) {
    this.root = `${base(env)}/apps/${encodeURIComponent(env.SFU_APP_ID)}`;
    this.headers = { Authorization: `Bearer ${env.SFU_APP_TOKEN}`, 'Content-Type': 'application/json' };
  }

  async newSession() {
    const r = await call(`${this.root}/sessions/new`, { method: 'POST', headers: this.headers });
    if (!r.ok || !r.body?.sessionId) throw new SfuError('session', r);
    return r.body;
  }

  async newTracks(sessionId, payload) {
    const r = await call(`${this.root}/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
      method: 'POST', headers: this.headers, body: JSON.stringify(payload),
    });
    if (!r.ok || !r.body || r.body.errorCode) throw new SfuError('tracks', r);
    const failed = (r.body.tracks || []).find((t) => t.errorCode);
    if (failed) throw new SfuError('track', { status: r.status, body: failed });
    return r.body;
  }

  async renegotiate(sessionId, sessionDescription) {
    const r = await call(`${this.root}/sessions/${encodeURIComponent(sessionId)}/renegotiate`, {
      method: 'PUT', headers: this.headers, body: JSON.stringify({ sessionDescription }),
    });
    if (!r.ok || r.body?.errorCode) throw new SfuError('renegotiate', r);
    return r.body || {};
  }

  async getSession(sessionId) {
    const r = await call(`${this.root}/sessions/${encodeURIComponent(sessionId)}`, { method: 'GET', headers: this.headers });
    if (!r.ok) throw new SfuError('get', r);
    return r.body || {};
  }
}

export class SfuError extends Error {
  constructor(step, r) {
    super(`SFU ${step} failed (${r?.status}): ${r?.body?.errorCode || ''} ${r?.body?.errorDescription || ''}`.trim());
    this.step = step;
    this.status = r?.status;
    this.code = r?.body?.errorCode || '';
  }
}
