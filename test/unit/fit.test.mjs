import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normRotation, fitTransform, rowMaxLuma, letterboxBar, VideoFit } from '../../public/js/core/fit.js';

// iPhone 17 Pro Max screen, and what a landscape screen shrunk into its
// width leaves above and below: (1 - (w/h)^2) / 2 of the height.
const VW = 1320;
const VH = 2868;
const EXPECTED = (1 - (VW / VH) ** 2) / 2;

// Sampled rows: bright (200) where a row's centre falls in one of the
// [from, to) bands (fractions of the height), black (0) elsewhere.
function rows(n, bands, bright = 200) {
  const out = new Uint8Array(n);
  for (let r = 0; r < n; r++) {
    const y = (r + 0.5) / n;
    out[r] = bands.some(([a, b]) => y >= a && y < b) ? bright : 0;
  }
  return out;
}
const centred = (frac) => [[(1 - frac) / 2, (1 + frac) / 2]];

// Where the four corners of the crop land on screen after fitTransform.
function cropOnScreen({ vw, vh, W, H, crop, rotation }) {
  const t = fitTransform({ vw, vh, W, H, crop, rotation });
  const c = crop || { x: 0, y: 0, w: vw, h: vh };
  const rad = (normRotation(rotation) * Math.PI) / 180;
  const cx = (c.x + c.w / 2) * t.scale;
  const cy = (c.y + c.h / 2) * t.scale;
  const pts = [[c.x, c.y], [c.x + c.w, c.y], [c.x, c.y + c.h], [c.x + c.w, c.y + c.h]].map(([x, y]) => {
    const px = x * t.scale - cx;
    const py = y * t.scale - cy;
    return [px * Math.cos(rad) - py * Math.sin(rad) + W / 2, px * Math.sin(rad) + py * Math.cos(rad) + H / 2];
  });
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

test('rotation is normalised to quarter turns', () => {
  assert.deepEqual([0, 90, 180, 270, 360, -90, 450, 89, 44, '180'].map(normRotation), [0, 90, 180, 270, 0, 270, 90, 90, 0, 180]);
  assert.equal(normRotation('sideways'), 0);
  assert.equal(normRotation(undefined), 0);
});

test('a portrait picture turned sideways fills the width of a laptop screen, centred', () => {
  const box = cropOnScreen({ vw: 660, vh: 1434, W: 1280, H: 800, rotation: 90 });
  assert.ok(Math.abs(box.left) < 1e-6 && Math.abs(box.right - 1280) < 1e-6, 'touches both sides');
  assert.ok(box.bottom - box.top < 800, 'shorter than the screen');
  assert.ok(Math.abs((box.top + box.bottom) / 2 - 400) < 1e-6, 'vertically centred');
});

test('every rotation and crop stays centred and inside the box', () => {
  const crops = [null, { x: 0, y: 500, w: 1320, h: 1868 }, { x: 100, y: 0, w: 900, h: 2868 }];
  for (const rotation of [0, 90, 180, 270]) {
    for (const crop of crops) {
      for (const [W, H] of [[1280, 800], [800, 1280], [1920, 1080]]) {
        const b = cropOnScreen({ vw: VW, vh: VH, W, H, crop, rotation });
        assert.ok(b.left > -1e-6 && b.top > -1e-6 && b.right < W + 1e-6 && b.bottom < H + 1e-6, 'inside');
        assert.ok(Math.abs(b.left) < 1e-6 || Math.abs(b.top) < 1e-6, 'as large as fits');
        assert.ok(Math.abs((b.left + b.right) / 2 - W / 2) < 1e-6 && Math.abs((b.top + b.bottom) / 2 - H / 2) < 1e-6, 'centred');
      }
    }
  }
});

test('brightest pixel per row', () => {
  const w = 3;
  const data = new Uint8ClampedArray(w * 2 * 4);
  data.set([255, 255, 255, 255], 4);        // row 0, middle pixel white
  data.set([0, 0, 40, 255], (w + 2) * 4);   // row 1, last pixel dark blue
  const r = rowMaxLuma(data, w, 2);
  assert.equal(r[0], 255);
  assert.equal(r[1], 4);
});

test('a sideways iPhone shrunk into a tall frame is trimmed to the landscape band', () => {
  const bar = letterboxBar(rows(320, centred(1 - 2 * EXPECTED)), VW, VH);
  assert.ok(bar > EXPECTED - 0.007 && bar <= EXPECTED, `bar ${bar} vs ${EXPECTED}`);
});

test('the same works at any resolution the encoder picks', () => {
  for (const [w, h] of [[660, 1434], [440, 956], [1179, 2556]]) {
    const exp = (1 - (w / h) ** 2) / 2;
    const bar = letterboxBar(rows(320, centred(1 - 2 * exp)), w, h);
    assert.ok(bar > exp - 0.007 && bar <= exp, `${w}x${h}`);
  }
});

test('upright portrait screens are left alone', () => {
  assert.equal(letterboxBar(rows(320, [[0, 1]]), VW, VH), 0, 'an app filling the screen');
  assert.equal(letterboxBar(rows(320, [[0, 0.03], [0.4, 0.6]]), VW, VH), 0, 'status bar at the top');
  // Videos shown upright on the phone keep their black bars on the laptop too.
  assert.equal(letterboxBar(rows(320, centred(VW / (16 / 9) / VH)), VW, VH), 0, '16:9 video');
  assert.equal(letterboxBar(rows(320, centred(VW / 2 / VH)), VW, VH), 0, '2:1 video');
});

test('black on only one end is not a letterbox', () => {
  assert.equal(letterboxBar(rows(320, [[0.45, 1]]), VW, VH), 0);
  assert.equal(letterboxBar(rows(320, [[0, 0.55]]), VW, VH), 0);
});

test('never zooms past the landscape band', () => {
  // A wide movie inside the sideways screen: its own bars stay visible.
  assert.equal(letterboxBar(rows(320, centred(VW / 2.39 / VH)), VW, VH), EXPECTED);
  // One line of text on a black screen doesn't get blown up.
  assert.equal(letterboxBar(rows(320, centred(0.02)), VW, VH), EXPECTED);
});

test('all-black frames and landscape frames', () => {
  assert.equal(letterboxBar(rows(320, []), VW, VH), null, 'too dark to tell');
  assert.equal(letterboxBar(rows(320, [[0, 1]]), VH, VW), 0, 'already landscape');
  assert.equal(letterboxBar(new Uint8Array(0), VW, VH), null);
  assert.equal(letterboxBar(rows(320, [[0.3, 0.7]], 10), VW, VH), null, 'very dark grey counts as black');
});

function fakeFit() {
  const classes = new Set();
  const video = {
    videoWidth: 660,
    videoHeight: 1434,
    readyState: 4,
    style: {},
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
    addEventListener() {},
    removeEventListener() {},
  };
  const box = { clientWidth: 1280, clientHeight: 800, dataset: {}, hidden: false };
  return { fit: new VideoFit(video, box), video, box, classes };
}

test('zooming in waits for three agreeing samples; zooming out for two', () => {
  const { fit, video, box, classes } = fakeFit();
  const band = 0.39;
  fit.consider(band, 0.46);
  fit.consider(band, 0.46);
  assert.equal(box.dataset.fill, undefined, 'not yet');
  fit.consider(band, 0.46);
  assert.equal(box.dataset.fill, 'on');
  assert.ok(classes.has('fitted'));
  assert.ok(parseFloat(video.style.height) > 2000, `zoomed (${video.style.height})`);
  fit.consider(null, 0.46);
  assert.equal(fit.bar, band, 'a black frame changes nothing');
  fit.consider(0, 0.46);
  assert.equal(box.dataset.fill, 'on', 'one sample is not enough');
  fit.consider(0, 0.46);
  assert.equal(box.dataset.fill, 'off');
  assert.equal(classes.has('fitted'), false, 'back to plain CSS fitting');
  assert.equal(video.style.height, '');
});

test('an interrupted run starts counting again', () => {
  const { fit } = fakeFit();
  for (const b of [0.39, 0, 0.39, 0.39]) fit.consider(b, 0.46);
  assert.equal(fit.bar, 0);
  fit.consider(0.39, 0.46);
  assert.equal(fit.bar, 0.39);
});

test('turning the picture sideways or switching auto-fill off drops the zoom', () => {
  const { fit, box, video } = fakeFit();
  for (let i = 0; i < 3; i++) fit.consider(0.39, 0.46);
  assert.equal(fit.setRotation(90), true);
  assert.equal(box.dataset.rotation, '90');
  assert.equal(box.dataset.fill, 'off');
  assert.equal(fit.bar, 0);
  assert.match(video.style.transform, /rotate\(90deg\)/);
  assert.equal(fit.setRotation(450), false, 'same quarter turn: no change');
  fit.rotateBy(-90);
  assert.equal(box.dataset.rotation, '0');
  for (let i = 0; i < 3; i++) fit.consider(0.39, 0.46);
  assert.equal(box.dataset.fill, 'on');
  fit.setAuto(false);
  assert.equal(box.dataset.fill, 'off');
  for (let i = 0; i < 3; i++) fit.consider(0.39, 0.46);
  assert.equal(box.dataset.fill, 'off', 'stays off while auto-fill is off');
  fit.setRotation(180);
  fit.reset();
  assert.equal(box.dataset.rotation, '0');
});
