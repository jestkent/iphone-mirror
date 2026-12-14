# Security and privacy

What Mirror protects, how, and what it doesn't. No third party has audited this code.

## What matters most

1. **Your screen's contents.** Messages, photos, anything on the phone.
2. **Who gets to put a picture on your laptop.** In a classroom, a stranger's phone on the projector is a real risk.
3. **Your Cloudflare account and quota.** Others shouldn't be able to use your deployment as their own.

## Who might try

| Who | Example |
|---|---|
| Someone on the same Wi-Fi | A shared school or café network |
| The relay server | Your Worker, or anyone who could read Cloudflare's traffic |
| Someone who sees the QR code | A student photographing the projector |
| Another website | A page trying to drive the API from a visitor's browser |
| A stranger who finds your address | Wants free mirroring on your account |
| Someone with a class link | In class mode, a link passed beyond the class |

## How each is handled

### The video is end-to-end encrypted

WebRTC always encrypts media (DTLS-SRTP). The risk with any WebRTC app is the signaling server swapping in its own certificate to sit in the middle. Here, the offer and answer that carry each side's certificate fingerprint travel inside a channel sealed with keys only the QR code holder has (below). Without the QR secret, nobody can substitute a fingerprint, so the video is encrypted to the paired device and nobody else, including the relay and Cloudflare.

When the TURN relay is used, it forwards packets that are still DTLS-encrypted end to end. Cloudflare's documentation states it cannot access the media.

### The pairing secret never reaches a server

- The laptop creates a random 128-bit secret K and puts it after the `#` in the QR link. Browsers never send that part to servers.
- The phone removes it from the address bar and history as soon as the page loads (the screen is about to be mirrored, and URLs get shared by accident).
- It's kept in the tab's session storage so the session survives iOS reloading the tab, and deleted when the session ends or after 12 hours.

### Signaling is sealed and fresh

- Keys come from K with HKDF-SHA-256: the room ID (one-way, so the server can't get K back), a handshake key, a key for the match code and a separate key for class-mode video.
- Each handshake mixes in fresh random values from both sides, so every session gets a new AES-256-GCM key, and messages from an old session don't decrypt.
- Every message carries a sequence number inside the encryption, so replayed or reordered messages are dropped.
- The server sees: the room ID, when messages pass and how big they are. Not the offer, answer, network candidates or anything else inside.

The automated tests check this from the network side: no SDP, fingerprint or ICE candidate ever crosses the relay in readable form, and corrupted messages are rejected.

### You decide who mirrors

- Every new iPhone needs **Allow** on the laptop, with a 6-digit code shown on both screens. If the laptop asks while your phone shows nothing (or a different code), someone else scanned your code: choose **Block**. That ends the session and makes a new code.
- One phone per session. Once allowed, the session is locked to that phone; others are turned away.
- Codes change every 2 minutes while unused, unused codes expire on the server after 150 seconds, and ended sessions can never be reopened (their IDs are kept for 48 hours to block reuse).
- **Remember this iPhone** uses a signing key created inside the phone's browser that can't be exported. The phone signs each session's fresh values; the laptop keeps the key's fingerprint and allows it next time without asking. Settings lists remembered phones and can forget them.

### The web pages are locked down

- Strict Content Security Policy: only this site's own scripts, no inline code, no third-party anything (fonts and the QR library are bundled), and the pages can't be framed by other sites.
- Also: `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `Permissions-Policy` limiting camera, microphone and screen capture to this site, and HSTS.
- The API and WebSockets refuse requests from other sites' pages.
- Input limits: request and message size (bodies are cut off as soon as they pass the limit, never read whole), message rate per connection, new sessions per network, class-mode video relay requests per person, student count.
- Optional **access code**: without it, nobody can start a session on your deployment. It's compared in constant time, and after 10 wrong codes in 15 minutes a network is turned away for the rest of that window, right code or not, so it can't be guessed by trying many.
- Limits count per network: an IPv4 address, or a whole IPv6 /64 (one connection gets a /64, so counting single IPv6 addresses would be easy to dodge). The counts are kept in storage, so they don't reset when the counter goes idle.

### TURN credentials are short-lived

A room only gets relay credentials once a phone joins. They expire with the session and are revoked when it ends.

### Class mode

The SFU relays one stream to many students, and a normal SFU can see the video. Here, each encoded frame is encrypted on the phone with AES-GCM (a key derived from K, separate from the pairing secret) and decrypted in each student's browser, so the SFU only forwards ciphertext. A wrong key shows nothing; the tests check this.

Student links contain the room ID and the video key after the `#`. **Anyone with the link can watch while the class is open**, so treat it like a meeting link: lock the class once everyone's in, remove anyone unexpected, and end the session when done.

### The code can be public

Nothing here depends on the code being secret: the protection comes from secrets that are never in the code (each session's QR secret and tokens, your access code, your Cloudflare keys). If your copy is on a public GitHub repository:

- **Keep secrets out of it.** `.dev.vars.example` must stay blank; real values go in Cloudflare's dashboard. If a secret ever lands in the repository, **change it in Cloudflare**. Deleting it from the file isn't enough, because GitHub keeps every old version.
- **Only you can change what runs.** Cloudflare deploys what's pushed to your repository, and only you can push. Don't merge pull requests from people you don't know.
- **Keep preview addresses and preview builds off** unless you need them (Settings > Domains & Routes, and Settings > Build > Branch control). A preview address keeps an old version running, with whatever secrets it was deployed with. `wrangler.jsonc` turns preview addresses off.
- **Turn on two-factor authentication** for both GitHub and Cloudflare: either account can change the code that runs.

### Privacy

No accounts, cookies, analytics or recordings. Nothing is stored about your screen. Cloudflare's request logs (on by default for debugging, see DEPLOY.md) record request paths, which include room IDs and short-lived tokens, never video or the pairing secret.

## What Mirror can't protect against

- **A compromised laptop or phone.** Malware, or a malicious browser extension on the laptop, can see whatever the page shows.
- **Notifications.** They're part of the screen, so they're mirrored. Turn on Do Not Disturb.
- **Someone who sees your QR code and gets you to click Allow.** The prompt and match code are the defence; read them.
- **Network metadata.** The relay sees both devices' IP addresses and traffic timing. On a direct connection the phone and laptop also see each other's IP addresses; **Always relay through Cloudflare** in Settings hides them from each other.
- **Your Cloudflare account.** The pages are served by your Worker on each visit; someone who takes over your Cloudflare account could change them. Turn on two-factor authentication for Cloudflare.
- **The access code** is shared and stored on each trusted laptop. Anyone who has it can start sessions (using your quota), but can't see anyone's screen.
- **Class mode details.** The first few bytes of each video frame stay readable so the relay can route them (frame type and size, no picture content), and the SFU sees packet sizes and timing.
- **Denial of service.** Whoever runs the relay can drop messages, and a Cloudflare outage stops wireless pairing. Capture card mode needs no network at all.
