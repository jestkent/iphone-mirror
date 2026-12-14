// Black-bar detection for capture card mode.
//
// iPhones send a 16:9 picture with black bars around the phone image.
// Measure the bars from the edges inward and trim them symmetrically, so a
// dark app near one edge never gets cut off. `data` is RGBA pixels.
export function measureBars(data, w, h, threshold = 26) {
  const colMax = new Uint8Array(w);
  const rowMax = new Uint8Array(h);
  let any = false;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const l = (299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2]) / 1000;
      if (l > colMax[x]) colMax[x] = l;
      if (l > rowMax[y]) rowMax[y] = l;
      if (l > threshold) any = true;
    }
  }
  if (!any) return null;
  const lead = (arr) => {
    let n = 0;
    while (n < arr.length && arr[n] <= threshold) n++;
    return n;
  };
  const trail = (arr) => {
    let n = 0;
    while (n < arr.length && arr[arr.length - 1 - n] <= threshold) n++;
    return n;
  };
  const side = Math.min(lead(colMax), trail(colMax));
  const top = Math.min(lead(rowMax), trail(rowMax));
  return { x: side, y: top, w: w - 2 * side, h: h - 2 * top };
}
