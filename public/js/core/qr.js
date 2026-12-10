import qrcode from '../lib/qrcode.mjs';

// Draws a QR code with whole-pixel modules so it stays crisp and scannable.
export function drawQr(canvas, text, { size = 300, dark = '#171a26', light = '#ffffff', quiet = 2, level = 'M' } = {}) {
  const qr = qrcode(0, level);
  qr.addData(text, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const total = n + quiet * 2;
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const px = Math.max(1, Math.floor((size * dpr) / total));
  const dim = px * total;
  canvas.width = dim;
  canvas.height = dim;
  canvas.style.width = `${dim / dpr}px`;
  canvas.style.height = `${dim / dpr}px`;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = light;
  ctx.fillRect(0, 0, dim, dim);
  ctx.fillStyle = dark;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * px, (r + quiet) * px, px, px);
    }
  }
  return n;
}
