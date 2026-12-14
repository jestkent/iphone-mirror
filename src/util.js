// Small helpers shared by the Worker and the Durable Objects.

const te = new TextEncoder();

export function b64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomToken(bytes = 24) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function shortId() {
  return randomToken(6);
}

export async function sha256b64(text) {
  const digest = await crypto.subtle.digest('SHA-256', te.encode(String(text)));
  return b64url(new Uint8Array(digest));
}

// Constant-time comparison of two strings of any length: compare their hashes.
export async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', te.encode(String(a))),
    crypto.subtle.digest('SHA-256', te.encode(String(b))),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  if (typeof crypto.subtle.timingSafeEqual === 'function') return crypto.subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export const ROOM_ID_RE = /^[A-Za-z0-9_-]{22}$/;

export const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

export function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...SECURITY_HEADERS, ...extra },
  });
}

export function intVar(env, name, fallback) {
  const n = Number(env?.[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Control characters, zero-width characters and text-direction overrides:
// invisible, and able to make a name display as something else.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

// Display names typed by students: printable characters only, short.
export function cleanName(value) {
  return String(value ?? '')
    .replace(INVISIBLE, '')
    .trim()
    .slice(0, 32);
}

// The key rate limits count against. IPv4 addresses as they are; IPv6 by
// /64 network, since one home or phone connection gets a whole /64 and
// could otherwise use a fresh address for every request.
export function ipKey(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (!s.includes(':')) return s;
  const mapped = s.match(/^[0:]*:ffff:(\d{1,3}(?:\.\d{1,3}){3})$/); // IPv4 written as IPv6
  if (mapped) return mapped[1];
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  let groups = h;
  if (tail !== undefined) {
    const t = tail ? tail.split(':') : [];
    groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  }
  const net = groups.slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16));
  while (net.length < 4) net.push('0');
  return `${net.join(':')}::/64`;
}
