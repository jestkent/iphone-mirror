// iPhone side: captures the screen with getDisplayMedia (Safari on iOS 27+)
// and streams it to the paired laptop over an end-to-end encrypted WebRTC
// connection. Nothing here relies on JavaScript running in the background:
// once streaming, the browser's media engine carries the video by itself.

import { $, $$, store, setText, groupDigits, describeBrowser, toast, createWakeLock, registerServiceWorker } from './core/util.js';
import { randomId } from './core/b64.js';
import { parseSecret, deriveRoom, SecureChannel, authMessage } from './core/e2e.js';
import { Signal, wsUrl } from './core/signal.js';
import { preferCodecs, applyPreset, sendEncodingFor, presetName, outboundSummary } from './core/rtc.js';
import { getDeviceKey, signBytes } from './core/device-key.js';
import { BarcodePainter, clockNow } from './core/latency.js';
import { sfuCall } from './core/api.js';
import { frameCryptoSupport, peerConfigExtras, setFrameKey, attachFrameCrypto } from './core/frame-e2ee.js';

const SECRET_KEY = 'mirror.sender.secret';
const TOKEN_PREFIX = 'mirror.sender.token.';
const NAME_KEY = 'mirror.sender.name';
const PRESET_KEY = 'mirror.sender.preset';
const MAX_AGE_MS = 12 * 3600 * 1000;
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478'] }];

const el = {
  pill: $('#conn-pill'),
  dot: $('#conn-dot'),
  connText: $('#conn-text'),
  liveBadge: $('#live-badge'),
  liveText: $('#live-text'),
  title: $('#title'),
  subtitle: $('#subtitle'),
  codeBlock: $('#code-block'),
  code: $('#code'),
  start: $('#start'),
  stop: $('#stop'),
  qualityGroup: $('#quality-group'),
  sound: $('#sound'),
  soundRow: $('#sound-row'),
  tips: $('#tips'),
  latency: $('#latency'),
  rename: $('#rename'),
  disconnect: $('#disconnect'),
  latencyScreen: $('#latency-screen'),
  latencyCanvas: $('#latency-canvas'),
  latencyExit: $('#latency-exit'),
  renameDialog: $('#rename-dialog'),
  renameForm: $('#rename-form'),
  renameInput: $('#rename-input'),
  renameCancel: $('#rename-cancel'),
};

const wake = createWakeLock();
const painter = new BarcodePainter(el.latencyCanvas);
const canCapture = Boolean(navigator.mediaDevices?.getDisplayMedia) && typeof window.RTCPeerConnection === 'function';

const S = {
  room: null,
  token: null,
  signal: null,
  channel: null,
  mode: 'p2p',
  iceServers: STUN,
  signalUp: false,
  viewerPresent: false,
  session: false,
  code: null,
  approved: false,
  fatal: null,
  picking: false,
  stream: null,
  track: null,
  sender: null,
  pc: null,
  pcId: null,
  dc: null,
  iceQueue: [],
  restarts: 0,
  sfuPc: null,
  publishing: false,
  classCount: 0,
  preset: presetName(store.get(PRESET_KEY)),
  helloAttempts: 0,
  timers: {},
  shareSurface: '',
  latencyOn: false,
};

function later(name, fn, ms) {
  clearTimeout(S.timers[name]);
  S.timers[name] = setTimeout(fn, ms);
}

function cancel(name) {
  clearTimeout(S.timers[name]);
}

// ------------------------------------------------------------------ boot

async function boot() {
  registerServiceWorker();
  wire();
  setPresetUi(S.preset);

  const frag = location.hash.slice(1);
  // Take the secret out of the address bar and history right away: this
  // screen is about to be mirrored, and URLs get shared by accident.
  if (frag) history.replaceState(null, '', location.pathname);
  let K = parseSecret(frag);
  if (K) {
    store.set(SECRET_KEY, { k: frag, at: Date.now() }, 'session');
  } else {
    const saved = store.get(SECRET_KEY, 'session');
    if (saved && Date.now() - saved.at < MAX_AGE_MS) K = parseSecret(saved.k);
  }

  if (!K) return fail('no-code');
  if (!canCapture) return fail('unsupported');

  S.room = await deriveRoom(K);
  S.token = store.get(TOKEN_PREFIX + S.room.roomId, 'session');
  S.channel = new SecureChannel({
    role: 'sender',
    room: S.room,
    send: (d) => S.signal.send({ t: 'relay', d }),
    onEvent: onChannel,
  });
  S.signal = new Signal({
    makeUrl: () => wsUrl(S.room.roomId, { role: 'sender', token: S.token }),
    onOpen: () => { S.signalUp = true; render(); },
    onMessage,
    onClose,
    onStatus: () => render(),
  });
  S.signal.connect();
  render();
}

function forgetPairing() {
  store.del(SECRET_KEY, 'session');
  if (S.room) store.del(TOKEN_PREFIX + S.room.roomId, 'session');
}

const FATAL = {
  'no-code': { title: 'Scan the code on your laptop', text: 'Open Mirror on your laptop, then scan its QR code with the Camera app.' },
  unsupported: {
    title: "This iPhone can't share its screen from the browser",
    text: 'Screen sharing in Safari needs iOS 27 or later. Update iOS and open this page in Safari, or use capture card mode on the laptop.',
  },
  expired: { title: 'This code expired', text: 'Scan the new code on your laptop.' },
  busy: { title: 'Another iPhone is using this code', text: 'Only one iPhone can mirror at a time. Ask for a new code on the laptop.' },
  blocked: { title: 'The laptop blocked this iPhone', text: 'If that was a mistake, scan the new code on the laptop.' },
  elsewhere: { title: 'Mirror is open in another tab', text: 'Use the other Safari tab, or scan the code again here.' },
  disconnected: { title: 'Disconnected', text: 'Scan the code on your laptop to mirror again.' },
};

function fail(kind, text) {
  S.fatal = { ...FATAL[kind], ...(text ? { text } : {}), kind };
  render();
}

// ------------------------------------------------------------- signaling

function onMessage(m) {
  switch (m.t) {
    case 'joined':
      if (m.token) {
        S.token = m.token;
        store.set(TOKEN_PREFIX + S.room.roomId, m.token, 'session');
      }
      S.mode = m.mode === 'class' ? 'class' : 'p2p';
      if (Array.isArray(m.iceServers) && m.iceServers.length) S.iceServers = m.iceServers;
      S.viewerPresent = Boolean(m.peers?.viewer);
      if (m.cls) S.classCount = m.cls.count || 0;
      if (S.viewerPresent) sayHello();
      render();
      break;
    case 'ice':
      if (Array.isArray(m.iceServers) && m.iceServers.length) {
        S.iceServers = m.iceServers;
        // A connection built before the relay credentials arrived picks
        // them up here and uses them on its next ICE restart.
        for (const pc of [S.pc, S.sfuPc]) {
          if (!pc) continue;
          try { pc.setConfiguration({ ...pc.getConfiguration(), iceServers: S.iceServers }); } catch { /* ignore */ }
        }
      }
      break;
    case 'peer':
      if (m.role !== 'viewer') break;
      S.viewerPresent = Boolean(m.present);
      if (S.viewerPresent) sayHello();
      render();
      break;
    case 'relay':
      S.channel.handle(m.d);
      break;
    case 'class':
      S.classCount = m.count || 0;
      render();
      break;
    case 'ended':
      endedByServer(m.reason, m.message);
      break;
    default:
      break;
  }
}

function onClose(code, reason, terminal) {
  S.signalUp = false;
  if (!terminal) {
    render();
    return;
  }
  const kind = { 4404: 'expired', 4409: 'busy', 4403: 'blocked', 4000: 'elsewhere' }[code];
  if (code !== 4000) forgetPairing();
  stopCapture('session-ended', { quiet: true });
  if (kind) fail(kind);
  else fail('disconnected', reason || 'This session ended. Scan the code on your laptop to mirror again.');
}

function endedByServer(reason, message) {
  // Close our end right away; the server is closing too.
  S.signal?.close();
  stopCapture('session-ended', { quiet: true });
  if (reason === 'replaced') {
    fail('elsewhere');
    return;
  }
  forgetPairing();
  if (reason === 'blocked') fail('blocked');
  else if (reason === 'expired') fail('expired');
  else fail('disconnected', message ? `${message} Scan the code on your laptop to mirror again.` : undefined);
}

async function sayHello() {
  cancel('hello');
  if (!S.signal?.isOpen || !S.viewerPresent || S.fatal) return;
  S.helloAttempts += 1;
  await S.channel.hello({ name: deviceName(), ua: describeBrowser().label });
  later('hello', () => {
    if (S.channel.pendingNS) sayHello();
  }, Math.min(8000, 2500 * S.helloAttempts));
}

function deviceName() {
  return store.get(NAME_KEY) || describeBrowser().device;
}

// --------------------------------------------------------- secure channel

function onChannel(type, data) {
  if (type === 'session') {
    cancel('hello');
    S.helloAttempts = 0;
    S.session = true;
    S.code = data.code;
    sendAuth();
    sendState();
    if (S.stream && S.approved) {
      const keep = S.mode === 'p2p' && S.pc && data.peerPcId === S.pcId
        && ['new', 'connecting', 'connected', 'disconnected'].includes(S.pc.connectionState);
      if (!keep) startPeer();
    }
    render();
  } else if (type === 'message') {
    onSecure(data);
  } else if (type === 'reject') {
    if (data.count >= 3) toast("Some messages from the laptop couldn't be verified.");
  }
}

async function sendAuth() {
  const dk = await getDeviceKey();
  const s = S.channel.session;
  if (!dk || !s) return;
  const sig = await signBytes(dk.pair, authMessage(S.room.roomId, s.nS, s.nV));
  if (S.channel.session === s) S.channel.sendSecure({ type: 'auth', pub: dk.pub, sig });
}

function onSecure(msg) {
  switch (msg.type) {
    case 'approval':
      if (msg.state === 'approved') {
        const first = !S.approved;
        S.approved = true;
        S.relayOnly = Boolean(msg.relay);
        if (S.stream && (first || !hasLivePeer())) startPeer();
        render();
      }
      break;
    case 'answer':
      onAnswer(msg);
      break;
    case 'ice':
      onIce(msg);
      break;
    case 'restart':
      if (!S.stream || !S.approved) break;
      if (S.mode === 'class') publishSfu();
      else if (S.pc && S.pc.connectionState !== 'closed') iceRestart();
      else buildPc();
      break;
    case 'ctl':
      onCtl(msg);
      break;
    default:
      break;
  }
}

function hasLivePeer() {
  const pc = S.mode === 'class' ? S.sfuPc : S.pc;
  return Boolean(pc && ['new', 'connecting', 'connected'].includes(pc.connectionState));
}

// ------------------------------------------------------------- capture

function startCapture() {
  if (S.stream || S.picking || !canCapture) return;
  let promise;
  try {
    // Must be the first thing in the tap handler: iOS only shows the
    // picker while the tap still counts as a user gesture.
    promise = navigator.mediaDevices.getDisplayMedia({ video: true, audio: el.sound.checked });
  } catch (err) {
    captureFailed(err);
    return;
  }
  S.picking = true;
  render();
  promise.then(captureStarted, captureFailed);
}

function captureStarted(stream) {
  S.picking = false;
  const track = stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((t) => t.stop());
    toast('No screen was shared.');
    render();
    return;
  }
  S.stream = stream;
  S.track = track;
  track.addEventListener('ended', () => stopCapture('ended'));
  const settings = track.getSettings?.() || {};
  S.shareSurface = settings.displaySurface || '';
  if (S.shareSurface && S.shareSurface !== 'monitor') {
    toast('Only Safari is being shared. To mirror other apps, stop and choose your whole screen.', 6000);
  }
  if (el.sound.checked && !stream.getAudioTracks().length) toast("This iPhone didn't share sound. Video still works.");
  applyPreset(null, track, S.preset);
  wake.on();
  sendState();
  if (S.approved) startPeer();
  render();
}

function captureFailed(err) {
  S.picking = false;
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'AbortError') {
    toast('Screen sharing was cancelled.');
  } else if (el.sound.checked) {
    toast("Couldn't start with sound. Turn off Share sound and try again.", 6000);
  } else {
    toast(`Couldn't start screen sharing (${name || 'error'}).`);
  }
  render();
}

function stopCapture(reason, { quiet = false } = {}) {
  if (!S.stream) {
    render();
    return;
  }
  for (const t of S.stream.getTracks()) {
    try { t.stop(); } catch { /* ignore */ }
  }
  S.stream = null;
  S.track = null;
  S.sender = null;
  if (!quiet) S.channel?.sendSecure({ type: 'bye', reason: 'stopped' });
  closePc();
  closeSfu();
  hideLatency(false);
  wake.off();
  if (!quiet) sendState();
  render();
}

function hasTurn(servers) {
  return servers.some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^turns?:/.test(u)));
}

function startPeer() {
  if (!S.stream || !S.approved) return;
  if (S.mode === 'class') publishSfu();
  else buildPc();
}

// ------------------------------------------------------- WebRTC (p2p)

function buildPc() {
  closePc();
  if (!S.stream || !S.track) return;
  const pcId = randomId();
  S.pcId = pcId;
  S.restarts = 0;
  S.iceQueue = [];
  const pc = new RTCPeerConnection({
    iceServers: S.iceServers,
    iceTransportPolicy: S.relayOnly && hasTurn(S.iceServers) ? 'relay' : 'all',
    bundlePolicy: 'max-bundle',
  });
  S.pc = pc;
  const tr = pc.addTransceiver(S.track, { direction: 'sendonly', streams: [S.stream], sendEncodings: [sendEncodingFor(S.preset)] });
  S.sender = tr.sender;
  const audio = S.stream.getAudioTracks()[0];
  if (audio) pc.addTransceiver(audio, { direction: 'sendonly', streams: [S.stream] });
  preferCodecs(tr, 'h264');
  S.dc = pc.createDataChannel('ctl', { ordered: true });
  wireDc(S.dc, pc);
  pc.onicecandidate = (e) => {
    if (e.candidate && S.pc === pc) S.channel.sendSecure({ type: 'ice', pcId, c: e.candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => onPcState(pc);
  makeOffer(pc, false);
  render();
}

async function makeOffer(pc, restart) {
  const pcId = S.pcId;
  try {
    const offer = await pc.createOffer(restart ? { iceRestart: true } : undefined);
    if (S.pc !== pc) return;
    await pc.setLocalDescription(offer);
    const send = () => S.channel.sendSecure({ type: 'offer', pcId, sdp: pc.localDescription.sdp, restart });
    await send();
    // If the answer doesn't come back (a socket dropped), offer again.
    later('answer', () => {
      if (S.pc === pc && pc.signalingState === 'have-local-offer') send();
    }, 6000);
  } catch (err) {
    console.warn('offer failed', err);
  }
}

async function onAnswer(msg) {
  const pc = S.pc;
  if (!pc || msg.pcId !== S.pcId || pc.signalingState !== 'have-local-offer' || typeof msg.sdp !== 'string') return;
  try {
    await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
    cancel('answer');
    const queued = S.iceQueue.filter((c) => c.pcId === S.pcId);
    S.iceQueue = [];
    for (const c of queued) await pc.addIceCandidate(c.c).catch(() => {});
  } catch (err) {
    console.warn('answer failed', err);
  }
}

async function onIce(msg) {
  if (!S.pc || msg.pcId !== S.pcId || !msg.c) return;
  if (!S.pc.remoteDescription) {
    S.iceQueue.push(msg);
    return;
  }
  try { await S.pc.addIceCandidate(msg.c); } catch { /* stale */ }
}

function onPcState(pc) {
  if (pc !== S.pc) return;
  const state = pc.connectionState;
  if (state === 'connected') {
    S.restarts = 0;
    cancel('disconnected');
    applyPreset(S.sender, S.track, S.preset);
  } else if (state === 'disconnected') {
    later('disconnected', () => {
      if (S.pc === pc && pc.connectionState === 'disconnected') iceRestart();
    }, 3000);
  } else if (state === 'failed') {
    iceRestart();
  }
  render();
}

function iceRestart() {
  if (!S.pc || !S.stream) return;
  if (S.restarts >= 3) {
    buildPc();
    return;
  }
  S.restarts += 1;
  makeOffer(S.pc, true);
}

function closePc() {
  cancel('answer');
  cancel('disconnected');
  if (S.dc) {
    try { S.dc.close(); } catch { /* ignore */ }
    S.dc = null;
  }
  if (S.pc) {
    try { S.pc.close(); } catch { /* ignore */ }
    S.pc = null;
  }
}

function wireDc(dc, pc) {
  dc.onopen = () => {
    if (S.pc !== pc) return;
    sendState();
    pushEncoderStats();
  };
  dc.onmessage = (e) => {
    if (typeof e.data !== 'string' || e.data.length > 8192) return;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onCtl(m);
  };
}

function sendCtl(obj) {
  if (S.dc?.readyState === 'open') {
    try {
      S.dc.send(JSON.stringify(obj));
      return;
    } catch { /* fall back */ }
  }
  S.channel?.sendSecure({ type: 'ctl', ...obj });
}

function sendState() {
  if (!S.channel?.established) return;
  sendCtl({ t: 'state', capturing: Boolean(S.stream), hidden: document.visibilityState === 'hidden', preset: S.preset });
}

function onCtl(m) {
  switch (m.t) {
    case 'tping':
      if (Number.isFinite(m.t0)) sendCtl({ t: 'tpong', t0: m.t0, ts: clockNow() });
      break;
    case 'preset':
      setPreset(presetName(m.preset));
      break;
    case 'lat':
      if (m.on) showLatency(true);
      else hideLatency(false);
      break;
    default:
      break;
  }
}

async function pushEncoderStats() {
  const pc = S.pc;
  if (!pc || pc.connectionState !== 'connected' || S.dc?.readyState !== 'open') return;
  try {
    const out = await outboundSummary(pc);
    if (out) sendCtl({ t: 'enc', ...out });
  } catch { /* ignore */ }
}

// ------------------------------------------------------- class (SFU)

async function publishSfu() {
  if (S.publishing || !S.stream || !S.approved) return;
  if (!frameCryptoSupport()) {
    toast("This browser can't encrypt class video.");
    return;
  }
  S.publishing = true;
  try {
    closeSfu();
    setFrameKey(S.room.frameKey);
    const pc = new RTCPeerConnection({ iceServers: S.iceServers, bundlePolicy: 'max-bundle', ...peerConfigExtras() });
    S.sfuPc = pc;
    const settings = S.track.getSettings?.() || {};
    const longSide = Math.max(settings.width || 0, settings.height || 0);
    const scale = longSide > 1600 ? longSide / 1600 : 1;
    const tr = pc.addTransceiver(S.track, {
      direction: 'sendonly',
      sendEncodings: [{ maxBitrate: 2_500_000, maxFramerate: 30, scaleResolutionDownBy: scale }],
    });
    S.sender = tr.sender;
    preferCodecs(tr, 'vp8');
    attachFrameCrypto(tr.sender, 'encrypt');
    pc.onconnectionstatechange = () => {
      if (S.sfuPc !== pc) return;
      render();
      if (pc.connectionState === 'failed') later('republish', publishSfu, 2000);
    };
    await pc.setLocalDescription(await pc.createOffer());
    const res = await sfuCall(S.room.roomId, 'publish', S.token, { sdp: pc.localDescription.sdp, mid: tr.mid });
    if (!res.ok || !res.answer) throw new Error(res.error || `HTTP ${res.status}`);
    if (S.sfuPc !== pc) return;
    await pc.setRemoteDescription(res.answer);
  } catch (err) {
    toast(`Couldn't start the class stream (${err.message}). Retrying.`);
    later('republish', publishSfu, 4000);
  } finally {
    S.publishing = false;
    render();
  }
}

function closeSfu() {
  cancel('republish');
  if (S.sfuPc) {
    try { S.sfuPc.close(); } catch { /* ignore */ }
    S.sfuPc = null;
  }
}

// The SFU drops a track after 30 s without packets (a perfectly still
// screen can do that). Whenever this page is awake, check and republish.
async function checkClassStream() {
  if (S.mode !== 'class' || !S.stream || !S.approved || S.publishing) return;
  if (!S.sfuPc || ['failed', 'closed'].includes(S.sfuPc.connectionState)) {
    publishSfu();
    return;
  }
  const res = await sfuCall(S.room.roomId, 'status', S.token);
  if (res.ok && res.live === false) publishSfu();
}

// ------------------------------------------------------------- presets

function setPresetUi(name) {
  for (const input of $$('input[name="quality"]')) input.checked = input.value === name;
}

function setPreset(name) {
  S.preset = presetName(name);
  store.set(PRESET_KEY, S.preset);
  setPresetUi(S.preset);
  if (S.sender && S.mode === 'p2p') applyPreset(S.sender, S.track, S.preset);
  sendState();
}

// ----------------------------------------------------------- delay test

function showLatency(fromLaptop) {
  if (!S.stream || S.mode === 'class') {
    if (!fromLaptop) toast('Start mirroring first, then measure the delay.');
    return;
  }
  if (S.latencyOn) return;
  S.latencyOn = true;
  el.latencyScreen.hidden = false;
  painter.start();
  wake.on();
  if (!fromLaptop) sendCtl({ t: 'lat', on: true });
}

function hideLatency(notify) {
  if (!S.latencyOn) return;
  S.latencyOn = false;
  painter.stop();
  el.latencyScreen.hidden = true;
  if (notify) sendCtl({ t: 'lat', on: false });
}

// ------------------------------------------------------------- render

function view() {
  if (S.fatal) return { title: S.fatal.title, text: S.fatal.text, fatal: true };
  if (S.stream) {
    if (!S.approved) return { title: 'Waiting for your laptop', text: 'Allow this iPhone on the laptop to start.', code: true };
    const pc = S.mode === 'class' ? S.sfuPc : S.pc;
    if (pc?.connectionState === 'connected') {
      if (S.mode === 'class') {
        const n = S.classCount;
        return { live: true, liveText: 'Live to your class', title: n === 1 ? '1 student watching' : `${n} students watching`, text: 'Swipe home and use any app. Keep the screen on: if it locks, sharing stops.' };
      }
      return { live: true, liveText: 'Mirroring', title: 'Your laptop is showing this screen', text: 'Swipe home and use any app. Keep the screen on: if it locks, sharing stops.' };
    }
    if (pc?.connectionState === 'disconnected' || pc?.connectionState === 'failed') {
      return { title: 'Reconnecting video', text: 'The connection dropped. Trying again.' };
    }
    return { title: 'Connecting video', text: 'Setting up an encrypted connection to the laptop.' };
  }
  if (S.picking) return { title: 'Choose your whole screen', text: 'In the list iOS shows, pick your entire screen (not just Safari) so every app is mirrored.' };
  if (!S.signalUp && !S.session) return { title: 'Connecting to your laptop', text: 'One moment.' };
  if (!S.viewerPresent && !S.session) return { title: 'Waiting for your laptop', text: 'Keep Mirror open on the laptop.' };
  if (!S.session) return { title: 'Connecting to your laptop', text: 'Securing the connection.' };
  if (!S.approved) return { title: 'Confirm on your laptop', text: 'Choose Allow on the laptop if it shows this same code. You can tap Start mirroring now.', code: true };
  return { title: 'Ready to mirror', text: 'Tap Start mirroring, then choose your whole screen.' };
}

function render() {
  const v = view();
  setText(el.title, v.title);
  setText(el.subtitle, v.text);
  el.liveBadge.hidden = !v.live;
  if (v.live) setText(el.liveText, v.liveText);
  el.codeBlock.hidden = !(v.code && S.code);
  if (S.code) setText(el.code, groupDigits(S.code));

  const capturing = Boolean(S.stream);
  el.start.hidden = capturing || v.fatal;
  el.start.disabled = !S.session || S.picking || !canCapture;
  el.stop.hidden = !capturing;
  el.qualityGroup.hidden = Boolean(v.fatal) || S.mode === 'class';
  el.soundRow.hidden = capturing;
  el.tips.hidden = Boolean(v.fatal);
  el.latency.hidden = !(capturing && S.mode === 'p2p' && S.pc?.connectionState === 'connected');
  el.disconnect.hidden = Boolean(v.fatal) || !S.session;

  const pcState = (S.mode === 'class' ? S.sfuPc : S.pc)?.connectionState;
  let dot = '';
  let text = 'Offline';
  if (S.fatal) {
    text = 'Not connected';
  } else if (pcState === 'connected') {
    dot = 'ok';
    text = 'Connected';
  } else if (S.signal?.status === 'open') {
    dot = 'ok';
    text = 'Linked';
  } else if (S.signal && S.signal.status !== 'idle') {
    dot = 'warn';
    text = 'Reconnecting';
  }
  el.dot.className = `dot ${dot}`;
  setText(el.connText, text);
}

// ---------------------------------------------------------------- wiring

function wire() {
  el.start.addEventListener('click', startCapture);
  el.stop.addEventListener('click', () => stopCapture('user'));
  el.disconnect.addEventListener('click', () => {
    if (S.approved) S.signal?.send({ t: 'end' });
    stopCapture('user');
    forgetPairing();
    setTimeout(() => S.signal?.close(), 300);
    fail('disconnected');
  });
  for (const input of $$('input[name="quality"]')) {
    input.addEventListener('change', () => { if (input.checked) setPreset(input.value); });
  }
  el.latency.addEventListener('click', () => showLatency(false));
  el.latencyExit.addEventListener('click', () => hideLatency(true));
  el.rename.addEventListener('click', () => {
    el.renameInput.value = store.get(NAME_KEY) || '';
    el.renameDialog.showModal();
    el.renameInput.focus();
  });
  el.renameCancel.addEventListener('click', () => el.renameDialog.close());
  el.renameForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = el.renameInput.value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
    if (name) store.set(NAME_KEY, name);
    else store.del(NAME_KEY);
    el.renameDialog.close();
    toast(name ? `This iPhone is now called ${name}.` : 'Name cleared.');
  });

  // Scanning a new code while this page is open only changes the part after
  // the #, which doesn't reload the page. Start over with the new code.
  window.addEventListener('hashchange', () => {
    if (!parseSecret(location.hash.slice(1))) return;
    stopCapture('new-code', { quiet: true });
    S.signal?.close();
    location.reload();
  });

  document.addEventListener('visibilitychange', () => {
    const hidden = document.visibilityState === 'hidden';
    if (S.channel?.established) sendCtl({ t: 'vis', hidden, at: Date.now() });
    if (!hidden) {
      S.signal?.checkNow();
      if (S.stream && S.approved) {
        if (S.mode === 'p2p' && (!S.pc || ['failed', 'closed'].includes(S.pc.connectionState))) startPeer();
        checkClassStream();
      }
      pushEncoderStats();
      render();
    }
  });

  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    pushEncoderStats();
  }, 2000);
  setInterval(() => {
    if (document.visibilityState === 'visible') checkClassStream();
  }, 10_000);
}

boot();
