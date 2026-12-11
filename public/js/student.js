// Student view for class mode: watches the teacher's phone through the
// Cloudflare SFU and decrypts each video frame locally. The link carries the
// room name and the frame key after the #, so the key never reaches a server.

import { $, store, setText, toast, createWakeLock } from './core/util.js';
import { b64uDecode } from './core/b64.js';
import { Signal, wsUrl } from './core/signal.js';
import { lowLatency } from './core/rtc.js';
import { sfuCall } from './core/api.js';
import { frameCryptoSupport, peerConfigExtras, setFrameKey, attachFrameCrypto, onFrameStats } from './core/frame-e2ee.js';
import { VideoFit } from './core/fit.js';

const LINK_KEY = 'mirror.student.link';
const NAME_KEY = 'mirror.student.name';
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478'] }];

const el = {
  topbar: $('#topbar'),
  wait: $('#wait'),
  waitSpinner: $('#wait-spinner'),
  waitTitle: $('#wait-title'),
  waitText: $('#wait-text'),
  nameForm: $('#name-form'),
  nameInput: $('#name-input'),
  stage: $('#stage'),
  video: $('#video'),
  overlay: $('#overlay'),
  statusDot: $('#status-dot'),
  statusText: $('#status-text'),
  btnFull: $('#btn-full'),
  btnFullLabel: $('#btn-full-label'),
};

const wake = createWakeLock();
// Turned the way the teacher turns it; zoomed in automatically when a
// sideways iPhone arrives with black bars above and below.
const fit = new VideoFit(el.video, el.stage);
const S = {
  roomId: null,
  token: null,
  iceServers: STUN,
  signal: null,
  pc: null,
  live: false,
  pulledVersion: 0,
  pulling: false,
  repull: false,
  framesOk: false,
  fatal: false,
};

function parseLink(text) {
  const m = /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/.exec(text || '');
  if (!m) return null;
  try {
    const key = b64uDecode(m[2]);
    return key.length === 16 ? { roomId: m[1], key, raw: text } : null;
  } catch {
    return null;
  }
}

function showWait(title, text, { spinner = true, nameForm = false } = {}) {
  el.wait.hidden = false;
  el.topbar.hidden = false;
  el.stage.hidden = true;
  setText(el.waitTitle, title);
  setText(el.waitText, text);
  el.waitSpinner.hidden = !spinner;
  el.nameForm.hidden = !nameForm;
  wake.off();
}

function showStage() {
  el.wait.hidden = true;
  el.topbar.hidden = true;
  el.stage.hidden = false;
  wake.on();
}

function fatal(title, text) {
  S.fatal = true;
  closePc();
  S.signal?.close();
  store.del(LINK_KEY, 'session');
  showWait(title, text, { spinner: false });
}

function boot() {
  const frag = location.hash.slice(1);
  if (frag) history.replaceState(null, '', location.pathname);
  let link = parseLink(frag);
  if (link) store.set(LINK_KEY, link.raw, 'session');
  else link = parseLink(store.get(LINK_KEY, 'session'));
  if (!link) {
    fatal('Open the link from your teacher', 'This page needs the full class link. Ask your teacher to share it again.');
    return;
  }
  if (!frameCryptoSupport() || typeof RTCPeerConnection !== 'function') {
    fatal("This browser can't show the class", 'Use a current version of Chrome, Edge, Firefox or Safari.');
    return;
  }
  S.roomId = link.roomId;
  setFrameKey(link.key);
  onFrameStats((st) => {
    if (st.decrypted > 0) S.framesOk = true;
    if (!S.framesOk && st.failed > 30) {
      toast("This link can't unlock the video. Ask your teacher for a new link.", 8000);
    }
  });

  S.signal = new Signal({
    makeUrl: () => wsUrl(S.roomId, { role: 'student' }),
    onMessage,
    onClose(code, reason, terminal) {
      if (!terminal || S.fatal) return;
      const text = {
        4404: 'This class has ended or the link is wrong.',
        4410: 'This class has ended.',
        4423: 'The teacher locked this class. Ask them to unlock it.',
        4430: 'This class is full.',
        4403: 'The teacher removed you from this class.',
      }[code] || reason || 'This class has ended.';
      fatal("You're not connected", text);
    },
  });
  S.signal.connect();
  showWait('Joining the class', 'One moment.');
}

function onMessage(m) {
  switch (m.t) {
    case 'joined':
      S.token = m.token;
      if (Array.isArray(m.iceServers) && m.iceServers.length) S.iceServers = m.iceServers;
      sendName();
      onClass(m.cls || {});
      break;
    case 'ice':
      if (Array.isArray(m.iceServers) && m.iceServers.length) S.iceServers = m.iceServers;
      break;
    case 'class':
      onClass(m);
      break;
    case 'ended':
      if (m.reason === 'removed') fatal("You're not connected", m.message || 'The teacher removed you from this class.');
      else fatal('Class ended', 'Thanks for watching.');
      break;
    default:
      break;
  }
}

function sendName() {
  const name = store.get(NAME_KEY);
  if (name) S.signal.send({ t: 'name', name });
}

function onClass(c) {
  if (c.rotation != null) fit.setRotation(c.rotation);
  S.live = Boolean(c.live);
  if (S.live && c.pubVersion !== S.pulledVersion) {
    pull();
  } else if (!S.live) {
    closePc();
    S.pulledVersion = 0;
    showWait('Waiting for your teacher', 'The video appears here as soon as your teacher starts sharing.', {
      nameForm: true,
    });
    if (store.get(NAME_KEY)) el.nameInput.value = store.get(NAME_KEY);
  }
}

function closePc() {
  if (S.pc) {
    try { S.pc.close(); } catch { /* ignore */ }
    S.pc = null;
  }
}

async function pull() {
  if (S.pulling) {
    S.repull = true;
    return;
  }
  S.pulling = true;
  try {
    closePc();
    const pc = new RTCPeerConnection({ iceServers: S.iceServers, bundlePolicy: 'max-bundle', ...peerConfigExtras() });
    S.pc = pc;
    pc.ontrack = (e) => {
      attachFrameCrypto(e.receiver, 'decrypt');
      lowLatency(e.receiver, true);
      el.video.srcObject = new MediaStream([e.track]);
      el.video.play().catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (S.pc !== pc) return;
      const st = pc.connectionState;
      el.overlay.hidden = st === 'connected' || st === 'new' || st === 'connecting';
      el.statusDot.className = `dot ${st === 'connected' ? 'ok' : 'warn'}`;
      setText(el.statusText, st === 'connected' ? 'Live' : 'Reconnecting');
      if (st === 'failed') setTimeout(() => { if (S.pc === pc && S.live) pull(); }, 2000);
    };
    const res = await sfuCall(S.roomId, 'pull', S.token);
    if (res.status === 409) return;
    if (!res.ok || !res.offer) throw new Error(res.error || `HTTP ${res.status}`);
    await pc.setRemoteDescription(res.offer);
    await pc.setLocalDescription(await pc.createAnswer());
    const ans = await sfuCall(S.roomId, 'answer', S.token, { sessionId: res.sessionId, sdp: pc.localDescription.sdp });
    if (!ans.ok) throw new Error(ans.error || `HTTP ${ans.status}`);
    S.pulledVersion = res.pubVersion;
    showStage();
  } catch (err) {
    console.warn('pull failed', err);
    setTimeout(() => { if (S.live && !S.fatal) pull(); }, 3000);
  } finally {
    S.pulling = false;
    if (S.repull) {
      S.repull = false;
      pull();
    }
  }
}

el.nameForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.nameInput.value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
  if (name) store.set(NAME_KEY, name);
  else store.del(NAME_KEY);
  S.signal?.send({ t: 'name', name });
  toast(name ? 'Name saved.' : 'Name cleared.');
});

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
  else el.stage.requestFullscreen?.().catch(() => {});
}

el.btnFull.addEventListener('click', toggleFullscreen);
el.stage.addEventListener('dblclick', (e) => {
  if (e.target === el.video || e.target === el.stage) toggleFullscreen();
});
document.addEventListener('keydown', (e) => {
  if (el.stage.hidden || e.target.closest?.('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'f' || e.key === 'F') toggleFullscreen();
});
document.addEventListener('fullscreenchange', () => {
  const on = Boolean(document.fullscreenElement);
  setText(el.btnFullLabel, on ? 'Exit full screen' : 'Full screen');
  el.btnFull.title = on ? 'Exit full screen (F or Esc)' : 'Full screen (F)';
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') S.signal?.checkNow();
});

// A new class link opened in this tab only changes the part after the #.
window.addEventListener('hashchange', () => {
  if (!parseLink(location.hash.slice(1))) return;
  S.signal?.close();
  location.reload();
});

fit.start();
boot();
