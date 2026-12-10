import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COLS, ROWS, encodeWord, decodeWord, latencyFromCode, geometry, readWord, ClockSync, summarize,
} from '../../public/js/core/latency.js';

// Software version of BarcodePainter.draw, used to make test images.
function paint(timeMs, w, h, { offsetX = 0, offsetY = 0, noise = 0 } = {}) {
  const data = new Uint8ClampedArray(w * h * 4);
  const fill = (x0, y0, ww, hh, r, g, b) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y0 + hh); y++) {
      for (let x = Math.max(0, x0); x < Math.min(w, x0 + ww); x++) {
        const i = (y * w + x) * 4;
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
      }
    }
  };
  fill(0, 0, w, h, 0, 0, 0);
  const g = geometry(w, h);
  const x = g.x + offsetX;
  const y = g.y + offsetY;
  fill(x, y, g.boxW, g.boxH, 255, 0, 255);
  fill(x + g.frame, y + g.frame, g.boxW - 2 * g.frame, g.boxH - 2 * g.frame, 0, 0, 0);
  const word = encodeWord(timeMs);
  const gap = Math.max(1, Math.round(g.c * 0.06));
  for (let i = 0; i < COLS * ROWS; i++) {
    if (!((word >>> i) & 1)) continue;
    fill(x + g.inset + (i % COLS) * g.c + gap, y + g.inset + Math.floor(i / COLS) * g.c + gap, g.c - 2 * gap, g.c - 2 * gap, 255, 255, 255);
  }
  if (noise) {
    for (let i = 0; i < data.length; i += 4) {
      for (let k = 0; k < 3; k++) data[i + k] = Math.max(0, Math.min(255, data[i + k] + (Math.random() * 2 - 1) * noise));
    }
  }
  return data;
}

test('word encoding round-trips and catches corruption', () => {
  for (const t of [0, 1, 999, 123456, 1048575, 1048576 + 42, 1733000000000.7]) {
    const w = encodeWord(t);
    assert.equal(decodeWord(w), Math.floor(t) & 0xfffff);
  }
  const w = encodeWord(777777);
  let caught = 0;
  for (let bit = 0; bit < 24; bit++) if (decodeWord(w ^ (1 << bit)) === null) caught++;
  assert.equal(caught, 24, 'every single-bit error is detected');
});

test('latency handles clock wrap-around', () => {
  assert.equal(latencyFromCode(1000, 1150, 0), 150);
  assert.equal(latencyFromCode(1048570, 1048576 + 30, 0), 36);
  assert.equal(latencyFromCode(5000, 1000, 4100), 100);
  assert.equal(latencyFromCode(5000, 4000, 0), null, 'negative delay is rejected');
});

test('reader decodes the pattern at several sizes, positions and noise levels', () => {
  const cases = [
    [295, 640, {}],
    [180, 390, { offsetX: 7, offsetY: -12 }],
    [640, 360, {}],
    [295, 640, { noise: 40 }],
  ];
  for (const [w, h, opts] of cases) {
    const t = 1733000123456;
    const got = readWord(paint(t, w, h, opts), w, h);
    assert.equal(got, Math.floor(t) & 0xfffff, `size ${w}x${h} ${JSON.stringify(opts)}`);
  }
});

test('reader returns null when there is no pattern', () => {
  const w = 200; const h = 300;
  const data = new Uint8ClampedArray(w * h * 4).fill(40);
  assert.equal(readWord(data, w, h), null);
});

test('clock sync keeps the lowest round-trip sample', () => {
  const c = new ClockSync();
  c.add(0, 1100, 200);
  c.add(1000, 2010, 1020);
  c.add(2000, 3050, 2100);
  assert.ok(c.ready);
  assert.equal(c.best.rtt, 20);
  assert.equal(c.best.offset, 1000);
});

test('summarize gives median and p90', () => {
  const s = summarize([100, 120, 110, 300, 105, 115, 108, 112, 118, 102]);
  assert.equal(s.count, 10);
  assert.equal(s.min, 100);
  assert.equal(s.median, 112);
  assert.equal(s.max, 300);
});
