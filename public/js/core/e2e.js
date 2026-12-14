// End-to-end encrypted signaling between the laptop (viewer) and the
// iPhone (sender).
//
// The only secret is K: 16 random bytes created by the laptop and shown in
// the QR code as the URL fragment (browsers never send fragments to
// servers). Everything else is derived from K with HKDF-SHA-256:
//
//   roomId      public room name the server sees (one-way: can't recover K)
//   staticKey   AES-256-GCM key for the two handshake messages
//   sasKey      HMAC key for the 6-digit match code
//   frameKey    AES-128 key for class-mode video frames
//
// Handshake: the phone sends hello{nS}; the laptop answers helloAck{nS, nV}
// with a fresh nonce. Both derive a session key from K and (nS, nV), so
// every session has a fresh key and replayed messages fail to decrypt.
// Session messages carry a strictly increasing sequence number in the AES
// additional data. The WebRTC offer and answer (which contain the DTLS
// certificate fingerprints) travel inside this channel, so the signaling
// server cannot substitute its own certificates: the video stream is
// end-to-end encrypted to whoever holds K.

import { b64uEncode, b64uDecode, randomBytes, concatBytes } from './b64.js';

const te = new TextEncoder();
const td = new TextDecoder();
const SALT = te.encode('vmirror/v1');

export function parseSecret(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(text)) return null;
  try {
    const bytes = b64uDecode(text);
    return bytes.length === 16 ? bytes : null;
  } catch {
    return null;
  }
}

export function newSecret() {
  return randomBytes(16);
}

function hkdf(info) {
  return { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: te.encode(info) };
}

export async function deriveRoom(K) {
  const ikm = await crypto.subtle.importKey('raw', K, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const [roomBits, frameBits, staticKey, sasKey] = await Promise.all([
    crypto.subtle.deriveBits(hkdf('room-id'), ikm, 128),
    crypto.subtle.deriveBits(hkdf('frame-key'), ikm, 128),
    crypto.subtle.deriveKey(hkdf('static-enc'), ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    crypto.subtle.deriveKey(hkdf('sas'), ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
  ]);
  return {
    secret: b64uEncode(K),
    roomId: b64uEncode(new Uint8Array(roomBits)),
    frameKey: new Uint8Array(frameBits),
    ikm,
    staticKey,
    sasKey,
  };
}

export async function seal(key, aad, obj) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: te.encode(aad) },
    key,
    te.encode(JSON.stringify(obj)),
  );
  return { i: b64uEncode(iv), c: b64uEncode(new Uint8Array(ct)) };
}

export async function open(key, aad, env) {
  const iv = b64uDecode(env.i);
  if (iv.length !== 12) throw new Error('bad iv');
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: te.encode(aad) },
    key,
    b64uDecode(env.c),
  );
  return JSON.parse(td.decode(pt));
}

export async function matchCode(sasKey, nS, nV) {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', sasKey, concatBytes(te.encode('sas'), nS, nV)));
  const n = ((mac[0] << 24) | (mac[1] << 16) | (mac[2] << 8) | mac[3]) >>> 0;
  return String(n % 1_000_000).padStart(6, '0');
}

export function authMessage(roomId, nS, nV) {
  return te.encode(`vm1|auth|${roomId}|${nS}|${nV}`);
}

const NONCE_RE = /^[A-Za-z0-9_-]{22}$/;

// Control characters, zero-width characters and text-direction overrides:
// invisible, and able to make a name in the Allow prompt read as something
// else. The phone chooses its own name, so it's treated as untrusted text.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

export function cleanDevice(dev) {
  const name = typeof dev?.name === 'string' ? dev.name.replace(INVISIBLE, '').trim().slice(0, 40) : '';
  const ua = typeof dev?.ua === 'string' ? dev.ua.replace(INVISIBLE, '').trim().slice(0, 60) : '';
  return { name: name || 'iPhone', ua };
}

export class SecureChannel {
  /**
   * @param {object} o
   * @param {'viewer'|'sender'} o.role
   * @param {object} o.room   result of deriveRoom()
   * @param {(d: object) => void} o.send   relays an envelope to the peer
   * @param {(type: string, data?: any) => void} o.onEvent
   * @param {() => (string|null)} [o.currentPcId]  viewer only
   */
  constructor({ role, room, send, onEvent, currentPcId }) {
    this.role = role;
    this.peerRole = role === 'viewer' ? 'sender' : 'viewer';
    this.room = room;
    this.send = send;
    this.onEvent = onEvent;
    this.currentPcId = currentPcId || (() => null);
    this.session = null;
    this.pendingNS = null;
    this.inbox = Promise.resolve();
    this.outbox = Promise.resolve();
    this.failures = 0;
  }

  get established() {
    return Boolean(this.session);
  }

  aadStatic(from) {
    return `vm1|h|${from}|${this.room.roomId}`;
  }

  aadSession(from, n) {
    return `vm1|s|${from}|${this.room.roomId}|${n}`;
  }

  // Phone side: start (or restart) a session.
  hello(dev) {
    return this.enqueueOut(async () => {
      this.pendingNS = b64uEncode(randomBytes(16));
      const env = await seal(this.room.staticKey, this.aadStatic(this.role), { type: 'hello', nS: this.pendingNS, dev });
      this.send({ v: 1, k: 'h', ...env });
    });
  }

  handle(d) {
    this.inbox = this.inbox.then(() => this.process(d)).catch((err) => this.onEvent('error', err));
    return this.inbox;
  }

  async process(d) {
    if (!d || d.v !== 1 || typeof d.i !== 'string' || typeof d.c !== 'string') return;

    if (d.k === 'h') {
      let msg;
      try {
        msg = await open(this.room.staticKey, this.aadStatic(this.peerRole), d);
      } catch {
        return this.fail('handshake');
      }
      if (this.role === 'viewer' && msg.type === 'hello' && NONCE_RE.test(msg.nS)) {
        const nV = b64uEncode(randomBytes(16));
        await this.establish(msg.nS, nV);
        const pcId = this.currentPcId();
        await this.enqueueOut(async () => {
          const env = await seal(this.room.staticKey, this.aadStatic(this.role), { type: 'helloAck', nS: msg.nS, nV, pcId });
          this.send({ v: 1, k: 'h', ...env });
        });
        this.onEvent('hello', { dev: cleanDevice(msg.dev), code: this.session.code });
      } else if (this.role === 'sender' && msg.type === 'helloAck') {
        if (msg.nS !== this.pendingNS || !NONCE_RE.test(msg.nV)) return;
        this.pendingNS = null;
        await this.establish(msg.nS, msg.nV);
        this.onEvent('session', { code: this.session.code, peerPcId: typeof msg.pcId === 'string' ? msg.pcId : null });
      }
      return;
    }

    if (d.k === 's') {
      if (!Number.isInteger(d.n) || d.n < 1) return;
      // Messages sent just before a re-key can still be in flight, so the
      // previous session stays valid for a few seconds after a handshake.
      const candidates = [this.session];
      if (this.prevSession && Date.now() - this.prevSession.retiredAt < 10_000) candidates.push(this.prevSession);
      for (const s of candidates) {
        if (!s || d.n <= s.recvSeq) continue;
        let msg;
        try {
          msg = await open(s.key, this.aadSession(this.peerRole, d.n), d);
        } catch {
          continue;
        }
        s.recvSeq = d.n;
        this.failures = 0;
        if (msg && typeof msg.type === 'string') this.onEvent('message', msg);
        return;
      }
      if (this.session) this.fail('session');
    }
  }

  fail(stage) {
    this.failures += 1;
    this.onEvent('reject', { stage, count: this.failures });
  }

  async establish(nSb64, nVb64) {
    const nS = b64uDecode(nSb64);
    const nV = b64uDecode(nVb64);
    const key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: concatBytes(nS, nV), info: te.encode('vm1 session') },
      this.room.ikm,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    const code = await matchCode(this.room.sasKey, nS, nV);
    if (this.session) this.prevSession = { ...this.session, retiredAt: Date.now() };
    this.session = { key, nS: nSb64, nV: nVb64, code, sendSeq: 0, recvSeq: 0 };
  }

  enqueueOut(fn) {
    this.outbox = this.outbox.then(fn).catch((err) => this.onEvent('error', err));
    return this.outbox;
  }

  // The session and sequence number are fixed when the call is made, and the
  // queue keeps sends in call order, so sequence numbers arrive in order.
  sendSecure(obj) {
    const s = this.session;
    if (!s) return Promise.resolve(false);
    const n = ++s.sendSeq;
    return this.enqueueOut(async () => {
      const env = await seal(s.key, this.aadSession(this.role, n), obj);
      this.send({ v: 1, k: 's', n, ...env });
      return true;
    });
  }

  reset() {
    this.session = null;
    this.prevSession = null;
    this.pendingNS = null;
  }
}
