// Laptop side: shows the pairing QR code, approves the iPhone, receives
// and displays the mirrored screen, and runs diagnostics.

import {
  $, store, setText, fmtClock, fmtDuration, fmtBitrate, fmtTime, groupDigits,
  EventLog, describeBrowser, toast, copyText, createWakeLock, registerServiceWorker,
} from './core/util.js';
import { b64uEncode } from './core/b64.js';
import { newSecret, parseSecret, deriveRoom, SecureChannel, authMessage } from './core/e2e.js';
import { Signal, wsUrl } from './core/signal.js';
import { InboundStats, estimateDelay, lowLatency, presetName, PRESETS } from './core/rtc.js';
import { verifyBytes, thumbprint, formatThumb, trustStore } from './core/device-key.js';
import { BarcodeReader, ClockSync, clockNow, latencyFromCode, summarize } from './core/latency.js';
import { drawQr } from './core/qr.js';
import { getConfig, createRoom, sfuCall } from './core/api.js';
import { frameCryptoSupport, peerConfigExtras, setFrameKey, attachFrameCrypto, onFrameStats } from './core/frame-e2ee.js';
import { VideoFit, normRotation } from './core/fit.js';

const ROTATE_MS = 120_000;
const SESSION_KEY = 'mirror.viewer.session';
const ACCESS_KEY = 'mirror.access';
const SETTINGS_KEY = 'mirror.viewer.settings';
const HINT_KEY = 'mirror.viewer.hints';
const HINT_TIMES = 3;
const RESUME_MAX_MS = 12 * 3600 * 1000;
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478'] }];

const el = {
  topbar: $('#topbar'),
  pair: $('#pair'),
  pairTitle: $('#pair-title'),
  pairAssure: $('#pair-assure'),
  pairNotice: $('#pair-notice'),
  qr: $('#qr'),
  qrBlank: $('#qr-blank'),
  timerBar: $('#timer-bar'),
  countdown: $('#countdown'),
  newCode: $('#new-code'),
  copyLink: $('#copy-link'),
  modeClass: $('#mode-class'),
  modeWireless: $('#mode-wireless'),
  stage: $('#stage'),
  video: $('#video'),
  overlay: $('#overlay'),
  overlaySpinner: $('#overlay-spinner'),
  overlayTitle: $('#overlay-title'),
  overlayText: $('#overlay-text'),
  overlayEnd: $('#overlay-end'),
  phoneChip: $('#phone-chip'),
  hint: $('#hint'),
  controls: $('#controls'),
  statusDot: $('#status-dot'),
  statusPath: $('#status-path'),
  statusFps: $('#status-fps'),
  statusDelay: $('#status-delay'),
  quality: $('#quality'),
  btnClass: $('#btn-class'),
  btnClassCount: $('#btn-class-count'),
  btnDiag: $('#btn-diag'),
  btnPip: $('#btn-pip'),
  btnRotLeft: $('#btn-rot-left'),
  btnRotRight: $('#btn-rot-right'),
  btnFull: $('#btn-full'),
  btnFullLabel: $('#btn-full-label'),
  btnStop: $('#btn-stop'),
  diag: $('#diag'),
  diagClose: $('#diag-close'),
  log: $('#log'),
  bgResult: $('#bg-result'),
  latStart: $('#lat-start'),
  latResult: $('#lat-result'),
  copyReport: $('#copy-report'),
  classPanel: $('#class-panel'),
  classClose: $('#class-close'),
  classQr: $('#class-qr'),
  classCount: $('#class-count'),
  classList: $('#class-list'),
  classLock: $('#class-lock'),
  copyStudentLink: $('#copy-student-link'),
  approveDialog: $('#approve-dialog'),
  approveName: $('#approve-name'),
  approveDetail: $('#approve-detail'),
  approveCode: $('#approve-code'),
  remember: $('#remember'),
  rememberRow: $('#remember-row'),
  approveAllow: $('#approve-allow'),
  approveBlock: $('#approve-block'),
  settingsDialog: $('#settings-dialog'),
  openSettings: $('#open-settings'),
  settingsDone: $('#settings-done'),
  trustedList: $('#trusted-list'),
  optFit: $('#opt-fit'),
  optRelay: $('#opt-relay'),
  optLowLat: $('#opt-lowlat'),
  accessSection: $('#access-section'),
  forgetAccess: $('#forget-access'),
  versionLine: $('#version-line'),
  accessDialog: $('#access-dialog'),
  accessForm: $('#access-form'),
  accessInput: $('#access-input'),
  accessError: $('#access-error'),
  d: {},
};
for (const id of ['path', 'rtt', 'delay', 'enc', 'signal', 'codec', 'decoder', 'res', 'fps', 'bitrate', 'loss', 'freeze', 'device', 'visible', 'encoder', 'limit']) {
  el.d[id] = $(`#d-${id}`);
}

const log = new EventLog();
const wake = createWakeLock();
const reader = new BarcodeReader();
const settings = { relay: false, lowLatency: true, autoFit: true, ...(store.get(SETTINGS_KEY) || {}) };
const fit = new VideoFit(el.video, el.stage, { auto: settings.autoFit });

const app = {
  config: null,
  mode: new URLSearchParams(location.search).get('mode') === 'class' ? 'class' : 'p2p',
  session: null,
  creating: null,
  lastStats: null,
  phoneEncoder: null,
  bgResult: null,
  latencyResult: null,
  frameStats: null,
  needsNewSession: false,
};

// ------------------------------------------------------------------ log UI

log.onAdd((item) => {
  const row = document.createElement('div');
  const time = document.createElement('time');
  time.textContent = fmtTime(item.t);
  const text = document.createElement('span');
  text.textContent = item.text;
  if (item.kind !== 'info') text.className = item.kind;
  row.append(time, text);
  el.log.append(row);
  while (el.log.childElementCount > 300) el.log.firstElementChild.remove();
  el.log.scrollTop = el.log.scrollHeight;
});

function note(text, kind = 'info') {
  log.add(kind, text);
}

// ------------------------------------------------------------ the session

class ViewerSession {
  constructor({ room, viewerToken, mode }) {
    this.room = room;
    this.viewerToken = viewerToken;
    this.mode = mode;
    this.phase = 'pairing';
    this.disposed = false;
    this.rotateAt = Date.now() + ROTATE_MS;
    this.approved = false;
    this.approvedThumb = null;
    this.device = null;
    this.code = null;
    this.iceServers = STUN;
    this.turnAvailable = false;
    this.senderPresent = false;
    this.pc = null;
    this.pcId = null;
    this.dc = null;
    this.iceQueue = [];
    this.pendingOffer = null;
    this.stats = null;
    this.statsTimer = null;
    this.framesSeen = 0;
    this.lastFrameAt = 0;
    this.phoneHidden = false;
    this.phoneState = null;
    this.bg = null;
    this.latency = null;
    this.clock = new ClockSync();
    this.cls = null;
    this.sfuPc = null;
    this.pulledVersion = 0;
    this.pulling = false;
    this.repull = false;
    this.timers = new Set();

    this.signal = new Signal({
      makeUrl: () => wsUrl(room.roomId, { role: 'viewer', token: this.viewerToken }),
      onMessage: (m) => this.onSignal(m),
      onClose: (code, reason, terminal) => this.onSignalClose(code, reason, terminal),
      onStatus: (s) => { this.signalStatus = s; },
    });
    this.channel = new SecureChannel({
      role: 'viewer',
      room,
      send: (d) => this.signal.send({ t: 'relay', d }),
      onEvent: (type, data) => this.onChannel(type, data),
      currentPcId: () => this.livePcId(),
    });
  }

  later(fn, ms) {
    const id = setTimeout(() => {
      this.timers.delete(id);
      if (!this.disposed) fn();
    }, ms);
    this.timers.add(id);
    return id;
  }

  cancel(id) {
    clearTimeout(id);
    this.timers.delete(id);
  }

  start() {
    this.signal.connect();
  }

  setPhase(phase) {
    if (this.phase === phase) return;
    this.phase = phase;
    if (app.session === this) render();
  }

  persist() {
    if (!this.approved) return;
    store.set(SESSION_KEY, {
      k: this.room.secret,
      token: this.viewerToken,
      mode: this.mode,
      approvedThumb: this.approvedThumb,
      rotation: fit.rotation,
      at: Date.now(),
    }, 'session');
  }

  livePcId() {
    if (!this.pc) return null;
    return ['new', 'connecting', 'connected', 'disconnected'].includes(this.pc.connectionState) ? this.pcId : null;
  }

  // ---------------------------------------------------------- signaling

  onSignal(m) {
    if (this.disposed) return;
    switch (m.t) {
      case 'joined':
        this.iceServers = Array.isArray(m.iceServers) && m.iceServers.length ? m.iceServers : STUN;
        this.turnAvailable = Boolean(m.turn);
        this.senderPresent = Boolean(m.peers?.sender);
        if (m.cls) this.onClass(m.cls);
        // Students turn their picture the way this laptop does. Catch the
        // room up if a turn happened while the connection was down.
        if (m.cls && app.session === this && normRotation(m.cls.rotation) !== fit.rotation) {
          this.signal.send({ t: 'view', rotation: fit.rotation });
        }
        break;
      case 'ice':
        if (Array.isArray(m.iceServers) && m.iceServers.length) {
          this.iceServers = m.iceServers;
          if (hasTurn(m.iceServers)) note('TURN relay ready');
          for (const pc of [this.pc, this.sfuPc]) {
            if (!pc) continue;
            try { pc.setConfiguration({ ...pc.getConfiguration(), iceServers: this.iceServers }); } catch { /* ignore */ }
          }
        }
        break;
      case 'peer':
        if (m.role !== 'sender') break;
        this.senderPresent = Boolean(m.present);
        note(m.present ? 'iPhone connected to the room' : 'iPhone signaling went quiet (video can continue)');
        // Don't swap the code out from under a phone that has already scanned it.
        if (m.present) this.rotateAt = Math.max(this.rotateAt, Date.now() + 60_000);
        if (m.present && this.phase === 'pairing') this.setPhase('verifying');
        if (!m.present && (this.phase === 'verifying' || this.phase === 'approval') && !this.approved) {
          closeApproveDialog();
          this.setPhase('pairing');
        }
        break;
      case 'relay':
        this.channel.handle(m.d);
        break;
      case 'class':
        this.onClass(m);
        break;
      case 'ended':
        if (m.reason === 'replaced') this.onReplaced();
        else this.onEnded(m.message || 'The session ended.');
        break;
      default:
        break;
    }
  }

  onSignalClose(code, reason, terminal) {
    if (this.disposed) return;
    if (!terminal) return;
    if (code === 4000) this.onReplaced();
    else this.onEnded(reason || 'The session ended.');
  }

  onReplaced() {
    if (this.disposed) return;
    note('This session was opened in another tab', 'warn');
    this.dispose(false);
    if (app.session === this) showElsewhere();
  }

  onEnded(message) {
    if (this.disposed) return;
    note(`Session ended: ${message}`);
    store.del(SESSION_KEY, 'session');
    const wasActive = this.phase !== 'pairing' && this.phase !== 'verifying';
    this.dispose(false);
    if (app.session === this) {
      if (wasActive) toast(message);
      startNewSession('ended');
    }
  }

  // ---------------------------------------------------- secure channel

  onChannel(type, data) {
    if (this.disposed) return;
    if (type === 'hello') this.onHello(data);
    else if (type === 'message') this.onSecure(data);
    else if (type === 'reject') {
      note(`Ignored a message that failed verification (${data.stage})`, 'warn');
      if (data.count >= 3) showPairNotice('Some messages could not be verified. If this keeps happening, get a new code.');
    } else if (type === 'error') {
      note(`Secure channel error: ${data?.message || data}`, 'bad');
    }
  }

  onHello({ dev, code }) {
    this.code = code;
    this.device = { name: dev.name, ua: dev.ua, thumb: null, verified: false };
    note(`iPhone said hello (${dev.ua || dev.name}), match code ${groupDigits(code)}`);
    if (this.approved) {
      // The server only lets the iPhone that was approved in this room back in.
      this.channel.sendSecure({ type: 'approval', state: 'approved', relay: settings.relay });
      return;
    }
    if (this.phase === 'pairing') this.setPhase('verifying');
    if (this.phase === 'approval') fillApproveDialog(this);
    this.cancel(this.authTimer);
    this.authTimer = this.later(() => this.askApproval(), 1500);
  }

  async onSecure(msg) {
    switch (msg.type) {
      case 'auth': return this.onAuth(msg);
      case 'offer': return this.onOffer(msg);
      case 'ice': return this.onIce(msg);
      case 'state': return this.onPhoneState(msg);
      case 'ctl': return this.onCtl(msg);
      case 'bye': return this.onBye(msg);
      default: return undefined;
    }
  }

  async onAuth(msg) {
    const s = this.channel.session;
    if (!s || !this.device) return;
    let ok = false;
    if (msg.pub && typeof msg.sig === 'string') {
      ok = await verifyBytes(msg.pub, authMessage(this.room.roomId, s.nS, s.nV), msg.sig);
    }
    if (!ok) {
      note('iPhone did not prove a saved device key; asking for approval', 'warn');
      if (!this.approved) this.askApproval();
      return;
    }
    this.device.thumb = await thumbprint(msg.pub);
    this.device.verified = true;
    if (this.phase === 'approval') fillApproveDialog(this);
    if (this.approved) return;
    if (await trustStore.has(this.device.thumb)) {
      trustStore.touch(this.device.thumb);
      this.approve({ auto: true });
    } else {
      this.askApproval();
    }
  }

  askApproval() {
    this.cancel(this.authTimer);
    if (this.approved || this.disposed || !this.device) return;
    if (this.phase !== 'approval') this.setPhase('approval');
    openApproveDialog(this);
  }

  approve({ auto = false, remember = false } = {}) {
    if (this.approved || this.disposed) return;
    this.cancel(this.authTimer);
    this.approved = true;
    this.approvedThumb = this.device?.thumb || null;
    this.channel.sendSecure({ type: 'approval', state: 'approved', relay: settings.relay });
    this.signal.send({ t: 'approve' });
    if (remember && this.device?.verified) trustStore.add(this.device.thumb, this.device.name);
    closeApproveDialog();
    this.persist();
    note(auto ? 'Remembered iPhone allowed automatically' : 'iPhone allowed', 'good');
    this.setPhase('approved');
    this.watchForOffer();
    if (this.pendingOffer) {
      const offer = this.pendingOffer;
      this.pendingOffer = null;
      this.onOffer(offer);
    }
    if (this.mode === 'class' && this.cls?.live) this.pullClass();
  }

  block() {
    note('Blocked the iPhone and made a new code', 'warn');
    this.signal.send({ t: 'block' });
    closeApproveDialog();
    this.dispose(false);
    startNewSession('blocked');
  }

  // If the phone says it's sharing but no video arrives, ask it to retry.
  watchForOffer() {
    this.cancel(this.offerTimer);
    this.offerTimer = this.later(() => {
      if (this.phase === 'approved' && this.phoneState?.capturing) {
        note('No video yet; asking the iPhone to reconnect', 'warn');
        this.channel.sendSecure({ type: 'restart' });
      }
      if (this.phase === 'approved' || this.phase === 'connecting') this.watchForOffer();
    }, 15_000);
  }

  // -------------------------------------------------------- WebRTC (p2p)

  createPc(pcId) {
    this.closePc();
    this.pcId = pcId;
    const relayOnly = settings.relay && hasTurn(this.iceServers);
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceTransportPolicy: relayOnly ? 'relay' : 'all',
      bundlePolicy: 'max-bundle',
    });
    this.pc = pc;
    pc.onicecandidate = (e) => {
      if (e.candidate && this.pc === pc) this.channel.sendSecure({ type: 'ice', pcId, c: e.candidate.toJSON() });
    };
    pc.ontrack = (e) => {
      if (this.pc !== pc) return;
      lowLatency(e.receiver, settings.lowLatency);
      this.receiver = e.receiver;
      attachVideo(e.streams[0] || new MediaStream([e.track]), this);
    };
    pc.ondatachannel = (e) => {
      if (this.pc === pc) this.setupDc(e.channel);
    };
    pc.onconnectionstatechange = () => this.onPcState(pc);
    this.stats = new InboundStats(pc);
    this.startStats();
  }

  closePc() {
    this.cancel(this.failTimer);
    if (this.dc) {
      try { this.dc.close(); } catch { /* ignore */ }
      this.dc = null;
    }
    if (this.pc) {
      try { this.pc.close(); } catch { /* ignore */ }
      this.pc = null;
      this.stats = null;
    }
    this.receiver = null;
  }

  async onOffer(msg) {
    if (this.mode === 'class') return;
    if (typeof msg.sdp !== 'string' || typeof msg.pcId !== 'string') return;
    if (!this.approved) {
      this.pendingOffer = msg;
      return;
    }
    try {
      if (!this.pc || msg.pcId !== this.pcId || this.pc.connectionState === 'closed') this.createPc(msg.pcId);
      const pc = this.pc;
      if (pc.remoteDescription?.sdp === msg.sdp && pc.localDescription?.type === 'answer') {
        await this.channel.sendSecure({ type: 'answer', pcId: this.pcId, sdp: pc.localDescription.sdp });
        return;
      }
      if (pc.signalingState !== 'stable') await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      const queued = this.iceQueue.filter((c) => c.pcId === this.pcId);
      this.iceQueue = [];
      for (const c of queued) await pc.addIceCandidate(c.c).catch(() => {});
      await pc.setLocalDescription(await pc.createAnswer());
      await this.channel.sendSecure({ type: 'answer', pcId: this.pcId, sdp: pc.localDescription.sdp });
      note(msg.restart ? 'iPhone restarted the connection' : 'Received the video offer');
      if (this.phase !== 'live') this.setPhase(msg.restart ? 'reconnecting' : 'connecting');
    } catch (err) {
      note(`Could not use the iPhone's offer: ${err.message}`, 'bad');
    }
  }

  async onIce(msg) {
    if (!msg.c || typeof msg.pcId !== 'string') return;
    if (!this.pc || msg.pcId !== this.pcId || !this.pc.remoteDescription) {
      this.iceQueue.push(msg);
      if (this.iceQueue.length > 100) this.iceQueue.shift();
      return;
    }
    try {
      await this.pc.addIceCandidate(msg.c);
    } catch { /* stale candidate */ }
  }

  onPcState(pc) {
    if (pc !== this.pc) return;
    const state = pc.connectionState;
    note(`Connection ${state}`);
    if (state === 'connected') {
      this.cancel(this.failTimer);
      if (this.phase === 'reconnecting' && this.framesSeen) this.setPhase('live');
    } else if (state === 'disconnected') {
      if (this.phase === 'live') this.setPhase('reconnecting');
      this.cancel(this.failTimer);
      this.failTimer = this.later(() => {
        if (this.pc === pc && pc.connectionState !== 'connected') this.channel.sendSecure({ type: 'restart' });
      }, 4000);
    } else if (state === 'failed') {
      this.setPhase('reconnecting');
      this.channel.sendSecure({ type: 'restart' });
    }
  }

  setupDc(dc) {
    this.dc = dc;
    dc.onopen = () => note('Control channel open');
    dc.onclose = () => { if (this.dc === dc) this.dc = null; };
    dc.onmessage = (e) => {
      if (typeof e.data !== 'string' || e.data.length > 8192) return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this.onCtl(m);
    };
  }

  sendCtl(obj) {
    if (this.dc?.readyState === 'open') {
      try {
        this.dc.send(JSON.stringify(obj));
        return;
      } catch { /* fall through */ }
    }
    this.channel.sendSecure({ type: 'ctl', ...obj });
  }

  onCtl(m) {
    switch (m.t) {
      case 'vis':
        this.onPhoneVisibility(Boolean(m.hidden));
        break;
      case 'enc':
        app.phoneEncoder = m;
        break;
      case 'tpong':
        if (Number.isFinite(m.t0) && Number.isFinite(m.ts)) this.clock.add(m.t0, m.ts, clockNow());
        break;
      case 'lat':
        if (m.on && !this.latency) this.startLatency({ fromPhone: true });
        if (!m.on && this.latency) this.stopLatency('phone');
        break;
      case 'state':
        this.onPhoneState(m);
        break;
      default:
        break;
    }
  }

  onPhoneState(msg) {
    const prev = this.phoneState;
    this.phoneState = {
      capturing: Boolean(msg.capturing),
      hidden: Boolean(msg.hidden),
      preset: presetName(msg.preset),
    };
    if (el.quality.value !== this.phoneState.preset) el.quality.value = this.phoneState.preset;
    if (prev?.hidden !== this.phoneState.hidden) this.onPhoneVisibility(this.phoneState.hidden);
    if (this.phoneState.capturing && this.phase === 'paused') this.setPhase('connecting');
    // The phone says it isn't sharing (for example its page reloaded): show
    // "paused" with what to do, rather than an endless "reconnecting".
    if (!this.phoneState.capturing && ['live', 'reconnecting', 'connecting'].includes(this.phase)) {
      if (this.mode !== 'class') this.closePc();
      this.setPhase('paused');
    }
  }

  onBye(msg) {
    note(msg.reason === 'stopped' ? 'iPhone stopped sharing its screen' : 'iPhone left');
    this.stopLatency('phone');
    if (this.mode !== 'class') this.closePc();
    this.framesSeen = 0;
    if (this.phase !== 'pairing') this.setPhase('paused');
  }

  // --------------------------------------------------------- statistics

  startStats() {
    clearInterval(this.statsTimer);
    this.statsTimer = setInterval(() => this.sampleStats(), 1000);
  }

  async sampleStats() {
    if (!this.stats || this.disposed) return;
    let s;
    try {
      s = await this.stats.sample();
    } catch {
      return;
    }
    const now = Date.now();
    if (s.framesDecoded > this.framesSeen) {
      if (this.bg?.gapStart) {
        const gap = now - this.bg.gapStart;
        this.bg.longestGap = Math.max(this.bg.longestGap, gap);
        this.bg.gapStart = null;
      }
      this.framesSeen = s.framesDecoded;
      this.lastFrameAt = now;
      if (this.phase === 'connecting' || (this.phase === 'reconnecting' && (!this.pc || this.pc.connectionState === 'connected'))) {
        this.setPhase('live');
      }
    } else if (this.bg && !this.bg.gapStart && now - this.lastFrameAt > 1500) {
      this.bg.gapStart = this.lastFrameAt || now;
    }
    if (this.bg) this.bg.framesNow = s.framesDecoded;
    app.lastStats = s;
    if (app.session === this) {
      renderStatus(s);
      renderBackgroundTest(this);
      if (!el.diag.hidden) renderDiag(this, s);
    }
  }

  // ------------------------------------------------------ background test

  onPhoneVisibility(hidden) {
    if (hidden === this.phoneHidden) return;
    this.phoneHidden = hidden;
    note(hidden ? 'iPhone left Safari (another app, home screen or locked)' : 'iPhone is back in Safari');
    if (hidden && (this.phase === 'live' || this.phase === 'reconnecting')) {
      this.bg = { start: Date.now(), frames0: this.framesSeen, framesNow: this.framesSeen, longestGap: 0, gapStart: null };
    } else if (!hidden && this.bg) {
      const bg = this.bg;
      this.bg = null;
      if (bg.gapStart) bg.longestGap = Math.max(bg.longestGap, Date.now() - bg.gapStart);
      app.bgResult = judgeBackground(bg, Date.now());
      note(app.bgResult.text, app.bgResult.pass === true ? 'good' : app.bgResult.pass === false ? 'bad' : 'warn');
    }
    if (app.session === this) {
      renderPhoneChip(this);
      renderBackgroundTest(this);
    }
  }

  // ----------------------------------------------------------- delay test

  startLatency({ fromPhone = false } = {}) {
    if (this.latency) return;
    if (this.mode === 'class' || !this.pc || this.phase !== 'live') {
      toast('Start mirroring first, then run the delay test.');
      return;
    }
    this.latency = { samples: [], started: Date.now(), detected: false };
    if (!fromPhone) this.sendCtl({ t: 'lat', on: true });
    this.clock = new ClockSync();
    this.pingTimer = setInterval(() => this.sendCtl({ t: 'tping', t0: clockNow() }), 200);
    this.latTimeout = this.later(() => this.stopLatency('done'), 20_000);
    this.latHint = this.later(() => {
      if (this.latency && !this.latency.detected) {
        renderLatency({ waiting: 'Not seeing the test pattern yet. Keep Safari open on your iPhone.' });
      }
    }, 6000);
    renderLatency({ waiting: 'Measuring. Keep Safari open on your iPhone.' });
    note('Delay test started');
    const video = el.video;
    const onFrame = (nowTs, meta) => {
      if (!this.latency) return;
      if (this.clock.ready) {
        const w = meta?.width || video.videoWidth;
        const h = meta?.height || video.videoHeight;
        const code = reader.read(video, w, h);
        if (code != null) {
          this.latency.detected = true;
          const displayAt = performance.timeOrigin + (meta?.expectedDisplayTime || nowTs);
          const lat = latencyFromCode(code, displayAt, this.clock.best.offset);
          if (lat != null && lat < 5000) {
            this.latency.samples.push(lat);
            if (this.latency.samples.length % 5 === 0) renderLatency({ live: summarize(this.latency.samples) });
            if (this.latency.samples.length >= 150) {
              this.stopLatency('done');
              return;
            }
          }
        }
      }
      scheduleFrame();
    };
    const scheduleFrame = () => {
      if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(onFrame);
      else requestAnimationFrame((t) => onFrame(t, null));
    };
    scheduleFrame();
  }

  stopLatency(reason) {
    if (!this.latency) return;
    const run = this.latency;
    this.latency = null;
    clearInterval(this.pingTimer);
    this.cancel(this.latTimeout);
    this.cancel(this.latHint);
    if (reason !== 'phone') this.sendCtl({ t: 'lat', on: false });
    const sum = summarize(run.samples);
    app.latencyResult = sum;
    if (sum && sum.count >= 5) {
      note(`Delay test: median ${Math.round(sum.median)} ms, 90% under ${Math.round(sum.p90)} ms (${sum.count} samples)`, 'good');
      renderLatency({ final: sum });
    } else {
      note('Delay test could not read the pattern', 'warn');
      renderLatency({ failed: true });
    }
  }

  // ------------------------------------------------------------- class

  onClass(m) {
    this.cls = { ...this.cls, ...m };
    if (app.session === this) renderClass(this);
    if (!this.approved) return;
    if (m.live && m.pubVersion !== this.pulledVersion) this.pullClass();
    if (!m.live && this.phase === 'live') this.setPhase('paused');
  }

  closeSfu() {
    if (this.sfuPc) {
      try { this.sfuPc.close(); } catch { /* ignore */ }
      this.sfuPc = null;
      this.stats = null;
    }
  }

  async pullClass() {
    if (this.pulling) {
      this.repull = true;
      return;
    }
    if (!frameCryptoSupport()) {
      showPairNotice('This browser cannot decrypt class video. Use a current Chrome, Edge, Firefox or Safari.');
      return;
    }
    this.pulling = true;
    try {
      this.closeSfu();
      setFrameKey(this.room.frameKey);
      const pc = new RTCPeerConnection({ iceServers: this.iceServers, bundlePolicy: 'max-bundle', ...peerConfigExtras() });
      this.sfuPc = pc;
      pc.ontrack = (e) => {
        attachFrameCrypto(e.receiver, 'decrypt');
        lowLatency(e.receiver, settings.lowLatency);
        attachVideo(new MediaStream([e.track]), this);
      };
      pc.onconnectionstatechange = () => {
        if (this.sfuPc !== pc) return;
        note(`Class stream ${pc.connectionState}`);
        if (pc.connectionState === 'failed') this.later(() => this.pullClass(), 2000);
      };
      const res = await sfuCall(this.room.roomId, 'pull', this.viewerToken);
      if (!res.ok || !res.offer) throw new Error(res.error || `HTTP ${res.status}`);
      await pc.setRemoteDescription(res.offer);
      await pc.setLocalDescription(await pc.createAnswer());
      const ans = await sfuCall(this.room.roomId, 'answer', this.viewerToken, { sessionId: res.sessionId, sdp: pc.localDescription.sdp });
      if (!ans.ok) throw new Error(ans.error || `HTTP ${ans.status}`);
      this.pulledVersion = res.pubVersion;
      this.stats = new InboundStats(pc);
      this.framesSeen = 0;
      this.startStats();
      if (this.phase !== 'live') this.setPhase('connecting');
      note('Watching the class stream');
    } catch (err) {
      note(`Could not open the class stream: ${err.message}`, 'bad');
      if (this.cls?.live) this.later(() => this.pullClass(), 3000);
    } finally {
      this.pulling = false;
      if (this.repull) {
        this.repull = false;
        this.pullClass();
      }
    }
  }

  // ----------------------------------------------------------- teardown

  end(reason) {
    this.channel.sendSecure({ type: 'bye', reason: 'ended' });
    this.signal.send({ t: 'end', reason });
  }

  dispose(endRoom, reason) {
    if (this.disposed) return;
    if (endRoom && this.signal.isOpen) this.end(reason);
    this.disposed = true;
    this.stopLatency('dispose');
    clearInterval(this.statsTimer);
    clearInterval(this.pingTimer);
    for (const id of this.timers) clearTimeout(id);
    this.timers.clear();
    // Give queued "end" messages a moment to leave before closing.
    setTimeout(() => this.signal.close(), endRoom ? 300 : 0);
    this.closePc();
    this.closeSfu();
  }
}

function hasTurn(servers) {
  return (servers || []).some((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).some((u) => /^turns?:/.test(u)));
}

function judgeBackground(bg, now) {
  const duration = now - bg.start;
  const frames = Math.max(0, (bg.framesNow ?? bg.frames0) - bg.frames0);
  const fps = duration > 0 ? frames / (duration / 1000) : 0;
  const base = `${fmtDuration(duration)} in other apps, ${frames} frames (about ${fps.toFixed(1)} fps), longest pause ${fmtDuration(bg.longestGap)}`;
  if (duration < 20_000) {
    return { pass: null, text: `Too short to judge: ${base}. Stay in other apps for at least 30 seconds.` };
  }
  if (frames < 10) {
    return { pass: false, text: `Video stopped while Safari was in the background (${base}). Use capture card mode, or see the native app option in the docs.` };
  }
  if (bg.longestGap > 5000 || fps < 3) {
    return { pass: null, text: `Video kept coming but stalled at times (${base}). Retry while scrolling so the screen keeps changing.` };
  }
  return { pass: true, text: `Passed: video kept flowing (${base}). Browser-only mirroring works on this iPhone.` };
}

// ------------------------------------------------------------- rendering

const OVERLAY = {
  approved: {
    spin: true,
    title: 'Waiting for your iPhone',
    p2p: 'Tap Start mirroring on your iPhone, then choose your whole screen.',
    class: 'Tap Start mirroring on your iPhone. Students see it as soon as it starts.',
  },
  connecting: { spin: true, title: 'Connecting', text: 'Setting up an encrypted connection with your iPhone.' },
  reconnecting: {
    spin: true,
    title: 'Reconnecting',
    text: 'The connection dropped. Trying again.',
    // The phone said it went to the background or locked just before.
    locked: "Your iPhone may have locked. Unlock it and the picture comes back. Setting the iPhone's Auto-Lock to Never stops this.",
  },
  paused: {
    spin: false,
    title: 'Mirroring paused',
    text: "Your iPhone stopped sharing its screen, which happens when its screen locks. Tap Start mirroring on the iPhone to continue, and set its Auto-Lock to Never (Settings > Display & Brightness) so it stays on.",
  },
};

function render() {
  const s = app.session;
  const phase = s?.phase || 'pairing';
  const onStage = ['approved', 'connecting', 'live', 'reconnecting', 'paused'].includes(phase);
  el.pair.hidden = onStage;
  el.topbar.hidden = onStage;
  el.stage.hidden = !onStage;
  el.btnClass.hidden = !(s && s.mode === 'class');
  el.quality.hidden = Boolean(s && s.mode === 'class');

  if (onStage) {
    const o = OVERLAY[phase];
    el.overlay.hidden = phase === 'live';
    if (o) {
      el.overlaySpinner.hidden = !o.spin;
      setText(el.overlayTitle, o.title);
      const locked = phase === 'reconnecting' && s.phoneHidden;
      setText(el.overlayText, locked ? o.locked : o.text || (s.mode === 'class' ? o.class : o.p2p));
    }
    wake.on();
  } else {
    wake.off();
    exitFullscreen();
  }
  if (phase !== 'live') el.stage.classList.remove('idle');
  if (phase === 'live') maybeShowHint(s);
  else hideHint();
  renderPhoneChip(s);
  if (s?.mode === 'class') renderClass(s);
}

// The keys for full screen and turning the picture, shown the first few
// times video arrives on this laptop.
let hintTimer = 0;
function maybeShowHint(s) {
  if (s.hinted) return;
  s.hinted = true;
  const shown = Number(store.get(HINT_KEY)) || 0;
  if (shown >= HINT_TIMES) return;
  store.set(HINT_KEY, shown + 1);
  el.hint.hidden = false;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(hideHint, 8000);
}

function hideHint() {
  clearTimeout(hintTimer);
  el.hint.hidden = true;
}

function renderQr(s) {
  const url = senderUrl(s);
  el.qrBlank.hidden = true;
  el.qr.hidden = false;
  drawQr(el.qr, url, { size: Math.min(340, Math.max(220, Math.floor(window.innerWidth * 0.28))) });
}

function showQrPlaceholder(text = 'Making a new code') {
  el.qr.hidden = true;
  el.qrBlank.hidden = false;
  el.qrBlank.textContent = text;
  const size = Math.min(340, Math.max(220, Math.floor(window.innerWidth * 0.28)));
  el.qrBlank.style.width = `${size}px`;
  el.qrBlank.style.height = `${size}px`;
}

function senderUrl(s) {
  return `${location.origin}/s#${s.room.secret}`;
}

function studentUrl(s) {
  return `${location.origin}/c#${s.room.roomId}.${b64uEncode(s.room.frameKey)}`;
}

function tickCountdown() {
  const s = app.session;
  if (!s || s.phase !== 'pairing') return;
  const left = s.rotateAt - Date.now();
  setText(el.countdown, fmtClock(left));
  el.timerBar.style.transform = `scaleX(${Math.max(0, Math.min(1, left / ROTATE_MS))})`;
  if (left <= 0 && document.visibilityState === 'visible') startNewSession('rotate');
}

function renderStatus(st) {
  const s = app.session;
  const live = s?.phase === 'live';
  el.statusDot.className = `dot ${live ? (st.path.kind === 'relay' ? 'warn' : 'ok') : 'bad'}`;
  setText(el.statusPath, live ? st.path.label : s?.phase === 'reconnecting' ? 'Reconnecting' : 'Connecting');
  setText(el.statusFps, st.fps != null && live ? `${Math.round(st.fps)} fps` : '');
  const delay = estimateDelay(st);
  setText(el.statusDelay, delay != null && live ? `~${Math.round(delay)} ms` : '');
}

function renderPhoneChip(s) {
  const show = Boolean(s && s.phase === 'live' && s.phoneHidden);
  el.phoneChip.hidden = !show;
  if (show) setText(el.phoneChip, 'Your iPhone is in another app and still mirroring');
}

function renderDiag(s, st) {
  const d = el.d;
  if (st) {
    setText(d.path, st.path.detail ? `${st.path.label}, ${st.path.detail}` : st.path.label);
    setText(d.rtt, st.rttMs != null ? `${Math.round(st.rttMs)} ms` : '–');
    const delay = estimateDelay(st);
    setText(d.delay, delay != null ? `about ${Math.round(delay)} ms` : '–');
    setText(d.codec, st.codec || '–');
    setText(d.decoder, st.decoder ? `${st.decoder}${st.hwDecoder ? ' (hardware)' : ''}` : '–');
    setText(d.res, st.width ? `${st.width} x ${st.height}` : '–');
    setText(d.fps, st.fps != null ? `${Math.round(st.fps)} fps` : '–');
    setText(d.bitrate, fmtBitrate(st.bitrate));
    setText(d.loss, st.lossPct != null ? `${st.lossPct.toFixed(1)}%` : '–');
    setText(d.freeze, `${st.freezeCount} (${fmtDuration(st.freezeSec * 1000)})`);
  }
  setText(d.enc, s.mode === 'class'
    ? `End to end: frame encryption through the Cloudflare SFU${app.frameStats ? `, ${app.frameStats.decrypted} frames decrypted` : ''}`
    : 'End to end: DTLS-SRTP, keys checked against the QR code');
  setText(d.signal, s.signalStatus === 'open' ? 'Connected' : s.signalStatus || '–');
  setText(d.device, s.device ? `${s.device.name}${s.device.thumb ? `, ID ${formatThumb(s.device.thumb)}` : ''}` : '–');
  setText(d.visible, s.phoneState ? (s.phoneHidden ? 'In background' : 'Open') : '–');
  const enc = app.phoneEncoder;
  const encName = [enc?.codec, enc?.encoder].filter(Boolean).join(' ') + (enc?.hwEncoder ? ' (hardware)' : '');
  setText(d.encoder, enc
    ? [encName, enc.width ? `${enc.width} x ${enc.height}` : '', enc.fps != null ? `${Math.round(enc.fps)} fps` : ''].filter(Boolean).join(', ')
    : '–');
  setText(d.limit, enc ? ({ none: 'Nothing', cpu: 'Phone CPU', bandwidth: 'Network', other: 'Other' }[enc.limit] || enc.limit) : '–');
}

function renderBackgroundTest(s) {
  const box = el.bgResult;
  if (s?.bg) {
    const secs = Date.now() - s.bg.start;
    const frames = (s.bg.framesNow ?? s.bg.frames0) - s.bg.frames0;
    box.className = 'result wait';
    box.textContent = `Running: iPhone in other apps for ${fmtClock(secs)}, ${frames} frames received so far. Come back to Safari to finish.`;
    return;
  }
  if (app.bgResult) {
    box.className = `result ${app.bgResult.pass === true ? 'pass' : app.bgResult.pass === false ? 'fail' : 'wait'}`;
    box.textContent = app.bgResult.text;
  }
}

function renderLatency({ waiting, live, final, failed }) {
  const box = el.latResult;
  box.hidden = false;
  if (waiting) {
    box.className = 'result wait';
    box.textContent = waiting;
  } else if (live) {
    box.className = 'result wait';
    box.textContent = `Measuring: median ${Math.round(live.median)} ms so far (${live.count} samples).`;
  } else if (final) {
    box.className = 'result pass';
    box.textContent = `Median delay ${Math.round(final.median)} ms. 90% of frames under ${Math.round(final.p90)} ms, best ${Math.round(final.min)} ms (${final.count} samples).`;
  } else if (failed) {
    box.className = 'result fail';
    box.textContent = "Couldn't read the test pattern. Keep Safari open on your iPhone during the test, then try again.";
  }
}

function renderClass(s) {
  const c = s.cls || { count: 0, students: [], locked: false };
  setText(el.btnClassCount, `Class ${c.count ?? 0}`);
  setText(el.classCount, String(c.count ?? 0));
  setText(el.classLock, c.locked ? 'Unlock class' : 'Lock class');
  const students = c.students || [];
  el.classList.replaceChildren(...students.map((st, i) => {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = st.name || `Student ${i + 1}`;
    const kick = document.createElement('button');
    kick.type = 'button';
    kick.className = 'btn quiet';
    kick.textContent = 'Remove';
    kick.addEventListener('click', () => s.signal.send({ t: 'kick', id: st.id }));
    li.append(name, kick);
    return li;
  }));
}

function attachVideo(stream, s) {
  if (app.session !== s) return;
  if (el.video.srcObject !== stream) el.video.srcObject = stream;
  el.video.play().catch(() => {});
}

function showPairNotice(text) {
  el.pairNotice.hidden = !text;
  el.pairNotice.textContent = text || '';
}

function showElsewhere() {
  app.session = null;
  render();
  showQrPlaceholder('Open in another tab');
  showPairNotice('Mirror is open in another tab or window. Use that one, or choose New code to use this one.');
}

// ---------------------------------------------------------- approval UI

function fillApproveDialog(s) {
  setText(el.approveName, s.device?.name || 'iPhone');
  const detail = [s.device?.ua, s.device?.thumb ? `ID ${formatThumb(s.device.thumb)}` : ''].filter(Boolean).join(', ');
  setText(el.approveDetail, detail);
  setText(el.approveCode, groupDigits(s.code || '000000'));
  el.rememberRow.hidden = !s.device?.verified;
}

function openApproveDialog(s) {
  fillApproveDialog(s);
  el.remember.checked = false;
  if (!el.approveDialog.open) {
    try { el.approveDialog.showModal(); } catch { el.approveDialog.setAttribute('open', ''); }
  }
  el.approveAllow.focus();
}

function closeApproveDialog() {
  if (el.approveDialog.open) el.approveDialog.close();
}

// ---------------------------------------------------- session lifecycle

async function startNewSession(reason) {
  if (app.creating) return app.creating;
  app.creating = (async () => {
    const old = app.session;
    app.session = null;
    if (old) {
      const unused = old.phase === 'pairing' || old.phase === 'verifying';
      old.dispose(reason === 'rotate' || reason === 'manual' || reason === 'stop', unused ? 'rotate' : 'stop');
    }
    fit.reset();
    closeApproveDialog();
    showQrPlaceholder();
    render();
    if (document.visibilityState !== 'visible' && reason === 'ended') {
      app.needsNewSession = true;
      showQrPlaceholder('Paused');
      return;
    }
    const K = newSecret();
    const room = await deriveRoom(K);
    const res = await createRoom({ roomId: room.roomId, mode: app.mode, access: store.get(ACCESS_KEY) || '' });
    if (!res.ok) {
      handleCreateError(res);
      return;
    }
    showPairNotice(localNotice());
    const s = new ViewerSession({ room, viewerToken: res.viewerToken, mode: app.mode });
    app.session = s;
    s.start();
    renderQr(s);
    render();
    tickCountdown();
  })().finally(() => { app.creating = null; });
  return app.creating;
}

function handleCreateError(res) {
  if (res.status === 401) {
    showQrPlaceholder('Access code needed');
    openAccessDialog(Boolean(store.get(ACCESS_KEY)));
    return;
  }
  if (res.status === 429) {
    const wait = Math.max(5, Number(res.retryAfter) || 30);
    const when = wait >= 90 ? `${Math.ceil(wait / 60)} minutes` : `${wait} seconds`;
    if (res.error === 'access_locked') {
      showQrPlaceholder('Access code locked');
      showPairNotice(`Too many wrong access codes from this network. Trying again in ${when}.`);
    } else {
      showQrPlaceholder('Too many codes');
      showPairNotice(`Too many new codes from this network. Trying again in ${when}.`);
    }
    setTimeout(() => startNewSession('retry'), wait * 1000);
    return;
  }
  if (res.status === 501 && app.mode === 'class') {
    showPairNotice('Class mode is not set up on this server yet. See docs/DEPLOY.md.');
    app.mode = 'p2p';
    history.replaceState(null, '', '/');
    setTimeout(() => startNewSession('retry'), 100);
    return;
  }
  showQrPlaceholder('Offline');
  showPairNotice(res.status === 0
    ? "Can't reach the Mirror server. Check this laptop's internet connection. Retrying."
    : `The server couldn't make a code (${res.error || res.status}). Retrying.`);
  setTimeout(() => startNewSession('retry'), 5000);
}

function localNotice() {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  if (local) return 'This page is running on localhost, so the QR code only works on this computer. Deploy it (docs/DEPLOY.md) to scan with your iPhone.';
  if (!window.isSecureContext) return 'This page is not using HTTPS. iPhones only allow screen sharing from secure (https) pages.';
  if (!window.RTCPeerConnection) return "This browser doesn't support WebRTC. Use a current Chrome, Edge, Firefox or Safari.";
  return '';
}

async function resumeSession() {
  const saved = store.get(SESSION_KEY, 'session');
  if (!saved || Date.now() - saved.at > RESUME_MAX_MS || saved.mode !== app.mode) return false;
  const K = parseSecret(saved.k);
  if (!K || typeof saved.token !== 'string') return false;
  const room = await deriveRoom(K);
  const s = new ViewerSession({ room, viewerToken: saved.token, mode: saved.mode });
  s.approved = true;
  s.approvedThumb = saved.approvedThumb || null;
  s.phase = 'approved';
  app.session = s;
  fit.setRotation(saved.rotation);
  note('Resuming the previous session');
  s.start();
  s.watchForOffer();
  render();
  return true;
}

// ------------------------------------------------------------ settings

async function renderTrusted() {
  const items = await trustStore.list();
  if (!items.length) {
    const li = document.createElement('li');
    li.textContent = 'None yet.';
    el.trustedList.replaceChildren(li);
    return;
  }
  el.trustedList.replaceChildren(...items.map((it) => {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = `${it.name || 'iPhone'} (${formatThumb(it.thumb)})`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn quiet';
    btn.textContent = 'Forget';
    btn.addEventListener('click', async () => {
      await trustStore.remove(it.thumb);
      renderTrusted();
    });
    li.append(label, btn);
    return li;
  }));
}

function openSettings() {
  el.optFit.checked = settings.autoFit;
  el.optRelay.checked = settings.relay;
  el.optRelay.disabled = !app.config?.turn;
  el.optLowLat.checked = settings.lowLatency;
  el.accessSection.hidden = !store.get(ACCESS_KEY);
  const cfg = app.config || {};
  el.versionLine.textContent = `Mirror ${cfg.version || ''}. TURN relay ${cfg.turn ? 'set up' : 'not set up'}. Class mode ${cfg.classMode ? 'available' : 'not set up'}. This browser: ${describeBrowser().label}.`;
  renderTrusted();
  el.settingsDialog.showModal();
}

function saveSettings() {
  settings.autoFit = el.optFit.checked;
  settings.relay = el.optRelay.checked;
  settings.lowLatency = el.optLowLat.checked;
  store.set(SETTINGS_KEY, settings);
  fit.setAuto(settings.autoFit);
  const s = app.session;
  if (s?.receiver) lowLatency(s.receiver, settings.lowLatency);
}

function openAccessDialog(failed) {
  el.accessError.hidden = !failed;
  el.accessInput.value = '';
  if (!el.accessDialog.open) el.accessDialog.showModal();
  el.accessInput.focus();
}

// ---------------------------------------------------------------- report

function buildReport() {
  const s = app.session;
  const st = app.lastStats;
  const lines = [
    'Mirror connection report',
    `Time: ${new Date().toISOString()}`,
    `Server version: ${app.config?.version || '?'}; TURN: ${app.config?.turn ? 'yes' : 'no'}; class mode: ${app.config?.classMode ? 'yes' : 'no'}`,
    `Laptop: ${describeBrowser().label}; ${navigator.userAgent}`,
    `Mode: ${s?.mode || app.mode}; phase: ${s?.phase || 'none'}`,
    `iPhone: ${s?.device ? `${s.device.ua || s.device.name}` : 'not connected'}`,
  ];
  if (st) {
    lines.push(`Path: ${st.path.label} ${st.path.detail || ''}; RTT ${st.rttMs != null ? Math.round(st.rttMs) : '?'} ms; est. delay ${Math.round(estimateDelay(st) || 0)} ms`);
    lines.push(`Video: ${st.codec} ${st.width}x${st.height} @ ${st.fps != null ? Math.round(st.fps) : '?'} fps; ${fmtBitrate(st.bitrate)}; loss ${st.lossPct != null ? st.lossPct.toFixed(1) : '?'}%; decoder ${st.decoder}`);
    lines.push(`Freezes: ${st.freezeCount} (${st.freezeSec.toFixed(1)} s); frames decoded ${st.framesDecoded}; dropped ${st.framesDropped}`);
  }
  if (app.phoneEncoder) {
    const e = app.phoneEncoder;
    lines.push(`iPhone encoder: ${e.codec} ${e.encoder} ${e.width}x${e.height} @ ${e.fps != null ? Math.round(e.fps) : '?'} fps; limited by ${e.limit}`);
  }
  if (app.bgResult) lines.push(`Background test: ${app.bgResult.text}`);
  if (app.latencyResult) {
    const l = app.latencyResult;
    lines.push(`Delay test: median ${Math.round(l.median)} ms; p90 ${Math.round(l.p90)} ms; min ${Math.round(l.min)} ms; samples ${l.count}`);
  }
  lines.push('', 'Events:', log.text());
  return lines.join('\n');
}

// ------------------------------------------------------------- controls

function toggleFullscreen() {
  hideHint();
  if (document.fullscreenElement) exitFullscreen();
  else el.stage.requestFullscreen?.().catch(() => toast("This browser won't go full screen here."));
}

// iOS can send a sideways iPhone as a tall picture drawn on its side, and
// nothing in the video says which way is up, so the viewer turns it.
function rotatePicture(delta) {
  const s = app.session;
  if (!s || el.stage.hidden || !fit.rotateBy(delta)) return;
  hideHint();
  s.persist();
  if (s.mode === 'class') s.signal.send({ t: 'view', rotation: fit.rotation });
  note(fit.rotation ? `Picture turned ${fit.rotation} degrees` : 'Picture upright again');
}

function exitFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
}

function syncDrawerClass() {
  el.stage.classList.toggle('drawer-open', !el.diag.hidden || !el.classPanel.hidden);
}

function toggleDiag(force) {
  const open = force ?? el.diag.hidden;
  el.diag.hidden = !open;
  if (open) {
    el.classPanel.hidden = true;
    const s = app.session;
    if (s) renderDiag(s, app.lastStats);
    el.diagClose.focus();
  }
  syncDrawerClass();
  bumpIdle();
}

function toggleClassPanel(force) {
  const s = app.session;
  const open = force ?? el.classPanel.hidden;
  el.classPanel.hidden = !open;
  if (open && s) {
    el.diag.hidden = true;
    drawQr(el.classQr, studentUrl(s), { size: 300 });
    renderClass(s);
  }
  syncDrawerClass();
  bumpIdle();
}

let idleTimer = 0;
function bumpIdle() {
  el.stage.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    const s = app.session;
    const busy = !el.diag.hidden || !el.classPanel.hidden || el.controls.matches(':hover') || el.controls.contains(document.activeElement);
    if (s?.phase === 'live' && !busy) el.stage.classList.add('idle');
  }, 2500);
}

function wireControls() {
  el.newCode.addEventListener('click', () => {
    showPairNotice('');
    startNewSession('manual');
  });
  el.copyLink.addEventListener('click', async () => {
    const s = app.session;
    if (!s) return;
    const ok = await copyText(senderUrl(s));
    toast(ok ? 'Link copied. Anyone with it can ask to mirror, and you still approve them here.' : "Couldn't copy the link.");
  });
  el.btnStop.addEventListener('click', () => {
    note('Stopped mirroring from the laptop');
    store.del(SESSION_KEY, 'session');
    startNewSession('stop');
  });
  el.overlayEnd.addEventListener('click', () => {
    note('Ended the session from the laptop');
    store.del(SESSION_KEY, 'session');
    startNewSession('stop');
  });
  el.quality.addEventListener('change', () => {
    const s = app.session;
    const preset = presetName(el.quality.value);
    s?.sendCtl({ t: 'preset', preset });
    note(`Asked the iPhone for ${PRESETS[preset].label} quality`);
  });
  el.btnDiag.addEventListener('click', () => toggleDiag());
  el.diagClose.addEventListener('click', () => toggleDiag(false));
  el.btnClass.addEventListener('click', () => toggleClassPanel());
  el.classClose.addEventListener('click', () => toggleClassPanel(false));
  el.classLock.addEventListener('click', () => {
    const s = app.session;
    if (!s) return;
    s.signal.send({ t: 'lock', on: !s.cls?.locked });
  });
  el.copyStudentLink.addEventListener('click', async () => {
    const s = app.session;
    if (!s) return;
    const ok = await copyText(studentUrl(s));
    toast(ok ? 'Student link copied.' : "Couldn't copy the link.");
  });
  el.btnPip.hidden = !document.pictureInPictureEnabled;
  el.btnPip.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await el.video.requestPictureInPicture();
    } catch {
      toast('Picture in picture is not available right now.');
    }
  });
  el.btnRotLeft.addEventListener('click', () => rotatePicture(-90));
  el.btnRotRight.addEventListener('click', () => rotatePicture(90));
  el.btnFull.addEventListener('click', toggleFullscreen);
  // Double-click anywhere on the picture, including the black around it.
  el.stage.addEventListener('dblclick', (e) => {
    if (e.target === el.video || e.target === el.stage) toggleFullscreen();
  });
  el.latStart.addEventListener('click', () => app.session?.startLatency());
  el.copyReport.addEventListener('click', async () => {
    const ok = await copyText(buildReport());
    toast(ok ? 'Report copied.' : "Couldn't copy the report.");
  });

  el.approveAllow.addEventListener('click', () => app.session?.approve({ remember: el.remember.checked }));
  el.approveBlock.addEventListener('click', () => app.session?.block());
  el.approveDialog.addEventListener('cancel', (e) => e.preventDefault());

  el.openSettings.addEventListener('click', openSettings);
  el.settingsDone.addEventListener('click', () => {
    saveSettings();
    el.settingsDialog.close();
  });
  el.settingsDialog.addEventListener('close', saveSettings);
  el.forgetAccess.addEventListener('click', () => {
    store.del(ACCESS_KEY);
    el.accessSection.hidden = true;
    toast('Access code forgotten on this laptop.');
  });
  el.accessForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const code = el.accessInput.value.trim();
    if (!code) {
      el.accessError.hidden = false;
      return;
    }
    store.set(ACCESS_KEY, code);
    el.accessDialog.close();
    startNewSession('access');
  });
  el.accessInput.addEventListener('input', () => { el.accessError.hidden = true; });

  for (const evt of ['pointermove', 'pointerdown', 'keydown']) el.stage.addEventListener(evt, bumpIdle);

  document.addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    if (el.stage.hidden) return;
    if (e.key === 'f' || e.key === 'F') toggleFullscreen();
    else if (e.key === 'r' || e.key === 'R') rotatePicture(e.shiftKey ? -90 : 90);
    else if (e.key === 'd' || e.key === 'D') toggleDiag();
    else if (e.key === 'Escape') {
      toggleDiag(false);
      toggleClassPanel(false);
    }
  });

  document.addEventListener('fullscreenchange', () => {
    const on = Boolean(document.fullscreenElement);
    setText(el.btnFullLabel, on ? 'Exit full screen' : 'Full screen');
    el.btnFull.title = on ? 'Exit full screen (F or Esc)' : 'Full screen (F)';
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    const s = app.session;
    s?.signal.checkNow();
    if (app.needsNewSession) {
      app.needsNewSession = false;
      startNewSession('visible');
    } else if (s?.phase === 'pairing' && Date.now() >= s.rotateAt) {
      startNewSession('rotate');
    }
  });

  window.addEventListener('pagehide', () => {
    // An unapproved room is useless once this page is gone.
    const s = app.session;
    if (s && !s.approved && s.signal.isOpen) s.signal.send({ t: 'end', reason: 'rotate' });
  });

  if (app.mode === 'class') onFrameStats((st) => { app.frameStats = st; });
}

// ------------------------------------------------------------------ boot

async function boot() {
  registerServiceWorker();
  wireControls();
  fit.start();
  showQrPlaceholder();
  if (app.mode === 'class') {
    el.modeWireless.removeAttribute('aria-current');
    el.modeClass.setAttribute('aria-current', 'page');
    el.pairTitle.textContent = 'Start a class session';
    el.pairAssure.textContent = 'Your iPhone screen goes to every student who opens the class link. Video is encrypted end to end; the relay server only forwards scrambled frames.';
  }
  app.config = await getConfig();
  el.modeClass.hidden = !app.config.classMode;
  note(`Mirror ${app.config.version || ''} on ${describeBrowser().label}`);
  if (app.config.offline) note('Could not reach the server config', 'warn');
  setInterval(tickCountdown, 1000);
  if (!(await resumeSession())) await startNewSession('boot');
}

boot();
