// Encrypts/decrypts encoded VP8 frames for class mode (runs in a worker).
//
// Frame layout after encryption:
//   [clear VP8 header][AES-GCM ciphertext + 16-byte tag][12-byte IV][0xE2]
// The first bytes of a VP8 frame stay readable (10 for key frames, 3 for
// others) because the RTP packetizer and the SFU need them to know frame
// type and size. They carry no picture content and are authenticated as
// GCM additional data, so they can't be altered.

'use strict';

const MAGIC = 0xe2;
const IV_LEN = 12;
const TAG_LEN = 16;

let key = null;
let keyPromise = null;
const stats = { encrypted: 0, decrypted: 0, failed: 0, dropped: 0 };

function setKey(raw) {
  keyPromise = crypto.subtle
    .importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
    .then((k) => { key = k; })
    .catch(() => { key = null; });
}

function clearBytes(data) {
  if (!data.length) return 0;
  const isKeyFrame = (data[0] & 0x01) === 0;
  return Math.min(data.length, isKeyFrame ? 10 : 3);
}

async function encryptFrame(frame, controller) {
  if (!key && keyPromise) await keyPromise;
  const data = new Uint8Array(frame.data);
  if (!key || !data.length) { stats.dropped++; return; }
  const n = clearBytes(data);
  const header = data.subarray(0, n);
  const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: header, tagLength: TAG_LEN * 8 },
    key,
    data.subarray(n),
  ));
  const out = new Uint8Array(n + ct.length + IV_LEN + 1);
  out.set(header, 0);
  out.set(ct, n);
  out.set(iv, n + ct.length);
  out[out.length - 1] = MAGIC;
  frame.data = out.buffer;
  stats.encrypted++;
  controller.enqueue(frame);
}

async function decryptFrame(frame, controller) {
  if (!key && keyPromise) await keyPromise;
  const data = new Uint8Array(frame.data);
  if (!key || data.length < 1 + TAG_LEN + IV_LEN + 1 || data[data.length - 1] !== MAGIC) {
    // Never pass unencrypted or unrecognised frames to the decoder.
    stats.dropped++;
    return;
  }
  const n = clearBytes(data);
  const header = data.subarray(0, n);
  const iv = data.subarray(data.length - 1 - IV_LEN, data.length - 1);
  const ct = data.subarray(n, data.length - 1 - IV_LEN);
  try {
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: header, tagLength: TAG_LEN * 8 },
      key,
      ct,
    ));
    const out = new Uint8Array(n + pt.length);
    out.set(header, 0);
    out.set(pt, n);
    frame.data = out.buffer;
    stats.decrypted++;
    controller.enqueue(frame);
  } catch {
    stats.failed++;
  }
}

function pipe(readable, writable, op) {
  const transform = new TransformStream({ transform: op === 'encrypt' ? encryptFrame : decryptFrame });
  readable.pipeThrough(transform).pipeTo(writable).catch(() => {});
}

// Standard API (Safari, Firefox, current Chrome).
self.onrtctransform = (event) => {
  const t = event.transformer;
  pipe(t.readable, t.writable, t.options?.op === 'encrypt' ? 'encrypt' : 'decrypt');
};

// Older Chrome: streams are transferred in from the page.
self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === 'key' && msg.key) setKey(msg.key);
  else if (msg.type === 'streams') pipe(msg.readable, msg.writable, msg.op === 'encrypt' ? 'encrypt' : 'decrypt');
};

setInterval(() => self.postMessage({ type: 'stats', ...stats }), 2000);
