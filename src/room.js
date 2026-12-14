import { DurableObject } from 'cloudflare:workers';
import { mintTurn, revokeTurn, turnConfigured, sfuConfigured, Sfu } from './cf-api.js';
import { randomToken, shortId, sha256b64, intVar, cleanName } from './util.js';

// One Room per pairing session. The room relays end-to-end encrypted
// signaling between one laptop (viewer) and one iPhone (sender), enforces
// who may connect, hands out short-lived TURN credentials, and in class
// mode brokers access to the Cloudflare SFU. It never sees video, and it
// cannot read the signaling it relays (that is encrypted with a key that
// only exists in the QR code).

export const CLOSE = {
  REPLACED: 4000,
  BAD_REQUEST: 4400,
  UNAUTHORIZED: 4401,
  BLOCKED: 4403,
  NOT_FOUND: 4404,
  BUSY: 4409,
  ENDED: 4410,
  LOCKED: 4423,
  RATE: 4429,
  FULL: 4430,
};

const MAX_MESSAGE_CHARS = 64 * 1024;
const IDLE_MS = 10 * 60 * 1000;          // end a room 10 min after the last socket leaves
const PENDING_GRACE_MS = 90 * 1000;      // time to approve an iPhone that already scanned
const TOMBSTONE_MS = 48 * 3600 * 1000;   // remember ended rooms so their IDs can't be reused
const STUN_ONLY = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
const BUCKET = { capacity: 80, refillPerSec: 30 };
const ROTATIONS = [0, 90, 180, 270];
// Class-mode video relay requests per person per minute. Normal use is a
// few (connect, answer, a status check every 10 seconds); each one costs a
// call to Cloudflare's SFU, so a student link can't be used to flood it.
const SFU_OPS_PER_MIN = 30;

const ENDED_TEXT = {
  viewer: 'The laptop ended this session.',
  sender: 'The iPhone ended this session.',
  blocked: 'The laptop blocked this iPhone.',
  expired: 'This code expired. Scan the new code on the laptop.',
  idle: 'This session ended after being idle.',
  'max-time': 'This session reached its time limit.',
};

function reject(code, reason) {
  // Accept then immediately close, so the browser sees our close code and
  // reason instead of a generic connection failure.
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.close(code, reason.slice(0, 120));
  return new Response(null, { status: 101, webSocket: client });
}

function safeSend(ws, text) {
  try { ws.send(text); } catch { /* socket already gone */ }
}

// Sockets this object has started closing. Closing a socket twice, or
// echoing a close we started ourselves, can leave the handshake unfinished.
const closing = new WeakSet();

function safeClose(ws, code, reason) {
  if (closing.has(ws)) return;
  closing.add(ws);
  try { ws.close(code, reason); } catch { /* already closed */ }
}

// Tell a client why it's being disconnected, then close. Clients act on
// the message right away and close their end, so the UI never waits on the
// close handshake (which can take seconds when the close starts here).
function dismiss(ws, code, msg) {
  if (closing.has(ws)) return;
  safeSend(ws, JSON.stringify({ t: 'ended', ...msg }));
  safeClose(ws, code, msg.message.slice(0, 120));
}

function isOpen(ws) {
  return ws.readyState === 1;
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.meta = null;
    this.buckets = new WeakMap();
    this.sfuHits = new Map();
    this.departed = new Set();
    this.minting = null;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get('meta')) ?? null;
    });
  }

  get pairingTtlMs() { return intVar(this.env, 'PAIRING_TTL_SECONDS', 150) * 1000; }
  get maxSessionMs() { return intVar(this.env, 'MAX_SESSION_HOURS', 12) * 3600 * 1000; }
  get maxStudents() { return intVar(this.env, 'MAX_STUDENTS', 60); }

  async save() {
    await this.ctx.storage.put('meta', this.meta);
  }

  // Open sockets, not counting ones we've already started closing (their
  // readyState can still read OPEN until the close frame goes out).
  sockets(role, exclude) {
    const list = role ? this.ctx.getWebSockets(role) : this.ctx.getWebSockets();
    return list.filter((ws) => ws !== exclude && isOpen(ws) && !closing.has(ws));
  }

  sendTo(role, obj, exclude) {
    const text = JSON.stringify(obj);
    for (const ws of this.sockets(role, exclude)) safeSend(ws, text);
  }

  presence(exclude) {
    return {
      viewer: this.sockets('viewer', exclude).length > 0,
      sender: this.sockets('sender', exclude).length > 0,
    };
  }

  iceServers() {
    return this.meta?.turn?.iceServers?.length ? this.meta.turn.iceServers : STUN_ONLY;
  }

  // ---------------------------------------------------------------- RPC

  async init({ roomId, mode }) {
    if (this.meta) return { ok: false, error: 'exists' };
    const now = Date.now();
    const viewerToken = randomToken();
    this.meta = {
      v: 1,
      roomId,
      mode,
      createdAt: now,
      pairingDeadline: now + this.pairingTtlMs,
      maxEndAt: now + this.maxSessionMs,
      ended: false,
      endedAt: 0,
      endReason: '',
      viewerTokenHash: await sha256b64(viewerToken),
      sender: null,
      everApproved: false,
      turn: null,
      turnMints: 0,
      idleSince: now,
      cls: mode === 'class' ? { locked: false, publisher: null, pubVersion: 0, rotation: 0 } : null,
    };
    await this.save();
    await this.scheduleAlarm();
    return {
      ok: true,
      viewerToken,
      mode,
      pairingDeadline: this.meta.pairingDeadline,
      maxEndAt: this.meta.maxEndAt,
    };
  }

  // ---------------------------------------------------------- WebSockets

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get('role');
    const token = url.searchParams.get('token') || '';

    // Do all the async hashing first. Everything from the checks below to
    // acceptWebSocket runs without awaiting, so two phones connecting at
    // the same moment can't both pass the "one phone" check.
    const tokenHash = token ? await sha256b64(token) : '';
    const freshToken = randomToken();
    const freshHash = await sha256b64(freshToken);

    const meta = this.meta;
    if (!meta) return reject(CLOSE.NOT_FOUND, 'This code has expired. Scan the new code on the laptop.');
    if (meta.ended) {
      // A code that was never used and has been replaced reads as "expired".
      if (meta.endReason === 'expired') return reject(CLOSE.NOT_FOUND, ENDED_TEXT.expired);
      return reject(CLOSE.ENDED, ENDED_TEXT[meta.endReason] || 'This session has ended.');
    }

    const now = Date.now();
    let issuedToken = null;
    let attachment;

    if (role === 'viewer') {
      if (!tokenHash || tokenHash !== meta.viewerTokenHash) return reject(CLOSE.UNAUTHORIZED, 'Not allowed.');
      for (const old of this.sockets('viewer')) {
        dismiss(old, CLOSE.REPLACED, { reason: 'replaced', message: 'Opened in another tab.' });
      }
      attachment = { role, id: shortId(), at: now };
    } else if (role === 'sender') {
      const known = Boolean(meta.sender && tokenHash && tokenHash === meta.sender.tokenHash);
      const connected = this.sockets('sender');
      if (meta.sender?.approved) {
        if (!known) return reject(CLOSE.BUSY, 'Another iPhone is already mirroring to this laptop.');
      } else {
        if (!known && now > meta.pairingDeadline) return reject(CLOSE.NOT_FOUND, ENDED_TEXT.expired);
        if (!known && connected.length) {
          return reject(CLOSE.BUSY, 'Another iPhone is connecting to this laptop right now.');
        }
        if (!known) {
          issuedToken = freshToken;
          meta.sender = { tokenHash: freshHash, approved: false };
        }
        meta.pairingDeadline = Math.max(meta.pairingDeadline, now + PENDING_GRACE_MS);
      }
      for (const old of connected) {
        dismiss(old, CLOSE.REPLACED, { reason: 'replaced', message: 'Reconnected from another tab.' });
      }
      attachment = { role, id: shortId(), at: now };
    } else if (role === 'student') {
      if (meta.mode !== 'class') return reject(CLOSE.NOT_FOUND, 'This is not a class session.');
      if (meta.cls.locked) return reject(CLOSE.LOCKED, 'The teacher has locked this class.');
      if (this.sockets('student').length >= this.maxStudents) return reject(CLOSE.FULL, 'This class is full.');
      issuedToken = freshToken;
      attachment = { role, id: shortId(), at: now, tokenHash: freshHash, name: '' };
    } else {
      return reject(CLOSE.BAD_REQUEST, 'Unknown role.');
    }

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment(attachment);

    meta.idleSince = null;
    await this.save();
    await this.scheduleAlarm();

    safeSend(server, JSON.stringify({
      t: 'joined',
      role,
      id: attachment.id,
      token: issuedToken,
      mode: meta.mode,
      approved: Boolean(meta.sender?.approved),
      peers: this.presence(),
      iceServers: this.iceServers(),
      turn: turnConfigured(this.env),
      pairingDeadline: meta.pairingDeadline,
      maxEndAt: meta.maxEndAt,
      cls: meta.cls ? this.classState(role) : null,
    }));

    if (role === 'viewer') {
      this.sendTo('sender', { t: 'peer', role: 'viewer', present: true });
    } else if (role === 'sender') {
      this.sendTo('viewer', { t: 'peer', role: 'sender', present: true, approved: Boolean(meta.sender?.approved) });
    }
    if (meta.cls) this.broadcastClass();

    // TURN is only worth minting once a phone (or a student) is actually here.
    if (role !== 'viewer') this.ensureTurn()?.catch(() => {});

    return new Response(null, { status: 101, webSocket: client });
  }

  allow(ws) {
    const now = Date.now();
    let b = this.buckets.get(ws);
    if (!b) {
      b = { tokens: BUCKET.capacity, at: now };
      this.buckets.set(ws, b);
    }
    b.tokens = Math.min(BUCKET.capacity, b.tokens + ((now - b.at) / 1000) * BUCKET.refillPerSec);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return safeClose(ws, 1003, 'Text messages only.');
    if (message.length > MAX_MESSAGE_CHARS) return safeClose(ws, 1009, 'Message too large.');
    if (!this.allow(ws)) return safeClose(ws, CLOSE.RATE, 'Too many messages.');

    const att = ws.deserializeAttachment();
    const meta = this.meta;
    if (!att) return safeClose(ws, CLOSE.BAD_REQUEST, 'Unknown connection.');
    if (!meta || meta.ended) return safeClose(ws, CLOSE.ENDED, 'This session has ended.');

    let m;
    try { m = JSON.parse(message); } catch { return; }
    if (!m || typeof m !== 'object') return;

    switch (m.t) {
      case 'relay':
        return this.relay(att.role, m.d);

      case 'approve':
        if (att.role !== 'viewer' || !meta.sender || meta.sender.approved) return;
        meta.sender.approved = true;
        meta.everApproved = true;
        await this.save();
        await this.scheduleAlarm();
        this.sendTo('sender', { t: 'approved' });
        if (meta.cls) this.broadcastClass();
        return;

      case 'block':
        if (att.role !== 'viewer') return;
        for (const s of this.sockets('sender')) {
          dismiss(s, CLOSE.BLOCKED, { reason: 'blocked', message: ENDED_TEXT.blocked });
        }
        return this.end('blocked');

      case 'end':
        if (att.role === 'viewer') return this.end(m.reason === 'rotate' && !meta.everApproved ? 'expired' : 'viewer');
        if (att.role === 'sender' && meta.sender?.approved) return this.end('sender');
        return;

      case 'lock':
        if (att.role !== 'viewer' || !meta.cls) return;
        meta.cls.locked = Boolean(m.on);
        await this.save();
        return this.broadcastClass();

      case 'kick':
        if (att.role !== 'viewer' || !meta.cls) return;
        for (const s of this.sockets('student')) {
          if (s.deserializeAttachment()?.id === m.id) {
            dismiss(s, CLOSE.BLOCKED, { reason: 'removed', message: 'The teacher removed you from this class.' });
          }
        }
        return this.broadcastClass();

      case 'view': {
        // Which way up the teacher shows the picture; students follow.
        if (att.role !== 'viewer' || !meta.cls) return;
        const { rotation } = m;
        if (!ROTATIONS.includes(rotation) || (meta.cls.rotation || 0) === rotation) return;
        meta.cls.rotation = rotation;
        await this.save();
        return this.broadcastClass();
      }

      case 'name':
        if (att.role !== 'student') return;
        att.name = cleanName(m.name);
        ws.serializeAttachment(att);
        return this.broadcastClass();

      default:
        return;
    }
  }

  relay(fromRole, d) {
    if (fromRole !== 'viewer' && fromRole !== 'sender') return;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return;
    const text = JSON.stringify({ t: 'relay', d });
    if (text.length > MAX_MESSAGE_CHARS) return;
    const to = fromRole === 'viewer' ? 'sender' : 'viewer';
    for (const ws of this.sockets(to)) safeSend(ws, text);
  }

  async webSocketClose(ws, code, reason) {
    // Acknowledge a close the client started (unless we started it).
    if (!closing.has(ws)) {
      const echo = code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code);
      if (echo) safeClose(ws, code, reason);
      else safeClose(ws);
    }
    await this.onLeave(ws);
  }

  async webSocketError(ws) {
    await this.onLeave(ws);
  }

  async onLeave(ws) {
    const att = ws.deserializeAttachment();
    if (!att || this.departed.has(att.id)) return;
    this.departed.add(att.id);
    const meta = this.meta;
    if (!meta || meta.ended) return;

    if (att.role === 'viewer' && !this.sockets('viewer', ws).length) {
      this.sendTo('sender', { t: 'peer', role: 'viewer', present: false }, ws);
    } else if (att.role === 'sender' && !this.sockets('sender', ws).length) {
      this.sendTo('viewer', { t: 'peer', role: 'sender', present: false }, ws);
    }
    if (meta.cls) this.broadcastClass(ws);

    if (!this.sockets(null, ws).length) {
      meta.idleSince = Date.now();
      await this.save();
      await this.scheduleAlarm();
    }
  }

  // ------------------------------------------------------------- TURN

  ensureTurn() {
    const meta = this.meta;
    if (!meta || meta.ended || !turnConfigured(this.env)) return null;
    const now = Date.now();
    if (meta.turn && meta.turn.expiresAt - now > 10 * 60 * 1000) return null;
    if (this.minting) return this.minting;
    if (meta.turnMints >= 6) return null;
    this.minting = (async () => {
      const ttl = Math.max(600, Math.ceil((meta.maxEndAt - now) / 1000) + 300);
      const minted = await mintTurn(this.env, ttl).catch(() => null);
      if (!minted || !this.meta || this.meta.ended) return;
      const previous = this.meta.turn?.usernames || [];
      this.meta.turn = { iceServers: minted.iceServers, usernames: minted.usernames, expiresAt: now + ttl * 1000 };
      this.meta.turnMints += 1;
      await this.save();
      const msg = { t: 'ice', iceServers: this.iceServers() };
      this.sendTo('viewer', msg);
      this.sendTo('sender', msg);
      this.sendTo('student', msg);
      // Old credentials are about to expire anyway; revoke them so they
      // can't be reused.
      for (const u of previous) revokeTurn(this.env, u).catch(() => {});
    })().finally(() => { this.minting = null; });
    return this.minting;
  }

  // ------------------------------------------------------------- Class

  classState(role, exclude) {
    const c = this.meta.cls;
    const students = this.sockets('student', exclude);
    const state = {
      locked: c.locked,
      live: Boolean(c.publisher),
      pubVersion: c.pubVersion,
      rotation: c.rotation || 0,
      count: students.length,
    };
    if (role === 'viewer') {
      state.students = students.map((s) => {
        const a = s.deserializeAttachment() || {};
        return { id: a.id, name: a.name || '' };
      });
    }
    return state;
  }

  broadcastClass(exclude) {
    if (!this.meta?.cls) return;
    for (const role of ['viewer', 'sender', 'student']) {
      const text = JSON.stringify({ t: 'class', ...this.classState(role, exclude) });
      for (const ws of this.sockets(role, exclude)) safeSend(ws, text);
    }
  }

  sfuAllowed(key) {
    const now = Date.now();
    const recent = (this.sfuHits.get(key) || []).filter((t) => now - t < 60_000);
    const ok = recent.length < SFU_OPS_PER_MIN;
    if (ok) recent.push(now);
    this.sfuHits.set(key, recent);
    return ok;
  }

  async identify(token) {
    if (!token || typeof token !== 'string') return null;
    const hash = await sha256b64(token);
    const meta = this.meta;
    if (hash === meta.viewerTokenHash) return { role: 'viewer', key: 'viewer' };
    if (meta.sender && hash === meta.sender.tokenHash) return { role: 'sender', key: 'sender' };
    for (const ws of this.sockets('student')) {
      const a = ws.deserializeAttachment();
      if (a?.tokenHash === hash) return { role: 'student', key: `student:${a.id}` };
    }
    return null;
  }

  async sfu(op, token, body) {
    const meta = this.meta;
    if (!meta || meta.ended) return { status: 410, body: { error: 'ended' } };
    if (meta.mode !== 'class') return { status: 404, body: { error: 'not_class' } };
    if (!sfuConfigured(this.env)) return { status: 501, body: { error: 'class_unavailable' } };
    const who = await this.identify(token);
    if (!who) return { status: 401, body: { error: 'unauthorized' } };
    if (!this.sfuAllowed(who.key)) return { status: 429, body: { error: 'rate_limited' } };

    const sdpOk = (s) => typeof s === 'string' && s.length > 10 && s.length < 100_000;
    const sfu = new Sfu(this.env);

    try {
      if (op === 'publish') {
        if (who.role !== 'sender' || !meta.sender?.approved) return { status: 403, body: { error: 'not_approved' } };
        if (!sdpOk(body.sdp) || typeof body.mid !== 'string' || body.mid.length > 16) {
          return { status: 400, body: { error: 'bad_request' } };
        }
        const session = await sfu.newSession();
        const res = await sfu.newTracks(session.sessionId, {
          sessionDescription: { type: 'offer', sdp: body.sdp },
          tracks: [{ location: 'local', mid: body.mid, trackName: 'screen' }],
        });
        if (!this.meta || this.meta.ended) return { status: 410, body: { error: 'ended' } };
        this.meta.cls.publisher = { sessionId: session.sessionId, trackName: 'screen', at: Date.now() };
        this.meta.cls.pubVersion += 1;
        await this.save();
        this.broadcastClass();
        return { status: 200, body: { sessionId: session.sessionId, answer: res.sessionDescription, pubVersion: this.meta.cls.pubVersion } };
      }

      if (op === 'pull') {
        if (who.role !== 'viewer' && who.role !== 'student') return { status: 403, body: { error: 'forbidden' } };
        const pub = meta.cls.publisher;
        if (!pub) return { status: 409, body: { error: 'not_live' } };
        const session = await sfu.newSession();
        const res = await sfu.newTracks(session.sessionId, {
          tracks: [{ location: 'remote', sessionId: pub.sessionId, trackName: pub.trackName }],
        });
        await this.ctx.storage.put(`own:${session.sessionId}`, who.key);
        return {
          status: 200,
          body: {
            sessionId: session.sessionId,
            offer: res.sessionDescription,
            renegotiate: Boolean(res.requiresImmediateRenegotiation),
            pubVersion: meta.cls.pubVersion,
          },
        };
      }

      if (op === 'answer') {
        if (typeof body.sessionId !== 'string' || !sdpOk(body.sdp)) return { status: 400, body: { error: 'bad_request' } };
        const owner = await this.ctx.storage.get(`own:${body.sessionId}`);
        if (owner !== who.key) return { status: 403, body: { error: 'forbidden' } };
        await sfu.renegotiate(body.sessionId, { type: 'answer', sdp: body.sdp });
        return { status: 200, body: { ok: true } };
      }

      if (op === 'status') {
        if (who.role !== 'sender') return { status: 403, body: { error: 'forbidden' } };
        const pub = meta.cls.publisher;
        if (!pub) return { status: 200, body: { live: false } };
        const s = await sfu.getSession(pub.sessionId);
        const track = (s.tracks || []).find((t) => t.trackName === pub.trackName);
        return { status: 200, body: { live: Boolean(track && track.status === 'active'), status: track?.status || 'missing' } };
      }

      return { status: 404, body: { error: 'unknown_op' } };
    } catch (err) {
      console.warn('sfu error', err?.message || err);
      return { status: 502, body: { error: 'sfu_failed', code: err?.code || '' } };
    }
  }

  // ------------------------------------------------------- Lifecycle

  async scheduleAlarm() {
    const m = this.meta;
    if (!m) return;
    let at;
    if (m.ended) {
      at = m.endedAt + TOMBSTONE_MS;
    } else {
      at = m.maxEndAt;
      if (!m.everApproved) at = Math.min(at, m.pairingDeadline + 1000);
      if (m.idleSince) at = Math.min(at, m.idleSince + IDLE_MS);
    }
    await this.ctx.storage.setAlarm(Math.max(at, Date.now() + 1000));
  }

  async alarm() {
    const m = this.meta;
    if (!m) return;
    const now = Date.now();

    if (m.ended) {
      if (now >= m.endedAt + TOMBSTONE_MS - 1000) {
        await this.ctx.storage.deleteAll();
        this.meta = null;
        return;
      }
      return this.scheduleAlarm();
    }

    if (now >= m.maxEndAt) return this.end('max-time');
    if (!m.everApproved && now >= m.pairingDeadline) return this.end('expired');

    const live = this.sockets().length;
    if (live === 0) {
      if (!m.idleSince) {
        m.idleSince = now;
        await this.save();
      } else if (now >= m.idleSince + IDLE_MS) {
        return this.end('idle');
      }
    } else if (m.idleSince) {
      m.idleSince = null;
      await this.save();
    }
    return this.scheduleAlarm();
  }

  async end(reason) {
    const m = this.meta;
    if (!m || m.ended) return;
    const usernames = m.turn?.usernames || [];
    m.ended = true;
    m.endedAt = Date.now();
    m.endReason = reason;
    m.turn = null;
    m.sender = m.sender ? { ...m.sender, approved: false } : null;
    if (m.cls) m.cls.publisher = null;
    await this.save();

    const message = ENDED_TEXT[reason] || 'This session has ended.';
    for (const ws of this.sockets()) dismiss(ws, CLOSE.ENDED, { reason, message });
    for (const u of usernames) revokeTurn(this.env, u).catch(() => {});
    await this.scheduleAlarm();
  }
}
