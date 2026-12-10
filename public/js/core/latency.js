// Glass-to-glass delay test.
//
// The phone draws its clock as a 4 x 6 grid of black and white squares
// inside a magenta frame (20 bits of milliseconds + a 4-bit checksum). The
// laptop finds the frame in each received video frame, reads the squares,
// and compares that time with its own clock, corrected by a ping/pong clock
// sync over the data channel. Result: real end-to-end delay, from the
// phone's screen to the laptop's video element.

export const COLS = 4;
export const ROWS = 6;
const TIME_MASK = 0xfffff; // 20 bits, wraps every ~17.5 minutes
const WRAP = TIME_MASK + 1;
const INSET = 0.16;        // frame + padding, as a fraction of grid width
const BOX_W = 1 + 2 * INSET;

export function clockNow() {
  return performance.timeOrigin + performance.now();
}

function checksum(v) {
  let sum = 0;
  for (let i = 0; i < 5; i++) sum += (v >> (i * 4)) & 0xf;
  return sum & 0xf;
}

export function encodeWord(timeMs) {
  const v = Math.floor(timeMs) & TIME_MASK;
  return v | (checksum(v) << 20);
}

export function decodeWord(word) {
  const v = word & TIME_MASK;
  return ((word >>> 20) & 0xf) === checksum(v) ? v : null;
}

export function latencyFromCode(code, viewerNow, offset) {
  const senderNow = Math.floor(viewerNow + offset);
  const d = (((senderNow - code) % WRAP) + WRAP) % WRAP;
  return d > WRAP / 2 ? null : d;
}

export function geometry(width, height) {
  const c = Math.floor(Math.min((0.9 * width) / (COLS * BOX_W), (0.7 * height) / (ROWS + 2 * INSET * COLS)));
  const gw = COLS * c;
  const gh = ROWS * c;
  const inset = Math.round(INSET * gw);
  const frame = Math.round(0.08 * gw);
  const boxW = gw + 2 * inset;
  const boxH = gh + 2 * inset;
  const x = Math.round((width - boxW) / 2);
  const y = Math.round((height - boxH) / 2 - height * 0.03);
  return { c, gw, gh, inset, frame, boxW, boxH, x, y };
}

export class BarcodePainter {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.raf = 0;
  }

  start() {
    const loop = () => {
      this.draw(clockNow());
      this.raf = requestAnimationFrame(loop);
    };
    this.stop();
    this.raf = requestAnimationFrame(loop);
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  draw(timeMs) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(this.canvas.clientWidth * dpr);
    const h = Math.round(this.canvas.clientHeight * dpr);
    if (!w || !h) return;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const g = geometry(w, h);
    const ctx = this.ctx;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#ff00ff';
    ctx.fillRect(g.x, g.y, g.boxW, g.boxH);
    ctx.fillStyle = '#000';
    ctx.fillRect(g.x + g.frame, g.y + g.frame, g.boxW - 2 * g.frame, g.boxH - 2 * g.frame);
    const word = encodeWord(timeMs);
    const gap = Math.max(1, Math.round(g.c * 0.06));
    ctx.fillStyle = '#fff';
    for (let i = 0; i < COLS * ROWS; i++) {
      if (!((word >>> i) & 1)) continue;
      const col = i % COLS;
      const row = Math.floor(i / COLS);
      ctx.fillRect(g.x + g.inset + col * g.c + gap, g.y + g.inset + row * g.c + gap, g.c - 2 * gap, g.c - 2 * gap);
    }
  }
}

export class BarcodeReader {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  }

  read(source, srcW, srcH) {
    if (!srcW || !srcH) return null;
    const scale = Math.min(1, 640 / Math.max(srcW, srcH));
    const w = Math.max(1, Math.round(srcW * scale));
    const h = Math.max(1, Math.round(srcH * scale));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.ctx.drawImage(source, 0, 0, w, h);
    const { data } = this.ctx.getImageData(0, 0, w, h);
    return readWord(data, w, h);
  }
}

// Exported for tests: finds the magenta frame and decodes the grid.
export function readWord(data, w, h) {
  let minX = w; let minY = h; let maxX = -1; let maxY = -1; let count = 0;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 4;
      const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
      if (r > 150 && b > 150 && g < 110) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (count < 30) return null;
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const gw = bw / BOX_W;
  const c = gw / COLS;
  const expectedH = ROWS * c + 2 * INSET * gw;
  if (c < 4 || Math.abs(bh - expectedH) > 0.12 * expectedH) return null;
  const gx = minX + INSET * gw;
  const gy = minY + INSET * gw;
  let word = 0;
  for (let i = 0; i < COLS * ROWS; i++) {
    const cx = Math.round(gx + ((i % COLS) + 0.5) * c);
    const cy = Math.round(gy + (Math.floor(i / COLS) + 0.5) * c);
    let lum = 0; let n = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const x = cx + dx; const y = cy + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const j = (y * w + x) * 4;
        lum += 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
        n++;
      }
    }
    if (n && lum / n > 128) word |= 1 << i;
  }
  return decodeWord(word >>> 0);
}

// NTP-style offset estimate: keep the sample with the smallest round trip.
export class ClockSync {
  constructor() {
    this.samples = [];
  }
  add(t0, remote, t1) {
    const rtt = t1 - t0;
    if (rtt < 0 || rtt > 5000) return;
    this.samples.push({ rtt, offset: remote - (t0 + t1) / 2 });
    if (this.samples.length > 30) this.samples.shift();
  }
  get ready() {
    return this.samples.length >= 3;
  }
  get best() {
    return this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a), this.samples[0]);
  }
}

export function summarize(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { count: s.length, min: s[0], median: q(0.5), p90: q(0.9), max: s[s.length - 1] };
}
