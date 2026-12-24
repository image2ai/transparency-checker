// Pure functions: no DOM, no network. Shared by the page, the worker and the Node tests.

const LIMITS = {
  fileBytes: 25 * 1024 * 1024,
  side: 8192,
  pixels: 40000000,
  mainThreadPixels: 12000000,
  batchFiles: 20,
  batchPixels: 200000000,
  timeoutMs: 20000,
};

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };

function tag(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function fail(status, reason) {
  return { ok: false, status, reason };
}

// Reads the orientation tag (1 to 8) from a TIFF block. Anything unreadable counts as 1.
function readOrientation(bytes, start, end) {
  let at = start;
  if (end - at >= 6 && tag(bytes, at) === 'Exif') at += 6;
  if (end - at < 14) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset + at, end - at);
  const mark = view.getUint16(0);
  if (mark !== 0x4949 && mark !== 0x4d4d) return 1;
  const little = mark === 0x4949;
  if (view.getUint16(2, little) !== 42) return 1;
  const ifd = view.getUint32(4, little);
  if (ifd + 2 > view.byteLength) return 1;
  const count = view.getUint16(ifd, little);
  for (let i = 0; i < count; i += 1) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > view.byteLength) return 1;
    if (view.getUint16(entry, little) === 0x0112) {
      // The tag must hold exactly one 16-bit number.
      if (view.getUint16(entry + 2, little) !== 3 || view.getUint32(entry + 4, little) !== 1) return 1;
      const value = view.getUint16(entry + 8, little);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

function joinParts(bytes, ranges) {
  const total = ranges.reduce((sum, [a, b]) => sum + b - a, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const [a, b] of ranges) {
    out.set(bytes.subarray(a, b), at);
    at += b - a;
  }
  return out;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc(bytes, from, to) {
  let c = 0xffffffff;
  for (let i = from; i < to; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Rows the unpacked image data must have: [bytes per row, number of rows] for each pass.
// Each row starts with one filter byte.
function rowPlan(width, height, depth, color, interlaced) {
  const bits = depth * { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
  const pass = (w, h) => [1 + Math.ceil((w * bits) / 8), w > 0 && h > 0 ? h : 0];
  if (!interlaced) return [pass(width, height)];
  return [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    .map(([x, y, dx, dy]) => pass(Math.ceil((width - x) / dx), Math.ceil((height - y) / dy)))
    .filter(([, rows]) => rows > 0);
}

function parsePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let head = null;
  let orientation = 1;
  let hasPalette = false;
  let ended = false;
  let stripped = false;
  const packed = [];
  const keep = [[0, 8]];
  while (at < bytes.length) {
    if (at + 12 > bytes.length) return fail('corrupt', 'The file stops in the middle of a chunk.');
    const length = view.getUint32(at);
    const type = tag(bytes, at + 4);
    const next = at + 12 + length;
    const label = /^[A-Za-z]{4}$/.test(type) ? type : 'next';
    if (next > bytes.length) return fail('corrupt', `The ${label} chunk is longer than the file.`);
    // Every chunk is checked before anything in it is used, also the ones that only hold extra information.
    if (crc(bytes, at + 4, next - 4) !== view.getUint32(next - 4)) return fail('corrupt', `The ${label} chunk does not match its checksum.`);
    if (!head) {
      if (type !== 'IHDR' || length !== 13) return fail('corrupt', 'The PNG header is missing or has the wrong size.');
      head = { width: view.getUint32(at + 8), height: view.getUint32(at + 12), depth: bytes[at + 16], color: bytes[at + 17], interlace: bytes[at + 20] };
      if (!head.width || !head.height) return fail('corrupt', 'The PNG header gives a size of zero.');
      if (!(PNG_DEPTHS[head.color] || []).includes(head.depth)) return fail('corrupt', 'The PNG header has an invalid color type.');
      if (bytes[at + 18] || bytes[at + 19] || head.interlace > 1) return fail('corrupt', 'The PNG header has an invalid method.');
    }
    if (type === 'acTL') return fail('unsupported', 'Animated PNG files are not supported.');
    if (type === 'PLTE') hasPalette = true;
    if (type === 'IDAT') {
      packed.push([at + 8, next - 4]);
    }
    if (type === 'eXIf') {
      orientation = readOrientation(bytes, at + 8, at + 8 + length);
      stripped = true;
    } else {
      keep.push([at, next]);
    }
    at = next;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!head) return fail('corrupt', 'The PNG header is missing.');
  if (!packed.length) return fail('corrupt', 'The file has no image data.');
  if (head.color === 3 && !hasPalette) return fail('corrupt', 'The PNG has no color table.');
  if (!ended) return fail('corrupt', 'The file stops before the end marker.');
  return {
    ok: true, format: 'PNG', mime: 'image/png', width: head.width, height: head.height,
    depth: head.depth, orientation, packed,
    rowPlan: rowPlan(head.width, head.height, head.depth, head.color, head.interlace === 1),
    // The browser never sees the orientation tag, so it cannot rotate the image. We apply it once ourselves.
    clean: () => (stripped ? joinParts(bytes, keep) : bytes),
  };
}

function parseWebp(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd > bytes.length) return fail('corrupt', 'The file is shorter than its header says.');
  let at = 12;
  let size = null;
  let canvas = null;
  let orientation = 1;
  let stripped = false;
  const keep = [[0, 12]];
  while (at < riffEnd) {
    if (at + 8 > riffEnd) return fail('corrupt', 'The file stops in the middle of a chunk.');
    const type = tag(bytes, at);
    const length = view.getUint32(at + 4, true);
    const body = at + 8;
    const next = body + length + (length % 2);
    if (body + length > riffEnd) return fail('corrupt', 'A chunk is longer than the file.');
    if (type === 'ANIM' || type === 'ANMF') return fail('unsupported', 'Animated WebP files are not supported.');
    if (at === 12 && !['VP8X', 'VP8L', 'VP8 '].includes(type)) return fail('corrupt', 'The WebP does not start with an image header.');
    if (type === 'VP8X') {
      if (at !== 12) return fail('corrupt', 'The WebP header is in the wrong place.');
      if (length < 10) return fail('corrupt', 'The WebP header is too short.');
      if (bytes[body] & 2) return fail('unsupported', 'Animated WebP files are not supported.');
      const u24 = (p) => bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
      canvas = { width: u24(body + 4) + 1, height: u24(body + 7) + 1 };
    } else if (type === 'VP8L') {
      if (length < 5 || bytes[body] !== 0x2f) return fail('corrupt', 'The lossless WebP header is invalid.');
      const bits = view.getUint32(body + 1, true);
      size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (type === 'VP8 ') {
      if (length < 10 || bytes[body + 3] !== 0x9d || bytes[body + 4] !== 0x01 || bytes[body + 5] !== 0x2a) {
        return fail('corrupt', 'The lossy WebP header is invalid.');
      }
      size = { width: view.getUint16(body + 6, true) & 0x3fff, height: view.getUint16(body + 8, true) & 0x3fff };
    }
    if (type === 'EXIF') {
      orientation = readOrientation(bytes, body, body + length);
      stripped = true;
    } else {
      keep.push([at, Math.min(next, riffEnd)]);
    }
    at = next;
  }
  if (!size) return fail('corrupt', 'The file has no image data.');
  if (!size.width || !size.height) return fail('corrupt', 'The WebP header gives a size of zero.');
  if (canvas && (canvas.width !== size.width || canvas.height !== size.height)) {
    return fail('corrupt', 'The WebP headers give two different sizes.');
  }
  return {
    ok: true, format: 'WebP', mime: 'image/webp', width: size.width, height: size.height, depth: 8, orientation,
    clean: () => {
      if (!stripped) return bytes;
      const out = joinParts(bytes, keep);
      new DataView(out.buffer).setUint32(4, out.length - 8, true);
      if (canvas) out[20] &= ~8; // VP8X is always the first chunk, so its flags are at byte 20
      return out;
    },
  };
}

function parseImage(bytes) {
  if (bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return parsePng(bytes);
  if (bytes.length >= 12 && tag(bytes, 0) === 'RIFF' && tag(bytes, 8) === 'WEBP') return parseWebp(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return fail('unsupported', 'This is a JPEG file. JPEG has no transparency.');
  if (bytes.length >= 4 && tag(bytes, 0) === 'GIF8') return fail('unsupported', 'GIF files are not supported.');
  return fail('unsupported', 'This is not a PNG or WebP file.');
}

// Reads the size from the first 64 bytes, so big batches are planned without loading every file.
// Gives 0 when there is no usable size. Such a file is rejected later without decoding.
function peekPixels(b, maxPixels) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let size = null;
  if (b.length >= 24 && PNG_SIGNATURE.every((v, i) => b[i] === v) && tag(b, 12) === 'IHDR') {
    size = [view.getUint32(16), view.getUint32(20)];
    // An animated PNG says so in an acTL chunk before the image data. Look as far as these bytes go.
    for (let at = 33; at + 8 <= b.length && tag(b, at + 4) !== 'IDAT'; at += 12 + view.getUint32(at)) {
      if (tag(b, at + 4) === 'acTL') return 0;
    }
  } else if (b.length >= 25 && tag(b, 0) === 'RIFF' && tag(b, 8) === 'WEBP') {
    const kind = tag(b, 12);
    if (kind === 'VP8X' && b.length >= 30 && !(b[20] & 2)) {
      size = [(b[24] | (b[25] << 8) | (b[26] << 16)) + 1, (b[27] | (b[28] << 8) | (b[29] << 16)) + 1];
    } else if (kind === 'VP8L' && b[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      size = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    } else if (kind === 'VP8 ' && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      size = [view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff];
    }
  }
  // Images over the single limit are never decoded, so they do not use up the batch.
  return !size || checkSize(size[0], size[1], maxPixels) ? 0 : size[0] * size[1];
}

function checkSize(width, height, maxPixels) {
  if (width > LIMITS.side || height > LIMITS.side) return `Longest side is over ${LIMITS.side.toLocaleString('en-US')} pixels.`;
  if (width * height > maxPixels) return `Image is over ${(maxPixels / 1e6).toLocaleString('en-US')} million pixels.`;
  return '';
}

function newStats() {
  return { clear: 0, semi: 0, opaque: 0, min: 255, left: Infinity, top: Infinity, right: -1, bottom: -1 };
}

// Adds one strip of RGBA rows. y0 is the first row of the strip in the image.
function addStrip(stats, data, width, rows, y0) {
  let { clear, semi, min } = stats;
  for (let y = 0; y < rows; y += 1) {
    let first = -1;
    let last = -1;
    let p = y * width * 4 + 3;
    for (let x = 0; x < width; x += 1, p += 4) {
      const a = data[p];
      if (a === 0) {
        clear += 1;
      } else {
        if (a !== 255) semi += 1;
        if (first < 0) first = x;
        last = x;
      }
      if (a < min) min = a;
    }
    if (first >= 0) {
      if (first < stats.left) stats.left = first;
      if (last > stats.right) stats.right = last;
      if (y0 + y < stats.top) stats.top = y0 + y;
      stats.bottom = y0 + y;
    }
  }
  stats.clear = clear;
  stats.semi = semi;
  stats.min = min;
}

// Turns a stored point into the upright position for an EXIF orientation value.
function turnPoint(x, y, width, height, orientation) {
  switch (orientation) {
    case 2: return [width - 1 - x, y];
    case 3: return [width - 1 - x, height - 1 - y];
    case 4: return [x, height - 1 - y];
    case 5: return [y, x];
    case 6: return [height - 1 - y, x];
    case 7: return [height - 1 - y, width - 1 - x];
    case 8: return [y, width - 1 - x];
    default: return [x, y];
  }
}

function finishStats(stats, width, height, orientation) {
  const total = width * height;
  const turned = orientation >= 5;
  let bounds = null;
  if (stats.right >= 0) {
    const a = turnPoint(stats.left, stats.top, width, height, orientation);
    const b = turnPoint(stats.right, stats.bottom, width, height, orientation);
    const left = Math.min(a[0], b[0]);
    const top = Math.min(a[1], b[1]);
    bounds = { left, top, width: Math.abs(a[0] - b[0]) + 1, height: Math.abs(a[1] - b[1]) + 1 };
  }
  return {
    width: turned ? height : width,
    height: turned ? width : height,
    clear: stats.clear,
    semi: stats.semi,
    opaque: total - stats.clear - stats.semi,
    minAlpha: stats.min,
    transparent: stats.clear + stats.semi > 0,
    bounds,
  };
}

// ---- Hint 1: a checkerboard that may be painted into the pixels ----

const CHECKER = { size: 512, minSide: 64, spread: 14, minGap: 5, maxGap: 120, minCell: 4, maxCell: 100, hit: 0.62, weak: 0.42, minCover: 0.3 };

// Corners first, then the middle of each side: a painted background nearly always reaches the border.
function checkerWindows(width, height) {
  const w = Math.min(CHECKER.size, width);
  const h = Math.min(CHECKER.size, height);
  const xs = [0, Math.floor((width - w) / 2), width - w];
  const ys = [0, Math.floor((height - h) / 2), height - h];
  const seen = new Set();
  const out = [];
  for (const [i, j] of [[0, 0], [2, 0], [0, 2], [2, 2], [1, 0], [1, 2], [0, 1], [2, 1]]) {
    const key = `${xs[i]},${ys[j]}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ x: xs[i], y: ys[j], w, h });
    }
  }
  return out;
}

// Scores one window from 0 to 1. A true checkerboard flips after one cell in both directions
// and repeats after two, so stripes, gradients and plain backgrounds score low.
function scoreChecker(data, w, h) {
  const n = w * h;
  const light = new Int16Array(n);
  const hist = new Uint32Array(256);
  let neutral = 0;
  for (let i = 0, p = 0; i < n; i += 1, p += 4) {
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    if (data[p + 3] < 250 || Math.max(r, g, b) - Math.min(r, g, b) > CHECKER.spread) {
      light[i] = -1;
    } else {
      const v = Math.round((r * 299 + g * 587 + b * 114) / 1000);
      light[i] = v;
      hist[v] += 1;
      neutral += 1;
    }
  }
  if (neutral < n * CHECKER.minCover) return { score: 0, cell: 0 };
  // The two most common, clearly separate gray levels.
  const bin = (v) => {
    let s = 0;
    for (let k = Math.max(0, v - 3); k <= Math.min(255, v + 3); k += 1) s += hist[k];
    return s;
  };
  let one = 0;
  let best = -1;
  for (let v = 0; v < 256; v += 1) if (bin(v) > best) { best = bin(v); one = v; }
  // Several values can share the best window, so move to its average gray level.
  let weight = 0;
  for (let k = Math.max(0, one - 3); k <= Math.min(255, one + 3); k += 1) weight += k * hist[k];
  one = Math.round(weight / best);
  let two = -1;
  let second = 0;
  for (let v = 0; v < 256; v += 1) {
    const gap = Math.abs(v - one);
    if (gap >= CHECKER.minGap && gap <= CHECKER.maxGap) {
      let s = 0;
      for (let k = Math.max(0, v - 3); k <= Math.min(255, v + 3); k += 1) if (Math.abs(k - one) > gap / 2) s += hist[k];
      if (s > second) { second = s; two = v; }
    }
  }
  if (two < 0 || best + second < n * CHECKER.minCover || second < best * 0.25) return { score: 0, cell: 0 };
  const mid = (one + two) / 2;
  const reach = Math.max(4, Math.abs(one - two) * 0.75);
  const sign = new Int8Array(n);
  let used = 0;
  for (let i = 0; i < n; i += 1) {
    const v = light[i];
    if (v >= 0 && (Math.abs(v - one) <= reach || Math.abs(v - two) <= reach)) {
      sign[i] = v > mid ? 1 : -1;
      used += 1;
    }
  }
  const cover = used / n;
  const corr = (dx, dy) => {
    const step = Math.max(1, Math.floor(Math.sqrt(((w - dx) * (h - dy)) / 2500)));
    let sum = 0;
    let pairs = 0;
    for (let y = 0; y < h - dy; y += step) {
      for (let x = (y * 7) % step; x < w - dx; x += step) {
        const a = sign[y * w + x];
        const b = sign[(y + dy) * w + x + dx];
        if (a && b) { sum += a * b; pairs += 1; }
      }
    }
    return pairs < 200 ? 0 : sum / pairs;
  };
  let score = 0;
  let cell = 0;
  const top = Math.min(CHECKER.maxCell, Math.floor((Math.min(w, h) - 1) / 3));
  for (let c = CHECKER.minCell; c <= top; c += 1) {
    const ax = -corr(c, 0);
    if (ax <= score) continue;
    const ay = -corr(0, c);
    if (ay <= score) continue;
    const s = Math.min(ax, ay, corr(c, c), corr(2 * c, 0), corr(0, 2 * c));
    // Three or five cells apart looks like one cell apart, so a larger cell must be clearly better.
    if (s > (c - cell <= 2 ? score : score * 1.07)) { score = s; cell = c; }
  }
  return { score, cell, cover };
}

function judgeChecker(width, height, scores) {
  if (Math.min(width, height) < CHECKER.minSide) return { state: 'unsure', reason: 'The image is too small to judge.' };
  const hits = scores.filter((s) => s.score >= CHECKER.hit);
  const need = scores.length >= 4 ? 2 : 1;
  if (hits.length >= need) {
    const cells = hits.map((s) => s.cell).sort((a, b) => a - b);
    return { state: 'possible', cell: cells[Math.floor(cells.length / 2)] };
  }
  if (hits.length || scores.filter((s) => s.score >= CHECKER.weak).length >= need) {
    return { state: 'unsure', reason: 'There is a faint regular pattern, but not enough of it to judge.' };
  }
  return { state: 'none' };
}

// ---- Hint 2: a pale line left around a cutout ----

const EDGE = { alpha: 32, near: [1, 2], inner: [7, 14], lift: 28, pale: 165, spread: 40, minSamples: 60, share: 0.45, weak: 0.33 };

const EDGE_MARGIN = EDGE.inner[EDGE.inner.length - 1] + 1;

function newEdges() {
  return { samples: 0, pale: 0 };
}

function edgeSample(edges, data, at, step) {
  let near = 0;
  let nearMax = 0;
  let nearMin = 255;
  for (const k of EDGE.near) {
    const p = at + k * step;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    near += (r * 299 + g * 587 + b * 114) / 1000;
    nearMax = Math.max(nearMax, r, g, b);
    nearMin = Math.min(nearMin, r, g, b);
  }
  near /= EDGE.near.length;
  let drop = Infinity;
  for (const k of EDGE.inner) {
    const p = at + k * step;
    drop = Math.min(drop, near - (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000);
  }
  edges.samples += 1;
  if (drop >= EDGE.lift && near >= EDGE.pale && nearMax - nearMin <= EDGE.spread) edges.pale += 1;
}

// Walks some rows and columns of a strip. Each time the image goes from clear to visible,
// it compares the first visible pixels with the pixels further in.
// data holds extra rows above and below the strip (EDGE_MARGIN), so the result does not depend on
// where the strips are cut. Only edges that start in rows from..to-1 count. y0 is the image row of row 0.
function addEdges(edges, data, width, rows, every, from = 0, to = rows, y0 = 0) {
  const deep = EDGE.inner[EDGE.inner.length - 1];
  const walk = (start, step, count, firstRow = -1, dy = 0) => {
    let since = -1; // visible pixels since the last clear one; -1 means none seen yet
    for (let i = 0, p = start; i < count; i += 1, p += step) {
      if (data[p + 3] < EDGE.alpha) {
        since = 0;
      } else if (since >= 0) {
        since += 1;
        if (since === deep + 1) {
          const row = firstRow + (i - deep) * dy;
          if (!dy || (row >= from && row < to)) edgeSample(edges, data, p - deep * step, step);
        }
      }
    }
  };
  for (let y = from + ((every - ((y0 + from) % every)) % every); y < to; y += every) {
    walk(y * width * 4, 4, width);
    walk((y * width + width - 1) * 4, -4, width);
  }
  for (let x = 0; x < width; x += every) {
    walk(x * 4, width * 4, rows, 0, 1);
    walk(((rows - 1) * width + x) * 4, -width * 4, rows, rows - 1, -1);
  }
}

function judgeEdges(edges, transparent) {
  if (!transparent) return { state: 'none', reason: 'No transparent area, so there is no cutout edge.' };
  if (edges.samples < EDGE.minSamples) return { state: 'unsure', reason: 'There is too little cutout edge to judge.' };
  const share = edges.pale / edges.samples;
  if (share >= EDGE.share) return { state: 'possible', share };
  if (share >= EDGE.weak) return { state: 'unsure', share, reason: 'Parts of the edge are pale, but not enough to judge.' };
  return { state: 'none', share };
}

// ---- CSV ----

const STATUS_TEXT = {
  waiting: 'Waiting',
  working: 'Checking',
  done: 'Done',
  unsupported: 'Format not supported',
  corrupt: 'File is damaged',
  undecodable: 'Browser could not decode it',
  tooLarge: 'Over the limit for one image',
  overBatch: 'Over the limit for one batch',
  interrupted: 'Check was interrupted',
  notListed: 'Not checked (list is full)',
};

const HINT_TEXT = { possible: 'possible', none: 'not found', unsure: 'cannot tell' };

const CSV_COLUMNS = [
  'file', 'format', 'width', 'height', 'status',
  'transparent_pixels_8bit', 'semi_transparent_pixels_8bit', 'opaque_pixels_8bit',
  'transparency_detected_8bit', 'lowest_alpha_8bit',
  'visible_left', 'visible_top', 'visible_width', 'visible_height',
  'possible_checkerboard', 'possible_pale_edge',
];

function safeName(name) {
  // eslint-disable-next-line no-control-regex
  const text = String(name).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  // Without an image extension, a name such as 2026-12-23 or 00123 would turn into a date or a number.
  const plain = /\.(a?png|webp|jpe?g|gif|avif|bmp|svg|tiff?)$/i.test(text) && !/^[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(text);
  return plain ? text : `'${text}`;
}

function csvCell(value) {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n;\t]/.test(text) || /^'/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// unlisted holds the names of files that did not fit in the list. unnamed is how many more there were.
function toCsv(items, unlisted = [], unnamed = 0) {
  const rows = [CSV_COLUMNS];
  for (const item of [...items, ...unlisted.map((name) => ({ name, status: 'notListed' }))]) {
    const r = item.status === 'done' ? item.result : null;
    const b = r && r.bounds;
    rows.push([
      safeName(item.name), item.format, item.width, item.height, item.unverified ? 'Done (file not verified)' : STATUS_TEXT[item.status],
      ...(r
        ? [r.clear, r.semi, r.opaque, r.clear + r.semi > 0 ? 'yes' : 'no', r.minAlpha,
          b ? b.left : 'none', b ? b.top : 'none', b ? b.width : 'none', b ? b.height : 'none',
          HINT_TEXT[r.checker.state], HINT_TEXT[r.edge.state]]
        : Array(11).fill('')),
    ]);
  }
  if (unnamed) rows.push([`More files: ${unnamed}`, '', '', '', STATUS_TEXT.notListed, ...Array(11).fill('')]);
  return `\ufeff${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

// Decides which files fit in the batch, in the order they were added.
function planBatch(sizes, limits = LIMITS) {
  let pixels = 0;
  return sizes.map((size, i) => {
    if (i >= limits.batchFiles) return false;
    if (!size) return true;
    if (pixels + size > limits.batchPixels) return false;
    pixels += size;
    return true;
  });
}
