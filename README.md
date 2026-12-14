# Mirror

Show your iPhone screen on any laptop, in the browser. Display only: the laptop can't control the phone.

- **Nothing to install.** The laptop opens a web page. The iPhone scans a QR code and shares its screen from Safari (iOS 27 or later).
- **Private.** Video goes straight from phone to laptop over WebRTC, encrypted end to end. The pairing secret lives only in the QR code; the server never sees it, and it can't read or alter the signaling it relays.
- **Fast.** Peer-to-peer, H.264 hardware encoding on the phone and hardware decoding on the laptop, low-latency playback. A built-in delay test measures real glass-to-glass delay.
- **Works anywhere.** Any modern laptop browser. Optional Cloudflare TURN relay for school and office networks.
- **Three ways in:** wireless (default), capture card (a USB-C to HDMI adapter plus an HDMI capture card; a plain USB cable can't carry the screen, and this works fully offline), and class mode (one phone to a whole class, still end-to-end encrypted).

## Deploy from a browser (nothing to install)

1. Put these files in a **public** GitHub repository (github.com, New repository, then "uploading an existing file", and drag the files in). No passwords are in the code.
2. Open this link, with your repository's address at the end:
   `https://deploy.workers.cloudflare.com/?url=https://github.com/YOUR-NAME/YOUR-REPO`
3. Sign in to Cloudflare and GitHub, type an access code when asked, and click Deploy.

Cloudflare builds it and gives you your address. More detail: [docs/DEPLOY.md](docs/DEPLOY.md).

## Quick start from a terminal

You need a free Cloudflare account and Node.js 20 or newer on any computer.

```bash
npm install
npx wrangler login
npx wrangler deploy
npx wrangler secret put ACCESS_CODE   # strongly recommended
```

Open the printed `https://iphone-mirror.<you>.workers.dev` on the laptop and scan the code with your iPhone. Full steps, TURN setup and class mode: [docs/DEPLOY.md](docs/DEPLOY.md).

**Run the 10-minute iPhone test first:** [docs/TESTING.md](docs/TESTING.md). It tells you whether Safari keeps mirroring while you use other apps, which decides whether browser-only mirroring is enough for you.

## How it works

```
 iPhone (Safari)                                   Laptop (any browser)
 getDisplayMedia ──► WebRTC, DTLS-SRTP, direct ──► <video>
        │                 (TURN relay only if a                │
        │                  network blocks direct)              │
        └──── AES-GCM sealed offer / answer / ICE ─────────────┘
                     via a Cloudflare Durable Object
                (relays ciphertext, enforces who may join)
```

1. The laptop makes a random 16-byte secret K and shows `https://…/s#K` as a QR code. Everything after `#` stays in the browser.
2. Both sides derive keys from K (HKDF-SHA-256). The server only learns a one-way room ID.
3. The phone and laptop run a short handshake with fresh nonces, giving a per-session AES-256-GCM key and a 6-digit match code shown on both screens.
4. The laptop asks you to allow the phone (or allows a remembered phone automatically).
5. The WebRTC offer and answer, which carry the DTLS certificate fingerprints, travel inside the sealed channel, so nobody without K can sit in the middle of the video.

Details and limits: [docs/SECURITY.md](docs/SECURITY.md).

## Project layout

```
src/worker.js        HTTP API, WebSocket routing, security checks
src/room.js          Room Durable Object: relay, approval, expiry, TURN, class mode
src/limiter.js       Per-IP rate limiting for new rooms
src/cf-api.js        Cloudflare TURN and SFU API calls
public/index.html    Laptop page (pairing, viewer, diagnostics)
public/s.html        iPhone page (screen sharing)
public/c.html        Student page (class mode)
public/wired.html    Capture card mode
public/js/core/      Shared modules: crypto, signaling, WebRTC, delay test, QR, picture fitting
public/_headers      Security headers for static files
test/                Unit tests and end-to-end tests (Playwright + Chrome)
docs/                Deploy guide, test plan, threat model
```

## Tests

```bash
npm run test:unit   # crypto, delay-test decoding, black-bar trimming, picture fitting (Node only)
npm run test:e2e    # local Workers runtime + real Chrome (needs Playwright and Chrome)
```

## Limits worth knowing

- Needs iOS 27+ and Safari on the iPhone for wireless mode. Older iPhones can use capture card mode.
- Protected video (Netflix, Disney+, the TV app) shows black. That's DRM and can't be worked around.
- Notifications show on the mirror. Turn on Do Not Disturb first.
- When the iPhone turns sideways, Safari doesn't tell the laptop. If iOS shrinks the landscape screen into the tall picture, the laptop zooms in on it by itself. If it sends the picture on its side, press **R** on the laptop (Shift+R turns the other way). The Home Screen and some apps never turn sideways on iPhone, so the mirror stays upright there too.
- Whether Safari keeps sharing while you're in other apps must be checked on your phone (see the test plan).

## License

MIT for this project's code (see LICENSE). Bundled: qrcode-generator (MIT, Kazuhiko Arase) and Atkinson Hyperlegible Next (SIL Open Font License 1.1).
