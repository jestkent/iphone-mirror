// Capture card mode: the iPhone's USB-C video output goes through an HDMI
// capture card, which the browser sees as a webcam. No network involved.

import { $, store, toast, createWakeLock, registerServiceWorker } from './core/util.js';
import { measureBars } from './core/crop.js';
import { fitTransform, normRotation } from './core/fit.js';

const DEVICE_KEY = 'mirror.wired.device';
const CROP_KEY = 'mirror.wired.autocrop';
const CAPTURE_HINT = /capture|hdmi|usb video|cam link|elgato|ugreen|avermedia|uvc|macrosilicon|ms210|hagibis|genki|ripsaw|live gamer|video grabber/i;
// A laptop's own camera. Windows often names these "USB2.0 HD UVC WebCam"
// or "Integrated Camera", so "webcam" and "camera" count, even next to UVC.
const BUILT_IN = /facetime|integrated|built-?in|front|rear|back camera|ir camera|virtual|obs|snap camera|webcam|web cam|camera/i;
const NO_CARD_TEXT = "Only this laptop's own camera showed up, not a capture card. A USB cable from your iPhone to the laptop can't carry its screen: you need the USB-C to HDMI adapter and capture card described above. If they're plugged in, check the HDMI cable and choose Show iPhone again.";

const el = {
  topbar: $('#topbar'),
  setup: $('#setup'),
  start: $('#start'),
  notice: $('#setup-notice'),
  useAnyway: $('#use-anyway'),
  stage: $('#stage'),
  cropBox: $('#crop-box'),
  video: $('#video'),
  controls: $('#controls'),
  device: $('#device'),
  autocrop: $('#autocrop'),
  sound: $('#sound'),
  rotate: $('#rotate'),
  full: $('#full'),
  fullLabel: $('#full-label'),
  stop: $('#stop'),
};

const wake = createWakeLock();
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d', { willReadFrequently: true });

const S = {
  stream: null,
  audio: null,
  audioEl: null,
  rotate: 0,
  crop: null,
  pending: null,
  pendingCount: 0,
  cropTimer: 0,
};

el.autocrop.checked = store.get(CROP_KEY) !== false;

function showNotice(text) {
  el.notice.hidden = !text;
  el.notice.textContent = text || '';
}

function errorText(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return "Camera access is blocked for this site. Allow it from the icon in the address bar, then choose Show iPhone again.";
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No capture card found. Check that it is plugged in, then try again.';
    case 'NotReadableError':
      return 'The capture card is busy in another app (OBS, Zoom, Camera). Close that app and try again.';
    default:
      return `Couldn't open the capture card (${err?.name || 'error'}).`;
  }
}

async function videoInputs() {
  try {
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  } catch {
    return [];
  }
}

// The capture card among the video inputs, or null when only the laptop's
// own cameras are there. Something that isn't obviously a laptop camera
// counts, since cheap capture cards often have odd names.
function pickCapture(devices) {
  const notBuiltIn = (d) => d.label && !BUILT_IN.test(d.label);
  return devices.find((d) => notBuiltIn(d) && CAPTURE_HINT.test(d.label))
    || devices.find(notBuiltIn)
    || null;
}

function fillDevices(devices, currentId) {
  el.device.replaceChildren(...devices.map((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || `Camera ${i + 1}`;
    o.selected = d.deviceId === currentId;
    return o;
  }));
}

async function start(deviceId, { auto = true } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    showNotice('This browser cannot open video devices. Use a current Chrome, Edge, Firefox or Safari.');
    return;
  }
  stopStream();
  const video = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } };
  if (deviceId) video.deviceId = { exact: deviceId };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
  } catch (err) {
    if (deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      store.del(DEVICE_KEY);
      return start(null, { auto });
    }
    showNotice(errorText(err));
    return;
  }
  const track = stream.getVideoTracks()[0];
  const currentId = track.getSettings().deviceId || '';
  const devices = await videoInputs();

  // Labels only appear after permission: if the browser picked the built-in
  // camera, switch to the capture card automatically. With no capture card
  // at all (often a plain USB cable to the iPhone), say so instead of
  // showing the laptop's own camera.
  // A remembered capture card is kept; a remembered laptop camera (from an
  // earlier try without a card) gets checked again.
  if (auto && (!deviceId || BUILT_IN.test(track.label || ''))) {
    const best = pickCapture(devices);
    if (best && best.deviceId && best.deviceId !== currentId) {
      stream.getTracks().forEach((t) => t.stop());
      return start(best.deviceId, { auto: false });
    }
    if (!best) {
      stream.getTracks().forEach((t) => t.stop());
      showNotice(NO_CARD_TEXT);
      el.useAnyway.textContent = `Use ${track.label || 'this camera'} anyway`;
      el.useAnyway.dataset.device = currentId;
      el.useAnyway.hidden = false;
      return;
    }
  }

  S.stream = stream;
  el.useAnyway.hidden = true;
  store.set(DEVICE_KEY, currentId);
  fillDevices(devices, currentId);
  showNotice('');
  el.video.srcObject = stream;
  el.video.play().catch(() => {});
  track.addEventListener('ended', () => {
    stop();
    showNotice('The capture card was disconnected.');
  });
  const label = track.label || '';
  if (label && BUILT_IN.test(label) && !CAPTURE_HINT.test(label)) {
    toast("That looks like the laptop's own camera. Pick your capture card from the list.", 6000);
  }
  showStage();
  S.crop = null;
  scheduleCrop();
  if (el.sound.checked) startSound();
}

function stopStream() {
  clearTimeout(S.cropTimer);
  if (S.stream) {
    S.stream.getTracks().forEach((t) => t.stop());
    S.stream = null;
  }
  stopSound();
}

function stop() {
  stopStream();
  el.video.srcObject = null;
  el.stage.hidden = true;
  el.setup.hidden = false;
  el.topbar.hidden = false;
  wake.off();
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

function showStage() {
  el.setup.hidden = true;
  el.topbar.hidden = true;
  el.stage.hidden = false;
  wake.on();
  bumpIdle();
}

// ----------------------------------------------------------------- sound

async function startSound() {
  stopSound();
  const track = S.stream?.getVideoTracks()[0];
  if (!track) return;
  const groupId = track.getSettings().groupId;
  let devices = [];
  try {
    devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  } catch { /* ignore */ }
  const match = devices.find((d) => groupId && d.groupId === groupId)
    || devices.find((d) => CAPTURE_HINT.test(d.label));
  if (!match) {
    toast("Couldn't find the capture card's sound input.");
    el.sound.checked = false;
    return;
  }
  try {
    S.audio = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId: { exact: match.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    S.audioEl = new Audio();
    S.audioEl.srcObject = S.audio;
    await S.audioEl.play();
  } catch {
    toast("Couldn't play the capture card's sound.");
    el.sound.checked = false;
    stopSound();
  }
}

function stopSound() {
  if (S.audioEl) {
    S.audioEl.pause();
    S.audioEl.srcObject = null;
    S.audioEl = null;
  }
  if (S.audio) {
    S.audio.getTracks().forEach((t) => t.stop());
    S.audio = null;
  }
}

// ------------------------------------------------------------- auto-crop

function detectCrop() {
  const vw = el.video.videoWidth;
  const vh = el.video.videoHeight;
  if (!vw || !vh) return;
  const w = 192;
  const h = Math.max(2, Math.round((w * vh) / vw));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.drawImage(el.video, 0, 0, w, h);
  const bars = measureBars(ctx.getImageData(0, 0, w, h).data, w, h);
  if (!bars || bars.w < w * 0.15 || bars.h < h * 0.15) return;
  const sx = vw / w;
  const sy = vh / h;
  const crop = { x: bars.x * sx, y: bars.y * sy, w: bars.w * sx, h: bars.h * sy };
  const same = (a, b) => a && b && Math.abs(a.x - b.x) <= sx * 1.5 && Math.abs(a.y - b.y) <= sy * 1.5;
  if (!S.crop) {
    S.crop = crop;
    layout();
    return;
  }
  if (same(crop, S.crop)) {
    S.pending = null;
    return;
  }
  // Bars getting thinner (more picture) applies quickly; thicker waits a
  // few seconds, so a dark moment doesn't zoom the picture in and out.
  const growing = crop.w > S.crop.w || crop.h > S.crop.h;
  if (same(crop, S.pending)) S.pendingCount += 1;
  else {
    S.pending = crop;
    S.pendingCount = 1;
  }
  if (S.pendingCount >= (growing ? 2 : 5)) {
    S.crop = crop;
    S.pending = null;
    layout();
  }
}

function scheduleCrop() {
  clearTimeout(S.cropTimer);
  if (!S.stream) return;
  if (el.autocrop.checked && document.visibilityState === 'visible') detectCrop();
  S.cropTimer = setTimeout(scheduleCrop, 700);
}

function layout() {
  const vw = el.video.videoWidth;
  const vh = el.video.videoHeight;
  if (!vw || !vh) return;
  const W = el.cropBox.clientWidth;
  const H = el.cropBox.clientHeight;
  if (!W || !H) return;
  const crop = el.autocrop.checked && S.crop ? S.crop : null;
  const t = fitTransform({ vw, vh, W, H, crop, rotation: S.rotate });
  el.video.style.width = `${t.width}px`;
  el.video.style.height = `${t.height}px`;
  el.video.style.transform = t.transform;
}

function rotateBy(delta) {
  S.rotate = normRotation(S.rotate + delta);
  layout();
}

// ------------------------------------------------------------ controls UI

let idleTimer = 0;
function bumpIdle() {
  el.stage.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!el.controls.matches(':hover') && !el.controls.contains(document.activeElement)) el.stage.classList.add('idle');
  }, 2500);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  else el.stage.requestFullscreen?.().catch(() => {});
}

el.start.addEventListener('click', () => {
  el.useAnyway.hidden = true;
  start(store.get(DEVICE_KEY));
});
el.useAnyway.addEventListener('click', () => {
  el.useAnyway.hidden = true;
  start(el.useAnyway.dataset.device || null, { auto: false });
});
el.stop.addEventListener('click', stop);
el.device.addEventListener('change', () => start(el.device.value, { auto: false }));
el.autocrop.addEventListener('change', () => {
  store.set(CROP_KEY, el.autocrop.checked);
  S.crop = null;
  layout();
});
el.sound.addEventListener('change', () => (el.sound.checked ? startSound() : stopSound()));
el.rotate.addEventListener('click', () => rotateBy(90));
el.full.addEventListener('click', toggleFullscreen);
el.video.addEventListener('loadedmetadata', layout);
el.video.addEventListener('resize', () => {
  S.crop = null;
  layout();
});
el.cropBox.addEventListener('dblclick', toggleFullscreen);
window.addEventListener('resize', layout);
document.addEventListener('fullscreenchange', () => {
  const on = Boolean(document.fullscreenElement);
  el.fullLabel.textContent = on ? 'Exit full screen' : 'Full screen';
  el.full.title = on ? 'Exit full screen (F or Esc)' : 'Full screen (F)';
  layout();
});
for (const evt of ['pointermove', 'pointerdown', 'keydown']) el.stage.addEventListener(evt, bumpIdle);
document.addEventListener('keydown', (e) => {
  if (el.stage.hidden || e.target.closest?.('select, input') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'f' || e.key === 'F') toggleFullscreen();
  else if (e.key === 'r' || e.key === 'R') rotateBy(e.shiftKey ? -90 : 90);
});
navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
  if (!S.stream) return;
  const track = S.stream.getVideoTracks()[0];
  fillDevices(await videoInputs(), track?.getSettings().deviceId);
});

registerServiceWorker();
