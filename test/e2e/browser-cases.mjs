// Browser tests: a laptop (viewer) page and an emulated iPhone (sender) page
// in real Chrome, talking through the local Worker runtime.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
function loadPlaywright() {
  try { return require('playwright'); } catch { return require('/opt/npm-tools/node_modules/playwright'); }
}

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Stands in for iOS screen capture: an animated canvas. When the phone page
// shows the delay-test pattern, the "screen" shows that pattern, just like a
// real screen capture would. window.__fakeMode = 'letterbox' imitates a
// sideways iPhone squeezed into the tall frame, black above and below.
function fakeScreen() {
  const canvas = document.createElement('canvas');
  canvas.width = 660;
  canvas.height = 1434;
  const ctx = canvas.getContext('2d');
  let frame = 0;
  let timer = 0;
  function draw() {
    frame += 1;
    const lat = document.getElementById('latency-canvas');
    const screen = document.getElementById('latency-screen');
    if (lat && screen && !screen.hidden && lat.width > 0) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(lat, 0, 0, canvas.width, canvas.height);
    } else if (window.__fakeMode === 'letterbox') {
      const band = Math.round((canvas.width * canvas.width) / canvas.height);
      const top = Math.round((canvas.height - band) / 2);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = `hsl(${(frame * 3) % 360} 55% 42%)`;
      ctx.fillRect(0, top, canvas.width, band);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 40px sans-serif';
      ctx.fillText(`Sideways ${frame}`, 30, top + 70);
      ctx.fillRect((frame * 9) % canvas.width, top + 150, 60, 60);
    } else {
      ctx.fillStyle = `hsl(${(frame * 3) % 360} 55% 42%)`;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 56px sans-serif';
      ctx.fillText(`Fake iPhone ${frame}`, 40, 200);
      ctx.fillRect((frame * 9) % canvas.width, 640, 90, 90);
    }
  }
  window.__captures = 0;
  navigator.mediaDevices.getDisplayMedia = async () => {
    window.__captures += 1;
    if (!timer) timer = setInterval(draw, 16);
    return canvas.captureStream(60);
  };
}

// Lets a test corrupt relayed encrypted messages, as a malicious relay would.
function tamperHook() {
  const Native = window.WebSocket;
  window.__tamper = 0;
  window.__tampered = 0;
  window.WebSocket = class extends Native {
    set onmessage(fn) {
      super.onmessage = (e) => {
        let data = e.data;
        if (window.__tamper > 0 && typeof data === 'string' && data.includes('"k":"s"')) {
          window.__tamper -= 1;
          window.__tampered += 1;
          const m = JSON.parse(data);
          const c = m.d.c;
          m.d.c = c.slice(0, 8) + (c[8] === 'A' ? 'B' : 'A') + c.slice(9);
          data = JSON.stringify(m);
        }
        fn.call(this, new MessageEvent('message', { data }));
      };
    }
    get onmessage() { return super.onmessage; }
  };
}

function fakeCaptureCard() {
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d');
  let f = 0;
  setInterval(() => {
    f += 1;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, 1920, 1080);
    ctx.fillStyle = '#d8dcf0';
    ctx.fillRect(710, 0, 500, 1080);
    ctx.fillStyle = '#333';
    ctx.fillRect(760, 100 + ((f * 5) % 800), 400, 60);
  }, 33);
  // window.__fakeCams swaps in other cameras; the first is the default.
  const cams = () => window.__fakeCams || [
    { deviceId: 'cam0', label: 'FaceTime HD Camera' },
    { deviceId: 'cap1', label: 'USB Video (HDMI Capture)' },
  ];
  navigator.mediaDevices.enumerateDevices = async () => cams().map((d) => ({ kind: 'videoinput', groupId: `g-${d.deviceId}`, ...d }));
  navigator.mediaDevices.getUserMedia = async (c) => {
    const list = cams();
    const id = c?.video?.deviceId?.exact || list[0].deviceId;
    const dev = list.find((d) => d.deviceId === id);
    if (!dev) throw new DOMException('Requested device not found', 'NotFoundError');
    const stream = canvas.captureStream(30);
    const t = stream.getVideoTracks()[0];
    const orig = t.getSettings.bind(t);
    t.getSettings = () => ({ ...orig(), deviceId: id, groupId: `g-${id}` });
    Object.defineProperty(t, 'label', { value: dev.label });
    return stream;
  };
}

export default async function browserCases({ check, servers, root }) {
  const { chromium } = loadPlaywright();
  const MAIN = servers.main.url;
  const CF = servers.cf.url;
  const shots = path.join(root, 'test', 'e2e', 'screens');
  mkdirSync(shots, { recursive: true });

  const browser = await chromium.launch({
    executablePath: existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined,
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
    ],
  });

  const errors = [];
  const watch = (page, name) => {
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
  };

  async function newLaptop(base = MAIN, { tamper = false } = {}) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
    if (tamper) await ctx.addInitScript(tamperHook);
    const page = await ctx.newPage();
    watch(page, 'laptop');
    const frames = [];
    page.on('websocket', (ws) => {
      ws.on('framereceived', (f) => frames.push(String(f.payload)));
      ws.on('framesent', (f) => frames.push(String(f.payload)));
    });
    await page.goto(`${base}/`);
    return { ctx, page, frames };
  }

  async function newPhone() {
    const ctx = await browser.newContext({
      viewport: { width: 430, height: 932 },
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_UA,
    });
    await ctx.addInitScript(fakeScreen);
    const page = await ctx.newPage();
    watch(page, 'phone');
    return { ctx, page };
  }

  async function senderLink(laptop) {
    await laptop.page.waitForSelector('#qr:not([hidden])', { timeout: 10_000 });
    await laptop.page.click('#copy-link');
    const link = await laptop.page.evaluate(() => navigator.clipboard.readText());
    assert.match(link, /\/s#[A-Za-z0-9_-]{22}$/);
    return link;
  }

  const waitTitle = async (page, text, timeout = 10_000) => {
    try {
      await page.waitForFunction((t) => document.getElementById('title')?.textContent.includes(t), text, { timeout });
    } catch {
      const now = await page.evaluate(() => `${document.getElementById('title')?.textContent} | ${document.getElementById('subtitle')?.textContent}`).catch(() => '?');
      throw new Error(`phone never showed "${text}"; it shows "${now}"`);
    }
  };
  const isLive = (page, timeout = 25_000) => page.waitForFunction(() => {
    const v = document.getElementById('video');
    return document.getElementById('overlay').hidden && !document.getElementById('stage').hidden && v.videoWidth > 0;
  }, null, { timeout });
  const framesOf = (page) => page.evaluate(() => document.getElementById('video').getVideoPlaybackQuality().totalVideoFrames);

  let laptop;
  let phone;

  try {
    await check('browser: pairing, matching codes, approval and live video', async () => {
      laptop = await newLaptop();
      await laptop.page.waitForSelector('#qr:not([hidden])');
      await laptop.page.screenshot({ path: path.join(shots, '01-laptop-pairing.png') });
      const link = await senderLink(laptop);
      phone = await newPhone();
      await phone.page.goto(link);
      await phone.page.waitForFunction(() => location.hash === '', null, { timeout: 5000 });
      await laptop.page.waitForSelector('#approve-dialog[open]', { timeout: 10_000 });
      await waitTitle(phone.page, 'Confirm on your laptop');
      const laptopCode = (await laptop.page.textContent('#approve-code')).trim();
      const phoneCode = (await phone.page.textContent('#code')).trim();
      assert.match(laptopCode, /^\d{3} \d{3}$/);
      assert.equal(phoneCode, laptopCode, 'both screens show the same code');
      assert.equal(await laptop.page.isVisible('#remember-row'), true, 'device key verified, remember offered');
      await laptop.page.screenshot({ path: path.join(shots, '02-laptop-approve.png') });
      await phone.page.screenshot({ path: path.join(shots, '03-phone-confirm.png') });
      await laptop.page.check('#remember');
      await laptop.page.click('#approve-allow');
      await waitTitle(phone.page, 'Ready to mirror');
      await phone.page.click('#start');
      await isLive(laptop.page);
      assert.equal(await laptop.page.isVisible('#hint'), true, 'shows the keys for full screen and turning');
      assert.equal((await laptop.page.textContent('#btn-full-label')).trim(), 'Full screen');
      const bar = await laptop.page.locator('#controls').boundingBox();
      assert.ok(bar.height < 70, `controls fit on one row at 1280 px (${Math.round(bar.height)} px tall)`);
      await laptop.page.waitForSelector('.toast', { state: 'detached', timeout: 5000 }).catch(() => {});
      await laptop.page.screenshot({ path: path.join(shots, '12-laptop-live-hint.png') });
      const f1 = await framesOf(laptop.page);
      await sleep(1500);
      const f2 = await framesOf(laptop.page);
      assert.ok(f2 > f1 + 10, `frames keep arriving (${f1} -> ${f2})`);
      await waitTitle(phone.page, 'Your laptop is showing this screen');
      await phone.page.screenshot({ path: path.join(shots, '04-phone-live.png') });
    });

    await check('browser: hardware-friendly H.264, direct path, encrypted signaling', async () => {
      await laptop.page.keyboard.press('d');
      await laptop.page.waitForFunction(() => document.getElementById('d-codec').textContent !== '–', null, { timeout: 8000 });
      const codec = await laptop.page.textContent('#d-codec');
      const pathText = await laptop.page.textContent('#d-path');
      assert.match(codec, /H264/i);
      assert.match(pathText, /Direct/);
      const stopBox = await laptop.page.locator('#btn-stop').boundingBox();
      const drawerBox = await laptop.page.locator('#diag').boundingBox();
      assert.ok(stopBox.x + stopBox.width <= drawerBox.x, 'controls stay clear of the open drawer');
      const leaked = laptop.frames.filter((f) => /a=fingerprint|v=0\\r\\n|candidate:/i.test(f));
      assert.equal(leaked.length, 0, 'no SDP or ICE candidates visible to the relay');
      assert.ok(laptop.frames.some((f) => f.includes('"k":"s"')), 'encrypted session messages were relayed');
      await laptop.page.screenshot({ path: path.join(shots, '05-laptop-diagnostics.png') });
    });

    await check('browser: quality preset from the laptop reaches the phone', async () => {
      await laptop.page.selectOption('#quality', 'smooth');
      await phone.page.waitForFunction(() => document.querySelector('input[name="quality"][value="smooth"]').checked, null, { timeout: 5000 });
      await laptop.page.selectOption('#quality', 'sharp');
      await phone.page.waitForFunction(() => document.querySelector('input[name="quality"][value="sharp"]').checked, null, { timeout: 5000 });
    });

    // The picture's on-screen box (transforms included) and its rotation.
    const pictureBox = (page) => page.evaluate(() => {
      const v = document.getElementById('video');
      const r = v.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), rot: document.getElementById('stage').dataset.rotation, transform: v.style.transform };
    });

    await check('browser: turning the picture with the buttons and the R key', async () => {
      await laptop.page.keyboard.press('Escape');
      await laptop.page.evaluate(() => document.activeElement?.blur());
      await laptop.page.mouse.move(640, 300);
      let b = await pictureBox(laptop.page);
      assert.equal(b.rot, '0');
      assert.equal(b.transform, '', 'starts with plain fitting');
      await laptop.page.click('#btn-rot-right');
      b = await pictureBox(laptop.page);
      assert.equal(b.rot, '90');
      assert.ok(b.w > b.h, `landscape on the laptop (${b.w}x${b.h})`);
      assert.ok(Math.abs(b.w - 1280) <= 1, 'fills the width');
      await laptop.page.screenshot({ path: path.join(shots, '10-laptop-turned.png') });
      await laptop.page.keyboard.press('r');
      b = await pictureBox(laptop.page);
      assert.equal(b.rot, '180');
      assert.ok(b.h > b.w, 'upside down is portrait again');
      await laptop.page.keyboard.press('Shift+R');
      assert.equal((await pictureBox(laptop.page)).rot, '90');
      await laptop.page.mouse.move(600, 300);
      await laptop.page.click('#btn-rot-left');
      b = await pictureBox(laptop.page);
      assert.equal(b.rot, '0');
      assert.equal(b.transform, '', 'back to plain fitting');
    });

    await check('browser: a sideways iPhone that arrives with black bars fills the laptop screen', async () => {
      await phone.page.evaluate(() => { window.__fakeMode = 'letterbox'; });
      await laptop.page.waitForSelector('#stage[data-fill="on"]', { timeout: 8000 });
      const b = await pictureBox(laptop.page);
      assert.ok(b.h > 2000 && Math.abs(b.w - 1280) <= 1, `zoomed in on the landscape band (${b.w}x${b.h} element)`);
      await laptop.page.screenshot({ path: path.join(shots, '11-laptop-landscape-fill.png') });
      await phone.page.evaluate(() => { window.__fakeMode = ''; });
      await laptop.page.waitForSelector('#stage[data-fill="off"]', { timeout: 8000 });
      assert.equal((await pictureBox(laptop.page)).transform, '', 'zooms back out when the iPhone is upright');
    });

    await check('browser: full screen from the F key, with the button label following', async () => {
      await laptop.page.evaluate(() => document.activeElement?.blur());
      const label = (text) => laptop.page.waitForFunction((t) => document.getElementById('btn-full-label').textContent === t, text, { timeout: 5000 });
      await laptop.page.keyboard.press('f');
      await laptop.page.waitForFunction(() => document.fullscreenElement?.id === 'stage', null, { timeout: 5000 });
      await label('Exit full screen');
      await laptop.page.keyboard.press('f');
      await laptop.page.waitForFunction(() => !document.fullscreenElement, null, { timeout: 5000 });
      await label('Full screen');
    });

    await check('browser: delay test measures glass-to-glass latency', async () => {
      if (await laptop.page.isHidden('#diag')) {
        await laptop.page.evaluate(() => document.activeElement?.blur());
        await laptop.page.keyboard.press('d');
      }
      await laptop.page.click('#lat-start');
      await phone.page.waitForSelector('#latency-screen:not([hidden])', { timeout: 5000 });
      await laptop.page.waitForFunction(() => /Median delay/.test(document.getElementById('lat-result').textContent), null, { timeout: 30_000 });
      const text = await laptop.page.textContent('#lat-result');
      const ms = Number(text.match(/Median delay (\d+) ms/)[1]);
      assert.ok(ms > 0 && ms < 1000, `plausible delay (${ms} ms)`);
      await phone.page.waitForSelector('#latency-screen', { state: 'hidden', timeout: 5000 });
      console.log(`        measured median delay: ${ms} ms`);
    });

    await check('browser: background test passes while the phone is in another app', async () => {
      const setHidden = (hidden) => phone.page.evaluate((h) => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
        document.dispatchEvent(new Event('visibilitychange'));
      }, hidden);
      await setHidden(true);
      await laptop.page.waitForSelector('#phone-chip:not([hidden])', { timeout: 5000 });
      await laptop.page.waitForFunction(() => /Running/.test(document.getElementById('bg-result').textContent), null, { timeout: 5000 });
      await sleep(21_000);
      await setHidden(false);
      await laptop.page.waitForFunction(() => /Passed/.test(document.getElementById('bg-result').textContent), null, { timeout: 5000 });
    });

    await check('browser: a second iPhone is turned away', async () => {
      // The QR is hidden while streaming; reuse the same code the first phone scanned.
      const other = await newPhone();
      const secret = await laptop.page.evaluate(() => JSON.parse(sessionStorage.getItem('mirror.viewer.session')).k);
      await other.page.goto(`${MAIN}/s#${secret}`);
      await waitTitle(other.page, 'Another iPhone is using this code');
      await other.ctx.close();
    });

    await check('browser: phone stop pauses, start resumes', async () => {
      await laptop.page.keyboard.press('Escape');
      await phone.page.click('#stop');
      await laptop.page.waitForFunction(() => document.getElementById('overlay-title').textContent === 'Mirroring paused', null, { timeout: 8000 });
      await waitTitle(phone.page, 'Ready to mirror');
      await phone.page.click('#start');
      await isLive(laptop.page);
    });

    await check('browser: laptop reload resumes without asking again, still turned', async () => {
      await laptop.page.evaluate(() => document.activeElement?.blur());
      await laptop.page.keyboard.press('r');
      assert.equal((await pictureBox(laptop.page)).rot, '90');
      await laptop.page.reload();
      await isLive(laptop.page, 30_000);
      assert.equal(await laptop.page.evaluate(() => document.getElementById('approve-dialog').open), false);
      assert.equal((await pictureBox(laptop.page)).rot, '90', 'the turn is kept');
      await laptop.page.waitForFunction(() => {
        const r = document.getElementById('video').getBoundingClientRect();
        return r.width > r.height;
      }, null, { timeout: 5000 });
      await laptop.page.keyboard.press('Shift+R');
      assert.equal((await pictureBox(laptop.page)).rot, '0');
    });

    await check('browser: iPhone page reload (iOS discarding the tab) resumes the same session', async () => {
      await phone.page.reload();
      await laptop.page.waitForFunction(() => document.getElementById('overlay-title').textContent === 'Mirroring paused', null, { timeout: 10_000 });
      await waitTitle(phone.page, 'Ready to mirror', 10_000);
      assert.equal(await laptop.page.evaluate(() => document.getElementById('approve-dialog').open), false, 'no new prompt');
      await phone.page.click('#start');
      await isLive(laptop.page);
    });

    await check('browser: laptop stop ends the session; remembered iPhone reconnects without a prompt', async () => {
      await laptop.page.click('#btn-stop');
      await laptop.page.waitForSelector('#qr:not([hidden])', { timeout: 10_000 });
      await waitTitle(phone.page, 'Disconnected');
      const link = await senderLink(laptop);
      await phone.page.goto(link);
      await waitTitle(phone.page, 'Ready to mirror', 10_000);
      assert.equal(await laptop.page.evaluate(() => document.getElementById('approve-dialog').open), false, 'no prompt for a remembered iPhone');
      await phone.page.click('#start');
      await isLive(laptop.page);
    });

    await check('browser: phone disconnect ends the session on both sides', async () => {
      await phone.page.click('#disconnect');
      await waitTitle(phone.page, 'Disconnected');
      await laptop.page.waitForSelector('#qr:not([hidden])', { timeout: 10_000 });
      await phone.ctx.close();
      phone = null;
    });

    await check('browser: replaced codes read as expired on the phone', async () => {
      const oldLink = await senderLink(laptop);
      await laptop.page.click('#new-code');
      let newLink = oldLink;
      for (let i = 0; i < 20 && newLink === oldLink; i++) {
        await sleep(250);
        newLink = await senderLink(laptop);
      }
      assert.notEqual(newLink, oldLink);
      const p = await newPhone();
      await p.page.goto(oldLink);
      await waitTitle(p.page, 'This code expired');
      await p.ctx.close();
    });

    await check('browser: blocking an unknown iPhone', async () => {
      const link = await senderLink(laptop);
      const stranger = await newPhone();
      await stranger.page.goto(link);
      await laptop.page.waitForSelector('#approve-dialog[open]', { timeout: 10_000 });
      await laptop.page.click('#approve-block');
      await waitTitle(stranger.page, 'The laptop blocked this iPhone', 5000);
      await laptop.page.waitForSelector('#qr:not([hidden])', { timeout: 10_000 });
      const fresh = await senderLink(laptop);
      assert.notEqual(fresh, link, 'a new code replaces the exposed one');
      await stranger.ctx.close();
    });

    await check('browser: tampered relay messages are rejected', async () => {
      const evil = await newLaptop(MAIN, { tamper: true });
      const link = await senderLink(evil);
      // The phone's first two encrypted messages are its state and its
      // device signature; corrupt both.
      await evil.page.evaluate(() => { window.__tamper = 2; });
      const p = await newPhone();
      await p.page.goto(link);
      await evil.page.waitForSelector('#approve-dialog[open]', { timeout: 10_000 });
      assert.equal(await evil.page.evaluate(() => window.__tampered), 2);
      assert.equal(await evil.page.isVisible('#remember-row'), false, 'unverified device: no remember option');
      const log = await evil.page.evaluate(() => document.getElementById('log').textContent);
      assert.match(log, /failed verification/);
      await evil.ctx.close();
      await p.ctx.close();
    });

    await check('browser: capture card mode picks the capture card and trims black bars', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      await ctx.addInitScript(fakeCaptureCard);
      const page = await ctx.newPage();
      watch(page, 'wired');
      await page.goto(`${MAIN}/wired`);
      await page.screenshot({ path: path.join(shots, '06-wired-setup.png') });
      await page.click('#start');
      await page.waitForSelector('#stage:not([hidden])');
      assert.equal(await page.inputValue('#device'), 'cap1', 'switched from the built-in camera to the capture card');
      await page.waitForFunction(() => parseFloat(document.getElementById('video').style.width) > 1350, null, { timeout: 6000 });
      await page.screenshot({ path: path.join(shots, '07-wired-live.png') });
      await page.uncheck('#autocrop');
      await page.waitForFunction(() => Math.abs(parseFloat(document.getElementById('video').style.width) - 1280) < 3, null, { timeout: 3000 });
      await ctx.close();
    });

    await check('browser: with only the laptop camera (a plain USB cable), capture card mode explains instead of showing it', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      // Typical Windows laptop camera names; the first one even says UVC.
      await ctx.addInitScript(() => {
        window.__fakeCams = [{ deviceId: 'cam0', label: 'USB2.0 HD UVC WebCam' }, { deviceId: 'ir0', label: 'Integrated IR Camera' }];
      });
      await ctx.addInitScript(fakeCaptureCard);
      const page = await ctx.newPage();
      watch(page, 'wired-no-card');
      await page.goto(`${MAIN}/wired`);
      assert.equal((await page.textContent('nav.modes [aria-current="page"]')).trim(), 'Capture card');
      await page.click('#start');
      await page.waitForSelector('#setup-notice:not([hidden])');
      assert.match(await page.textContent('#setup-notice'), /USB cable from your iPhone to the laptop can't carry its screen/);
      assert.equal(await page.isHidden('#stage'), true, "the laptop's own camera isn't shown");
      await page.screenshot({ path: path.join(shots, '13-wired-no-card.png') });
      assert.equal((await page.textContent('#use-anyway')).trim(), 'Use USB2.0 HD UVC WebCam anyway');
      await page.click('#use-anyway');
      await page.waitForSelector('#stage:not([hidden])');
      await page.click('#stop');
      await page.waitForSelector('#setup:not([hidden])');
      // The remembered laptop camera is checked again on the next try.
      await page.click('#start');
      await page.waitForSelector('#setup-notice:not([hidden])');
      assert.equal(await page.isHidden('#stage'), true);
      await ctx.close();
    });

    await check('browser: class-mode frame encryption works, and a wrong key shows nothing', async () => {
      const ctx = await browser.newContext();
      const html = `<!doctype html><meta charset="utf-8"><body><script type="module" src="/__test/e2ee.js"></script></body>`;
      const js = `
        import { setFrameKey, attachFrameCrypto, frameCryptoSupport, peerConfigExtras, onFrameStats } from '/js/core/frame-e2ee.js';
        import { preferCodecs } from '/js/core/rtc.js';
        window.frameStats = null;
        onFrameStats((s) => { window.frameStats = s; });
        const waitIce = (pc) => new Promise((r) => { if (pc.iceGatheringState === 'complete') r(); pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && r(); });
        window.support = frameCryptoSupport();
        window.startSender = async (key) => {
          setFrameKey(new Uint8Array(key));
          const c = document.createElement('canvas'); c.width = 640; c.height = 360; const g = c.getContext('2d'); let f = 0;
          setInterval(() => { f++; g.fillStyle = 'hsl(' + (f * 5 % 360) + ' 70% 50%)'; g.fillRect(0, 0, 640, 360); g.fillStyle = '#fff'; g.fillRect(f * 4 % 600, 100, 40, 40); }, 33);
          const pc = new RTCPeerConnection(peerConfigExtras());
          window.pc = pc;
          const tr = pc.addTransceiver(c.captureStream(30).getVideoTracks()[0], { direction: 'sendonly' });
          window.codecs = preferCodecs(tr, 'vp8');
          attachFrameCrypto(tr.sender, 'encrypt');
          await pc.setLocalDescription(); await waitIce(pc);
          return pc.localDescription.sdp;
        };
        window.finishSender = (sdp) => window.pc.setRemoteDescription({ type: 'answer', sdp });
        window.startReceiver = async (key, offer) => {
          setFrameKey(new Uint8Array(key));
          const pc = new RTCPeerConnection(peerConfigExtras());
          const v = document.createElement('video'); v.muted = true; v.autoplay = true; document.body.append(v); window.video = v;
          pc.ontrack = (e) => { attachFrameCrypto(e.receiver, 'decrypt'); v.srcObject = new MediaStream([e.track]); };
          await pc.setRemoteDescription({ type: 'offer', sdp: offer });
          await pc.setLocalDescription(); await waitIce(pc);
          return pc.localDescription.sdp;
        };`;
      await ctx.route(`${MAIN}/__test/e2ee.html`, (r) => r.fulfill({ body: html, contentType: 'text/html' }));
      await ctx.route(`${MAIN}/__test/e2ee.js`, (r) => r.fulfill({ body: js, contentType: 'text/javascript' }));

      async function run(senderKey, receiverKey) {
        const a = await ctx.newPage();
        const b = await ctx.newPage();
        watch(a, 'e2ee-sender');
        watch(b, 'e2ee-receiver');
        await a.goto(`${MAIN}/__test/e2ee.html`);
        await b.goto(`${MAIN}/__test/e2ee.html`);
        await a.waitForFunction(() => window.startSender);
        await b.waitForFunction(() => window.startReceiver);
        const offer = await a.evaluate((k) => window.startSender(k), senderKey);
        const answer = await b.evaluate(({ k, o }) => window.startReceiver(k, o), { k: receiverKey, o: offer });
        await a.evaluate((s) => window.finishSender(s), answer);
        await sleep(5000);
        const out = await b.evaluate(() => ({ w: window.video.videoWidth, frames: window.video.getVideoPlaybackQuality().totalVideoFrames, stats: window.frameStats, support: window.support }));
        const sent = await a.evaluate(() => ({ stats: window.frameStats, codecs: window.codecs }));
        await a.close();
        await b.close();
        return { out, sent };
      }

      const key = Array.from(crypto.getRandomValues(new Uint8Array(16)));
      const good = await run(key, key);
      assert.ok(good.out.support, 'encoded transforms supported');
      assert.deepEqual(good.sent.codecs, ['VP8']);
      assert.ok(good.sent.stats.encrypted > 30, 'sender encrypted frames');
      assert.ok(good.out.stats.decrypted > 30, 'receiver decrypted frames');
      assert.ok(good.out.w > 0 && good.out.frames > 30, `video decoded (${good.out.frames} frames)`);

      const wrong = Array.from(crypto.getRandomValues(new Uint8Array(16)));
      const bad = await run(key, wrong);
      assert.equal(bad.out.stats.decrypted, 0, 'nothing decrypts with the wrong key');
      assert.ok(bad.out.stats.failed > 10, 'failures are counted');
      assert.equal(bad.out.frames, 0, 'no picture with the wrong key');
      await ctx.close();
    });

    await check('browser: access code prompt and class-mode pairing screen', async () => {
      const t = await newLaptop(`${CF}`);
      await t.page.goto(`${CF}/?mode=class`);
      await t.page.waitForSelector('#access-dialog[open]', { timeout: 8000 });
      await t.page.fill('#access-input', 'wrong');
      await t.page.click('#access-form button[type="submit"]');
      await t.page.waitForSelector('#access-error:not([hidden])', { timeout: 8000 });
      await t.page.fill('#access-input', 'letmein');
      await t.page.click('#access-form button[type="submit"]');
      await t.page.waitForSelector('#qr:not([hidden])', { timeout: 8000 });
      assert.equal((await t.page.textContent('#pair-title')).trim(), 'Start a class session');
      assert.equal(await t.page.isVisible('#mode-class'), true);
      await t.page.screenshot({ path: path.join(shots, '08-class-pairing.png') });
      await t.ctx.close();
    });

    await check('browser: student page waits for the teacher and shares a name', async () => {
      const roomId = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
      const res = await fetch(`${CF}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomId, mode: 'class', access: 'letmein' }) });
      const { viewerToken } = await res.json();
      const { Client, wsBase } = await import('./ws-client.mjs');
      const teacher = new Client(`${wsBase(CF)}/ws/${roomId}?role=viewer&token=${viewerToken}`);
      await teacher.opened;
      const ctx = await browser.newContext({ viewport: { width: 1024, height: 700 } });
      const page = await ctx.newPage();
      watch(page, 'student');
      const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');
      await page.goto(`${CF}/c#${roomId}.${key}`);
      await page.waitForFunction(() => document.getElementById('wait-title').textContent.includes('Waiting for your teacher'), null, { timeout: 8000 });
      assert.equal(await page.evaluate(() => location.hash), '');
      await page.fill('#name-input', 'Maya');
      await page.click('#name-form button');
      await teacher.next((m) => m.t === 'class' && m.students?.some((s) => s.name === 'Maya'), 5000);
      await page.screenshot({ path: path.join(shots, '09-student-waiting.png') });
      teacher.send({ t: 'view', rotation: 270 });
      await page.waitForFunction(() => document.getElementById('stage').dataset.rotation === '270', null, { timeout: 5000 });
      teacher.send({ t: 'end' });
      await page.waitForFunction(() => document.getElementById('wait-title').textContent.includes('Class ended'), null, { timeout: 8000 });
      await ctx.close();
    });

    await check('browser: no script errors on any page', async () => {
      const real = errors.filter((e) => !/Failed to load resource|favicon|ERR_|net::|WebSocket connection/.test(e));
      assert.deepEqual(real, []);
    });
  } finally {
    await browser.close();
  }
}
