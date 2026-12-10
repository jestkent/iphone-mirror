// "Remember this iPhone": trust on first use.
//
// The phone keeps a P-256 signing key in IndexedDB. The private half is
// created non-extractable, so page scripts can use it but can't read it
// out. During each handshake the phone signs the session nonces; a laptop
// that has remembered that key's fingerprint approves it without asking.

import { b64uEncode, b64uDecode, toHex } from './b64.js';

const DB_NAME = 'mirror';
const DB_VERSION = 1;
const te = new TextEncoder();

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys');
      if (!db.objectStoreNames.contains('trusted')) db.createObjectStore('trusted', { keyPath: 'thumb' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
}

function tx(db, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req instanceof IDBRequest ? req.result : req);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function publicJwk(jwk) {
  return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

// RFC 7638 thumbprint, shown as four groups of four hex digits.
export async function thumbprint(pub) {
  const canonical = `{"crv":"${pub.crv}","kty":"${pub.kty}","x":"${pub.x}","y":"${pub.y}"}`;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(canonical)));
  return toHex(digest.subarray(0, 8)).toUpperCase();
}

export function formatThumb(thumb) {
  return thumb ? thumb.match(/.{1,4}/g).join(' ') : '';
}

let cached = null;

export async function getDeviceKey() {
  if (cached) return cached;
  try {
    const db = await openDb();
    let pair = await tx(db, 'keys', 'readonly', (s) => s.get('device'));
    if (!pair?.privateKey || !pair?.publicKey) {
      pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      await tx(db, 'keys', 'readwrite', (s) => s.put(pair, 'device'));
    }
    const pub = publicJwk(await crypto.subtle.exportKey('jwk', pair.publicKey));
    cached = { pair, pub, thumb: await thumbprint(pub) };
    return cached;
  } catch {
    return null;
  }
}

export async function signBytes(pair, bytes) {
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, bytes);
  return b64uEncode(new Uint8Array(sig));
}

export async function verifyBytes(pub, bytes, sigB64) {
  try {
    if (pub?.kty !== 'EC' || pub?.crv !== 'P-256' || typeof pub.x !== 'string' || typeof pub.y !== 'string') return false;
    const key = await crypto.subtle.importKey('jwk', { ...publicJwk(pub), ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64uDecode(sigB64), bytes);
  } catch {
    return false;
  }
}

export const trustStore = {
  async list() {
    try {
      const db = await openDb();
      const all = await tx(db, 'trusted', 'readonly', (s) => s.getAll());
      return (all || []).sort((a, b) => b.lastSeen - a.lastSeen);
    } catch {
      return [];
    }
  },
  async has(thumb) {
    try {
      const db = await openDb();
      return Boolean(await tx(db, 'trusted', 'readonly', (s) => s.get(thumb)));
    } catch {
      return false;
    }
  },
  async add(thumb, name) {
    try {
      const db = await openDb();
      const now = Date.now();
      const existing = await tx(db, 'trusted', 'readonly', (s) => s.get(thumb));
      await tx(db, 'trusted', 'readwrite', (s) => s.put({ thumb, name, firstSeen: existing?.firstSeen || now, lastSeen: now }));
      return true;
    } catch {
      return false;
    }
  },
  async touch(thumb) {
    try {
      const db = await openDb();
      const existing = await tx(db, 'trusted', 'readonly', (s) => s.get(thumb));
      if (existing) await tx(db, 'trusted', 'readwrite', (s) => s.put({ ...existing, lastSeen: Date.now() }));
    } catch { /* ignore */ }
  },
  async remove(thumb) {
    try {
      const db = await openDb();
      await tx(db, 'trusted', 'readwrite', (s) => s.delete(thumb));
    } catch { /* ignore */ }
  },
};
