import { Room } from './room.js';
import { Limiter } from './limiter.js';
import { json, ROOM_ID_RE, safeEqual, intVar } from './util.js';
import { turnConfigured, sfuConfigured } from './cf-api.js';

export { Room, Limiter };

// Not exported: every named export of the main module must be a Worker
// entrypoint or Durable Object class.
const VERSION = '1.0.0';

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

async function readJson(request, maxChars) {
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!type.startsWith('application/json')) return { error: 'content_type' };
  const text = await request.text();
  if (text.length > maxChars) return { error: 'too_large' };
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

  if (env.ACCESS_CODE && !(await safeEqual(String(access), String(env.ACCESS_CODE)))) {
    return json({ error: 'access_denied', message: 'Enter the access code for this mirror.' }, 401);
  }
  if (mode === 'class' && !sfuConfigured(env)) {
    return json({ error: 'class_unavailable', message: 'Class mode is not set up on this server.' }, 501);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const limiter = env.LIMITER.get(env.LIMITER.idFromName(`ip:${ip}`));
  const limit = await limiter.hit('rooms', intVar(env, 'ROOMS_PER_10_MIN_PER_IP', 60), 10 * 60 * 1000);
  if (!limit.ok) {
    return json(
      { error: 'rate_limited', message: 'Too many new codes from this network. Try again shortly.', retryAfter: limit.retryAfter },
      429,
      { 'Retry-After': String(limit.retryAfter) },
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
