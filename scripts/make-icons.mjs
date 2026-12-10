// Regenerates the PNG app icons from public/icons/icon.svg.
// Usage: node scripts/make-icons.mjs   (needs the `sharp` package)
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let sharp;
try { sharp = require('sharp'); } catch { sharp = require('/opt/npm-tools/node_modules/sharp'); }

const svg = await readFile(new URL('../public/icons/icon.svg', import.meta.url));

async function png(size, out, pad = 0) {
  const inner = Math.round(size * (1 - pad * 2));
  const icon = await sharp(svg, { density: 384 }).resize(inner, inner).png().toBuffer();
  const img = await sharp({ create: { width: size, height: size, channels: 4, background: '#171A26' } })
    .composite([{ input: icon, gravity: 'center' }])
    .png()
    .toBuffer();
  await writeFile(new URL(`../public/icons/${out}`, import.meta.url), img);
}

await png(192, 'icon-192.png');
await png(512, 'icon-512.png');
await png(512, 'maskable-512.png', 0.1);
await png(180, 'apple-touch-icon.png');
console.log('icons written');
