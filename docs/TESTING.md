# Testing Mirror

## Part 1: the 10-minute iPhone test (do this first)

This answers the one question no simulator can: does Safari on your iPhone keep sharing the screen while you're in other apps? If yes, browser-only mirroring does everything you need. If no, use capture card mode (or a native app, see the end).

Set up: deploy (see DEPLOY.md), open your address on the laptop, and press **D** (or the bar-chart button) once mirroring starts to open Connection details.

### 1. Pair and start (1 minute)

1. Scan the QR code with the iPhone Camera, tap the link.
2. Check the codes match, click **Allow** on the laptop.
3. Tap **Start mirroring** and choose your whole screen (not just Safari).

Expect: the laptop shows the phone within a few seconds. Connection details shows Path (Direct or Relayed), Codec (H264 expected) and frame rate.

### 2. Background test (2 minutes): the decisive one

1. While mirroring, swipe home on the iPhone.
2. Use other apps for at least a minute: scroll Photos, type in Notes, open Settings. Keep the screen moving; a perfectly still screen sends few frames on purpose.
3. Watch the laptop. The chip at the top says "Your iPhone is in another app and still mirroring" while frames keep arriving.
4. Return to Safari. The **Background test** box in Connection details shows the verdict.

| Verdict | Meaning | What next |
|---|---|---|
| **Passed** | Safari keeps sharing in the background. | Browser-only mirroring works on your phone. |
| **Video stopped while Safari was in the background** | iOS pauses web screen sharing outside Safari. | Use capture card mode, or consider the native app option below. |
| **Stalled at times** | Frames slowed or paused. | Retry while scrolling continuously; if it repeats, note when it happens. |

### 3. Delay test (1 minute)

Keep Safari open on the iPhone and click **Measure delay** in Connection details (or tap **Measure delay** on the phone). The phone shows a black-and-white pattern for up to 20 seconds; the laptop reads the time encoded in it from the video and compares clocks.

Write down the median. On the same Wi-Fi, expect roughly 80 to 200 ms. Through the relay, a bit more.

### 4. Real-life checks (5 minutes)

- **Lock the phone** for 10 seconds, then unlock and open Safari. iOS normally stops screen sharing on lock; the laptop should say "Mirroring paused", and Start mirroring should bring it back.
- **Quality**: switch between Sharp, Smooth and Saver (on either device). Smooth should look more fluid in motion; Sharp keeps text crisp.
- **Warmth and battery**: mirror for 15 minutes in Smooth. Note how warm the phone gets and the battery drop.
- **Network change** (only with TURN set up): turn off Wi-Fi on the phone while mirroring. It should reconnect over cellular within about 10 seconds once you're back in Safari.
- **DRM**: open the TV app. Expect black video. That's normal.

### 5. Save the results

Click **Copy report** in Connection details and paste it somewhere. It includes the verdicts, delay, codec, path and an event log. It never includes the pairing secret.

### If the background test fails

Options, best first:

1. **Capture card mode** (`/wired`): USB-C to HDMI adapter, HDMI capture card, done. A plain USB cable from the iPhone to the laptop can't carry the screen. Fastest and most private, works offline.
2. **Native app**: iOS 27's ScreenCaptureKit lets an app keep capturing in the background. It would reuse this server, the laptop page and the encryption, only the phone side changes. It needs a Mac with Xcode and an Apple Developer account.

## Part 2: full checklist on real devices

Tick these off once, then again after any big change.

**Pairing and approval**
- [ ] QR scan opens Safari, the address bar shows `/s` with no `#…` after it
- [ ] Both screens show the same 6-digit code
- [ ] **Block** turns the phone away and shows a new QR code on the laptop
- [ ] **Remember this iPhone**, then **Stop**, then scan the new code: no prompt the second time
- [ ] Settings, Remembered iPhones, **Forget**: the prompt comes back
- [ ] A second iPhone scanning the same code is turned away
- [ ] Leave the laptop on the QR page for over 2 minutes: the code changes; scanning the old one says it expired

**Streaming**
- [ ] Turn the iPhone sideways in an app that rotates (Photos, YouTube). Note which of these the laptop shows:
  - a wide picture filling the screen (iOS turned it, or the laptop zoomed in on a shrunken band by itself), or
  - the picture lying on its side: press **R** (or Shift+R) and check it turns upright, and fills the width
- [ ] Turn the iPhone upright again: a zoomed picture zooms back out within a second or two; a turned one needs **Shift+R**
- [ ] Settings, **Fill the screen when the iPhone is sideways** off: no zooming
- [ ] Full screen (F, the **Full screen** button, or double-click anywhere on the picture), picture in picture
- [ ] Stop on the phone: laptop says paused; Start resumes
- [ ] Reload the laptop page while mirroring: it resumes without asking again
- [ ] Close the Safari tab on the phone, reopen it from the QR: tap Start, it resumes
- [ ] Try another laptop browser: Chrome, Edge, Firefox, Safari

**Networks**
- [ ] Home Wi-Fi: Connection details says Direct
- [ ] School or guest Wi-Fi with TURN set up: connects, says Relayed if needed
- [ ] Settings, **Always relay through Cloudflare**: Path says Relayed

**Capture card mode**
- [ ] Capture card is picked automatically (not the laptop webcam)
- [ ] Black bars are trimmed; the toggle shows the full picture
- [ ] Sound toggle plays the phone's audio through the laptop
- [ ] Works with Wi-Fi turned off (after one earlier visit, the page works offline)

**Class mode** (if set up)
- [ ] Students open the link or QR and see the phone within a few seconds
- [ ] Student names appear in the class panel; **Remove** disconnects one
- [ ] **Lock class** stops new students joining
- [ ] Leave the phone screen completely still for 60 seconds, then move it. Cloudflare drops a stream after 30 silent seconds; it should recover by itself when you open Safari on the phone. If it doesn't recover while you're in another app, avoid long still screens or keep something moving (a clock, a video)
- [ ] A student who opens a link with the end cut off sees an error, not video

## Part 3: automated tests

```bash
npm run test:unit   # Node only
npm run test:e2e    # starts local Cloudflare runtimes and real Chrome
```

The end-to-end run needs Google Chrome (or Playwright's Chromium) and the `playwright` package. It starts a stand-in for Cloudflare's TURN and SFU APIs and three local Worker runtimes with different settings.

What's covered:

- **Crypto**: handshake, matching codes, tampered and replayed messages rejected, wrong secret can't join, re-key timing
- **Server**: input validation, cross-site blocking, tokens, one phone per room, approval locking, block, expiry, ended-room reuse, size and rate limits, access code (and the lockout after 10 wrong codes, IPv6 neighbours included), IPv6 counted per /64, oversized bodies cut off with or without a declared size, TURN minting, filtering and revocation, class-mode authorization, class-mode relay requests limited per person, lock, size limit, removal, names, picture turning (teacher only, reaches every student)
- **Browsers**: full pairing and approval, live H.264 video, no SDP or IP candidates visible to the relay, quality presets, turning the picture (buttons, R and Shift+R, kept after a reload), zooming in when a sideways iPhone arrives with black bars and back out when it's upright, full screen from the F key, delay test (measures real latency through the whole pipeline), background test, second phone refused, stop and resume, laptop reload, phone reload, remembered device, disconnect, expired codes, blocking, tampered relay messages, capture card mode with black-bar trimming (and a clear message when only the laptop camera is found), class-mode frame encryption (and nothing visible with a wrong key), access code prompt, student page
- **Helpers**: delay-pattern decoding with noise, black-bar measurement, sideways-iPhone detection (and leaving upright videos alone), picture fitting at every rotation, network grouping for rate limits, removing invisible and direction-changing characters from names, TURN server filtering

What isn't, and can't be, without your devices and accounts:

- Real iOS Safari behaviour: background sharing, lock screen, heat, the system picker, and what iOS sends when the iPhone turns sideways
- Real Cloudflare TURN and SFU services (the tests use a local stand-in that checks every request the server makes)
- Class mode end to end through the real SFU
