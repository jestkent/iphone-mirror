import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measureBars } from '../../public/js/core/crop.js';
import { sanitizeIceServers } from '../../src/cf-api.js';

function frame(w, h, rects) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (const [x0, y0, ww, hh, v] of rects) {
    for (let y = y0; y < y0 + hh; y++) {
      for (let x = x0; x < x0 + ww; x++) {
        const i = (y * w + x) * 4;
        data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255;
      }
    }
  }
  return data;
}

test('pillarboxed portrait phone image is trimmed to the phone', () => {
  // 192x108 frame, phone image 50 wide in the middle.
  const data = frame(192, 108, [[71, 0, 50, 108, 200]]);
  assert.deepEqual(measureBars(data, 192, 108), { x: 71, y: 0, w: 50, h: 108 });
});

test('all-black frames keep the previous crop (null)', () => {
  assert.equal(measureBars(frame(64, 36, []), 64, 36), null);
});

test('dark content on one side is never cut off: trim is symmetric', () => {
  // Phone spans 71..120, but the left 20 columns of the phone are black.
  const data = frame(192, 108, [[91, 0, 30, 108, 200]]);
  const bars = measureBars(data, 192, 108);
  assert.equal(bars.x, 71, 'uses the thinner (right) bar on both sides');
  assert.equal(bars.w, 50);
});

test('letterboxed landscape image trims top and bottom', () => {
  const data = frame(192, 108, [[0, 10, 192, 88, 180]]);
  assert.deepEqual(measureBars(data, 192, 108), { x: 0, y: 10, w: 192, h: 88 });
});

test('TURN server list drops port 53 and junk entries', () => {
  const out = sanitizeIceServers([
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:53?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
    { urls: 'javascript:alert(1)' },
    null,
  ]);
  assert.deepEqual(out, [
    { urls: ['stun:stun.cloudflare.com:3478'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:443?transport=tcp'], username: 'u', credential: 'c' },
  ]);
});
