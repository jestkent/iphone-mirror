// Fitting the mirrored iPhone picture to this screen.
//
// When an iPhone turns sideways during a share, iOS can keep sending a tall
// video frame. It then either shrinks the landscape screen into the middle
// of that frame, with black above and below, or draws it sideways. The
// first case is detected here and undone by zooming in on the landscape
// band. The second looks the same as a sideways photo, so the viewer turns
// the picture with the rotate buttons (R / Shift+R).

export const BLACK = 12;      // brightest luma (0-255) a black bar row may contain
const SAMPLE_MS = 500;
const ADOPT_AFTER = 3;        // matching samples in a row before zooming in (about 1.5 s)
const RELEASE_AFTER = 2;      // before zooming back out (about 1 s)
const SAME = 0.01;            // bars this close (fraction of height) count as unchanged
const COLS = 96;              // analysis canvas; rows matter more than columns
const ROWS = 320;

// 0, 90, 180 or 270.
export function normRotation(deg) {
  const quarter = Math.round(Number(deg) / 90);
  if (!Number.isFinite(quarter)) return 0;
  return (((quarter % 4) + 4) % 4) * 90;
}

// Element size and CSS transform that show `crop` (a rectangle of the
// vw x vh video, default all of it) turned by `rotation` degrees, centred
// and as large as fits a W x H box. Use with transform-origin 0 0.
export function fitTransform({ vw, vh, W, H, crop = null, rotation = 0 }) {
  const c = crop || { x: 0, y: 0, w: vw, h: vh };
  const rot = normRotation(rotation);
  const sideways = rot === 90 || rot === 270;
  const cw = sideways ? c.h : c.w;
  const ch = sideways ? c.w : c.h;
  const scale = Math.min(W / cw, H / ch);
  const cx = (c.x + c.w / 2) * scale;
  const cy = (c.y + c.h / 2) * scale;
  return {
    scale,
    width: vw * scale,
    height: vh * scale,
    transform: `translate(${W / 2}px, ${H / 2}px) rotate(${rot}deg) translate(${-cx}px, ${-cy}px)`,
  };
}

// The brightest pixel of each row of RGBA pixels (BT.601 luma).
export function rowMaxLuma(data, w, h) {
  const rows = new Uint8Array(h);
  for (let y = 0; y < h; y++) {
    let max = 0;
    for (let x = 0, i = y * w * 4; x < w; x++, i += 4) {
      const l = (299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2]) / 1000;
      if (l > max) max = l;
    }
    rows[y] = max;
  }
  return rows;
}

// For a tall vw x vh frame sampled as `rows` (brightest luma per row): how
// much to trim off the top and the bottom, as a fraction of the height, to
// undo a landscape screen that was shrunk to fit the frame's width.
// Returns 0 when the frame doesn't look like that, and null when it's too
// dark to tell. Only rows that are black end to end get trimmed, and never
// more than that landscape band needs, so picture is never cut off and
// small things on a black screen are never blown up.
export function letterboxBar(rows, vw, vh, { black = BLACK, slack = 0.008 } = {}) {
  const n = rows?.length || 0;
  if (!n || !(vw > 0) || !(vh > 0)) return null;
  if (vh < vw * 1.2) return 0;
  let top = 0;
  while (top < n && rows[top] <= black) top += 1;
  if (top === n) return null;
  let bottom = 0;
  while (rows[n - 1 - bottom] <= black) bottom += 1;
  // One row less than measured: a sampled row can straddle the edge.
  const bar = Math.max(0, Math.min(top, bottom) - 1) / n;
  const expected = (1 - (vw / vh) ** 2) / 2;
  if (bar + slack < expected) return 0;
  return Math.min(bar, expected);
}

// Keeps a <video> fitted inside `box`: turned by the chosen rotation, and
// zoomed to the landscape band when iOS letterboxes a sideways iPhone.
// Writes data-rotation and data-fill on the box.
export class VideoFit {
  constructor(video, box, { auto = true } = {}) {
    this.video = video;
    this.box = box;
    this.auto = auto;
    this.rotation = 0;
    this.bar = 0;
    this.aspect = 0;
    this.pending = null;
    this.votes = 0;
    this.timer = 0;
    this.running = false;
    this.ctx = null;
    this.relayout = () => this.layout();
    this.onVideoSize = () => {
      const { videoWidth: vw, videoHeight: vh } = this.video;
      // A new shape (not just a new resolution) means a different picture.
      if (vw && vh && this.bar && Math.abs(vw / vh - this.aspect) > 0.02) this.clearBar();
      this.layout();
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.video.addEventListener('resize', this.onVideoSize);
    this.video.addEventListener('loadedmetadata', this.onVideoSize);
    if (typeof ResizeObserver === 'function') {
      this.observer = new ResizeObserver(this.relayout);
      this.observer.observe(this.box);
    }
    window.addEventListener('resize', this.relayout);
    document.addEventListener('fullscreenchange', this.relayout);
    this.layout();
    this.tick();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.video.removeEventListener('resize', this.onVideoSize);
    this.video.removeEventListener('loadedmetadata', this.onVideoSize);
    this.observer?.disconnect();
    window.removeEventListener('resize', this.relayout);
    document.removeEventListener('fullscreenchange', this.relayout);
  }

  setRotation(deg) {
    const r = normRotation(deg);
    if (r === this.rotation) return false;
    this.rotation = r;
    if (r % 180) this.clearBar();
    this.layout();
    return true;
  }

  rotateBy(delta) {
    return this.setRotation(this.rotation + delta);
  }

  setAuto(on) {
    this.auto = Boolean(on);
    if (!this.auto) this.clearBar();
    this.layout();
  }

  reset() {
    this.rotation = 0;
    this.clearBar();
    this.layout();
  }

  clearBar() {
    this.bar = 0;
    this.pending = null;
    this.votes = 0;
  }

  get filling() {
    return this.auto && this.rotation % 180 === 0 && this.bar > 0;
  }

  tick() {
    clearTimeout(this.timer);
    if (!this.running) return;
    try {
      this.sample();
    } catch {
      // A frame that can't be read right now; try the next one.
    }
    this.timer = setTimeout(() => this.tick(), SAMPLE_MS);
  }

  sample() {
    const v = this.video;
    if (!this.auto || this.rotation % 180 || document.visibilityState !== 'visible' || this.box.hidden) return;
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    if (v.readyState < 2 || !vw || !vh) return;
    if (vh < vw * 1.2) {
      this.consider(0, vw / vh);
      return;
    }
    if (!this.ctx) {
      const canvas = document.createElement('canvas');
      canvas.width = COLS;
      canvas.height = ROWS;
      this.ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    this.ctx.drawImage(v, 0, 0, COLS, ROWS);
    const rows = rowMaxLuma(this.ctx.getImageData(0, 0, COLS, ROWS).data, COLS, ROWS);
    this.consider(letterboxBar(rows, vw, vh), vw / vh);
  }

  // One measurement. Zooming in waits for a few agreeing samples, so a dark
  // moment doesn't zoom the picture; zooming back out is quicker.
  consider(bar, aspect) {
    if (bar == null || !this.auto || this.rotation % 180) return;
    if (Math.abs(bar - this.bar) < SAME) {
      this.pending = null;
      this.votes = 0;
      return;
    }
    if (this.pending != null && Math.abs(bar - this.pending) < SAME) this.votes += 1;
    else {
      this.pending = bar;
      this.votes = 1;
    }
    if (this.votes >= (bar > this.bar ? ADOPT_AFTER : RELEASE_AFTER)) {
      this.bar = bar;
      this.aspect = aspect;
      this.pending = null;
      this.votes = 0;
      this.layout();
    }
  }

  layout() {
    const v = this.video;
    const bar = this.filling ? this.bar : 0;
    this.box.dataset.rotation = String(this.rotation);
    this.box.dataset.fill = bar ? 'on' : 'off';
    if (!this.rotation && !bar) {
      // Nothing to undo: plain CSS fitting (object-fit: contain).
      v.classList.remove('fitted');
      v.style.width = '';
      v.style.height = '';
      v.style.transform = '';
      return;
    }
    const vw = v.videoWidth;
    const vh = v.videoHeight;
    const W = this.box.clientWidth;
    const H = this.box.clientHeight;
    if (!vw || !vh || !W || !H) return;
    const crop = bar ? { x: 0, y: bar * vh, w: vw, h: vh * (1 - 2 * bar) } : null;
    const t = fitTransform({ vw, vh, W, H, crop, rotation: this.rotation });
    v.classList.add('fitted');
    v.style.width = `${t.width}px`;
    v.style.height = `${t.height}px`;
    v.style.transform = t.transform;
  }
}
