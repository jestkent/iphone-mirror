import { Room } from './room.js';
import { Limiter } from './limiter.js';
import { json, ROOM_ID_RE, safeEqual, intVar, ipKey } from './util.js';
import { turnConfigured, sfuConfigured } from './cf-api.js';

export { Room, Limiter };

// Not exported: every named export of the main module must be a Worker
// entrypoint or Durable Object class.
const VERSION = '1.0.3';

const ROLES = new Set(['viewer', 'sender', 'student']);
const SFU_OPS = new Set(['publish', 'pull', 'answer', 'status']);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/ws/')) return await handleSocket(request, env, url);
      if (url.pathname.startsWith('/api/')) return await handleApi(request, env, url);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error('unhandled', err?.stack || String(err));
      return json({ error: 'internal', message: 'Something went wrong on the server.' }, 500);
    }
  },
};

// Browsers always send Origin on WebSocket and cross-site requests. Pages
// on other sites must not be able to drive this API from a visitor's browser.
function originAllowed(request, url) {
  const origin = request.headers.get('Origin');
  return !origin || origin === url.origin;
}

async function handleSocket(request, env, url) {
  if (request.method !== 'GET' || (request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return json({ error: 'upgrade_required' }, 426);
  }
  if (!originAllowed(request, url)) return json({ error: 'forbidden_origin' }, 403);
  const roomId = url.pathname.slice('/ws/'.length);
  const role = url.searchParams.get('role');
  if (!ROOM_ID_RE.test(roomId) || !ROLES.has(role)) return json({ error: 'bad_request' }, 400);
  const stub = env.ROOM.get(env.ROOM.idFromName(roomId));
  return stub.fetch(request);
}

async function handleApi(request, env, url) {
  const path = url.pathname;

  if (path === '/api/config' && request.method === 'GET') {
    return json({
      version: VERSION,
      accessRequired: Boolean(env.ACCESS_CODE),
      turn: turnConfigured(env),
      classMode: sfuConfigured(env),
      maxStudents: intVar(env, 'MAX_STUDENTS', 60),
    });
  }

  if (!originAllowed(request, url)) return json({ error: 'forbidden_origin' }, 403);

  if (path === '/api/rooms' && request.method === 'POST') return createRoom(request, env);

  const m = path.match(/^\/api\/sfu\/([A-Za-z0-9_-]{22})\/([a-z]+)$/);
  if (m && request.method === 'POST' && SFU_OPS.has(m[2])) return sfuProxy(request, env, m[1], m[2]);

  return json({ error: 'not_found' }, 404);
}

// Reads a request body, giving up as soon as it passes maxBytes, so an
// oversized body is never read into memory.
async function readCapped(request, maxBytes) {
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

async function readJson(request, maxBytes) {
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!type.startsWith('application/json')) return { error: 'content_type' };
  const text = await readCapped(request, maxBytes);
  if (text === null) return { error: 'too_large' };
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'bad_json' };
    return { value };
  } catch {
    return { error: 'bad_json' };
  }
}

async function createRoom(request, env) {
  const body = await readJson(request, 4096);
  if (body.error) return json({ error: body.error }, 400);
  const { roomId, mode = 'p2p', access = '' } = body.value;

  if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) return json({ error: 'bad_room' }, 400);
  if (mode !== 'p2p' && mode !== 'class') return json({ error: 'bad_mode' }, 400);
  // Public anyway (see /api/config), so it can be answered before the access check.
  if (mode === 'class' && !sfuConfigured(env)) {
    return json({ error: 'class_unavailable', message: 'Class mode is not set up on this server.' }, 501);
  }

  // Compared before the limiter is asked, but the answer only goes out if
  // this network isn't locked out, so a locked-out guesser learns nothing.
  const accessOk = !env.ACCESS_CODE || (await safeEqual(String(access), String(env.ACCESS_CODE)));
  const network = ipKey(request.headers.get('CF-Connecting-IP') || 'local');
  const limiter = env.LIMITER.get(env.LIMITER.idFromName(`net:${network}`));
  const verdict = await limiter.admit({
    accessOk,
    fails: { limit: intVar(env, 'ACCESS_FAILS_PER_15_MIN_PER_IP', 10), windowMs: 15 * 60 * 1000 },
    rooms: { limit: intVar(env, 'ROOMS_PER_10_MIN_PER_IP', 60), windowMs: 10 * 60 * 1000 },
  });
  if (verdict.reason === 'access_denied') {
    return json({ error: 'access_denied', message: 'Enter the access code for this mirror.' }, 401);
  }
  if (!verdict.ok) {
    const message = verdict.reason === 'access_locked'
      ? 'Too many wrong access codes from this network. Try again later.'
      : 'Too many new codes from this network. Try again shortly.';
    return json(
      { error: verdict.reason, message, retryAfter: verdict.retryAfter },
      429,
      { 'Retry-After': String(verdict.retryAfter) },
    );
  }

  const stub = env.ROOM.get(env.ROOM.idFromName(roomId));
  const result = await stub.init({ roomId, mode });
  if (!result.ok) return json({ error: result.error }, 409);
  return json(result, 201);
}

async function sfuProxy(request, env, roomId, op) {
  if (!sfuConfigured(env)) return json({ error: 'class_unavailable' }, 501);
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || token.length > 128) return json({ error: 'unauthorized' }, 401);
  const body = await readJson(request, 128 * 1024);
  if (body.error) return json({ error: body.error }, 400);
  const stub = env.ROOM.get(env.ROOM.idFromName(roomId));
  const r = await stub.sfu(op, token, body.value);
  return json(r.body, r.status);
}
