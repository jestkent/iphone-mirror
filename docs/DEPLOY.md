# Deploy Mirror to Cloudflare

About 15 minutes. Everything here fits in Cloudflare's free Workers plan for personal use.

## Option A: browser only (good for school laptops)

No installs. You need free GitHub and Cloudflare accounts.

1. On github.com, click **New repository**. Name it `iphone-mirror`, choose **Public**, and click **Create repository**. (Public is fine: there are no passwords in the code.)
2. On the new repository's page, click **uploading an existing file**. Unzip the project, open the folder that contains `package.json`, select everything inside it, and drag it onto the page. Click **Commit changes**.
3. Open `https://deploy.workers.cloudflare.com/?url=https://github.com/YOUR-NAME/iphone-mirror` (put your GitHub name in).
4. Sign in to Cloudflare and connect GitHub when asked. On the setup page, type an access code in **ACCESS_CODE**, then click **Deploy**. Cloudflare copies the project into your GitHub, builds it and deploys it.
5. When it finishes, open the Worker and copy its address (`https://….workers.dev`).

To add secrets later (TURN relay, class mode, a new access code): Cloudflare dashboard, **Workers & Pages**, your worker, **Settings**, **Variables and Secrets**, **Add**, type **Secret**, then click **Deploy** when the dashboard offers it. The names are in sections 4 and 5 below. Secrets stay in place when the code is rebuilt from GitHub.

## Option B: from a terminal

## What you need

- A free Cloudflare account: <https://dash.cloudflare.com/sign-up>
- A computer with Node.js 20 or newer (the LTS download from <https://nodejs.org>). Windows, macOS or Linux all work. You only need it to deploy; after that, any laptop just opens a web page.
- An iPhone on iOS 27 or later, using Safari.

## 1. Install and log in

Unzip the project, open a terminal in that folder (on Windows: right-click the folder, then Open in Terminal), and run:

```bash
npm install
npx wrangler login
```

A browser window opens. Log in to Cloudflare and allow access.

## 2. Deploy

```bash
npx wrangler deploy
```

The first time, Cloudflare may ask you to pick a workers.dev subdomain. When it finishes, it prints your address, like:

```
https://iphone-mirror.yourname.workers.dev
```

Open it on your laptop. You should see the QR code.

## 3. Set an access code (strongly recommended)

Without one, anyone who finds your address can use your mirror as their own, which spends your free quota. They still can't see your screen.

```bash
npx wrangler secret put ACCESS_CODE
```

Type a code when asked. Each laptop asks for it once and remembers it. Phones and students never need it.

To change it later, run the same command again. To remove it: `npx wrangler secret delete ACCESS_CODE`.

## 4. Add the TURN relay (recommended for school and work networks)

Most home networks connect phone and laptop directly. Some networks (school Wi-Fi, guest networks, corporate firewalls) block that. A TURN relay forwards the already-encrypted video when needed. It can't decrypt it.

1. In the Cloudflare dashboard, open **Realtime**, then **TURN Server**, and create a TURN key.
2. Copy the key's ID (the dashboard may call it the Token ID) and its API token. The token is shown only once.
3. Save them as secrets:

```bash
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

Cost: the first 1,000 GB each month are free, then $0.05 per GB. An hour of mirroring through the relay is roughly 1 to 4 GB, and the relay is only used when a direct connection fails.

Prefer the command line? Create the key with the API instead (needs an API token with Realtime permissions):

```bash
curl -X POST "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/calls/turn_keys" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name": "mirror"}'
```

`result.uid` is TURN_KEY_ID and `result.secret` is TURN_KEY_API_TOKEN.

## 5. Class mode (optional, beta)

Class mode sends one phone screen to many students through Cloudflare's SFU (a media relay). Each video frame is encrypted on the phone and decrypted in each student's browser, so the SFU only forwards scrambled frames.

1. In the dashboard, open **Realtime**, then **Serverless SFU**, and create an app.
2. Save its App ID and App Secret:

```bash
npx wrangler secret put SFU_APP_ID
npx wrangler secret put SFU_APP_TOKEN    # paste the App Secret
```

3. Set up TURN too (step 4). It's free when used with the SFU and helps students on locked-down networks.

A **Class** tab appears on the laptop page. Pair your phone as usual, start mirroring, then open the class panel to show students a QR code or copy their link into your class page.

Class mode uses VP8 (software encoding on the iPhone), capped at about 1600 pixels, 30 fps and 2.5 Mbps to keep the phone cool. Test it before relying on it in a lesson: see "Class mode" in [TESTING.md](TESTING.md).

Cost: every student's copy of the stream counts toward the SFU's 1,000 GB free monthly allowance, at up to about 1 GB per student per hour. A class of 30 watching for an hour uses up to about 30 GB, so the free allowance covers roughly 30 such class-hours a month. After that it's $0.05 per GB.

## 6. Try it

1. On the laptop, open your address.
2. On the iPhone, open Camera and point it at the QR code. Tap the link.
3. Check that both screens show the same 6-digit code, then click **Allow** on the laptop. Tick **Remember this iPhone** to skip this step next time.
4. On the iPhone, tap **Start mirroring** and choose your whole screen.

Then run the iPhone test in [TESTING.md](TESTING.md).

## Updating

After changing files, run `npx wrangler deploy` again. If you changed anything in `public/`, also bump `VERSION` at the top of `public/sw.js` so installed copies refresh their offline cache.

## Settings you can change

In `wrangler.jsonc`, under `vars`:

| Setting | Default | What it does |
|---|---|---|
| `PAIRING_TTL_SECONDS` | 150 | How long an unused code stays valid on the server |
| `MAX_SESSION_HOURS` | 12 | Hard limit on one session |
| `MAX_STUDENTS` | 60 | Class mode viewer limit |
| `ROOMS_PER_10_MIN_PER_IP` | 60 | New codes allowed per network address per 10 minutes |

Logs: `"observability": { "enabled": true }` keeps Cloudflare's request logs for debugging. They include room IDs and short-lived session tokens, never video or the pairing secret. Set it to `false` if you'd rather keep no logs.

## Custom domain (optional)

If your domain is on Cloudflare, add a route in the dashboard: Workers & Pages, your worker, Settings, Domains & Routes. The app works on any HTTPS address.

## Troubleshooting

| What you see | What to do |
|---|---|
| Phone says "This iPhone can't share its screen from the browser" | Update to iOS 27 or later and open the link in Safari, not another app's built-in browser. |
| Stuck on "Connecting video" | The network is blocking direct connections. Set up TURN (step 4). Check Connection details on the laptop: Path should say Direct or Relayed. |
| Laptop says "Access code needed" | Enter the code from step 3. Settings has a Forget button if you mistype it. |
| "Too many new codes from this network" | Rate limit. Wait a few minutes or raise `ROOMS_PER_10_MIN_PER_IP`. |
| Black screen for some apps | Netflix, Disney+ and the TV app block screen capture (DRM). |
| Notifications appear on the laptop | Turn on Do Not Disturb before mirroring. |
| QR shows a localhost address | You opened the local dev server. Use your deployed address. |
| Mirroring stops when the phone locks | iOS stops screen sharing on lock. Unlock, open Safari, tap Start mirroring. |

## Local development

```bash
npm run dev     # http://127.0.0.1:8787
```

Phones only allow screen sharing on HTTPS pages, so to test with your iPhone use the deployed address, or expose the dev server through an HTTPS tunnel such as `cloudflared tunnel --url http://localhost:8787`.

Local secrets go in a `.dev.vars` file (see `.dev.vars.example`). Never commit it.
