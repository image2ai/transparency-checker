// Decodes one image and measures it. Runs in the worker, or on the page if workers are missing.

const PREVIEW_SIDE = 720;

function makeCanvas(width, height) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function readContext(width, height) {
  const context = makeCanvas(width, height).getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  if (!context) throw new Error('no canvas');
  context.globalCompositeOperation = 'copy';
  return context;
}

// Some privacy modes change canvas data a little. Then exact counts are not possible.
function canvasIsExact() {
  const context = readContext(256, 64);
  const image = context.createImageData(256, 64);
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = (i / 4) % 256;
    data.set([200, 100, 50, i < data.length / 2 ? alpha : 255], i);
  }
  context.putImageData(image, 0, 0);
  const back = context.getImageData(0, 0, 256, 64).data;
  // Colors of partly clear pixels may be rounded, so only their alpha has to match.
  return back.every((value, i) => (i % 4 < 3 && data[i | 3] !== 255) || value === data[i]);
}

function drawPreview(bitmap, width, height, orientation) {
  const turned = orientation >= 5;
  const scale = Math.min(1, PREVIEW_SIDE / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = makeCanvas(turned ? h : w, turned ? w : h);
  const context = canvas.getContext('2d');
  const turn = {
    2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h], 5: [0, 1, 1, 0, 0, 0],
    6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w],
  }[orientation];
  if (turn) context.setTransform(...turn);
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, w, h);
  return canvas.transferToImageBitmap ? canvas.transferToImageBitmap() : canvas;
}

// Some browsers show a damaged PNG as empty or half empty instead of failing. So we unpack the
// data once ourselves and check its length and the filter byte of each row (0 to 4).
// The unpacker also checks the checksum at the end.
async function pngDataIsWhole(bytes, head) {
  let unpacker;
  try {
    unpacker = new DecompressionStream('deflate');
  } catch {
    return false;
  }
  const writer = unpacker.writable.getWriter();
  const feed = (async () => {
    for (const [from, to] of head.packed) {
      for (let at = from; at < to; at += 262144) await writer.write(bytes.subarray(at, Math.min(to, at + 262144)));
    }
    await writer.close();
  })();
  feed.catch(() => {});
  const reader = unpacker.readable.getReader();
  const total = head.rowPlan.reduce((sum, [bytesPerRow, rows]) => sum + bytesPerRow * rows, 0);
  let length = 0;
  let pass = 0;
  let row = 0;
  let nextFilter = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      const end = length + part.value.length;
      let bad = end > total;
      while (!bad && nextFilter < end && pass < head.rowPlan.length) {
        bad = part.value[nextFilter - length] > 4;
        nextFilter += head.rowPlan[pass][0];
        row += 1;
        if (row === head.rowPlan[pass][1]) {
          pass += 1;
          row = 0;
        }
      }
      if (bad) {
        reader.cancel().catch(() => {});
        return false;
      }
      length = end;
    }
    await feed;
  } catch {
    return false;
  }
  return length === total;
}

// Two small WebP files that are cut off inside. A browser that opens one of them
// does not tell us about damage, so its WebP results are marked as not verified.
const DAMAGED_WEBP = ['UklGRsgAAABXRUJQVlA4TLwAAAAvB8ABEP/hRgAAQjkbGzKnGu2a+by+4s09wLZt9w03EQAgEe7uOmkOjo0CtCMJGXSW2Xl3ObcBAJBNbNt4wmcnF+QDdmon2yYcCwAIVNm23R0adQHbOIX3JrvJdmOjOTbWtw/g/0I8w8IsvMEc6LH3/9zIf9qy3X08Fh9iUWmaGH7x0Oc54Btf4dP6VJqrn59dgC3fsRhAnNfb2rYqAGFFx+7KrxF/6L2vDymMvtlKC6Kz8uGySDl+vGzXTQ==', 'UklGRlgAAABXRUJQVlA4IEwAAABwAwCdASoQABAABUB8JbACdH8I//bf9kbf90vjPHA/kAk42SAA+xhzGV993M7PytUytIYW5/IlM3B6fj10SCHNvX5AaNGxZb2OYLcf'];
let webpCheck = null;
function browserReportsBadWebp() {
  webpCheck ||= Promise.all(DAMAGED_WEBP.map(async (text) => {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    try {
      (await createImageBitmap(new Blob([bytes], { type: 'image/webp' }))).close();
      return false;
    } catch {
      return true;
    }
  })).then((all) => all.every(Boolean));
  return webpCheck;
}

function hasClearRow(data, width, from, to) {
  for (let p = from * width * 4 + 3; p < to * width * 4; p += 4) if (data[p] < EDGE.alpha) return true;
  return false;
}

async function checkImage(file, maxPixels) {
  if (file.size > LIMITS.fileBytes) return { status: 'tooLarge', reason: 'File is over 25 MB.' };
  let bytes = new Uint8Array(await file.arrayBuffer());
  const head = parseImage(bytes);
  if (!head.ok) return { status: head.status, reason: head.reason };
  const { format, width, height, depth, orientation } = head;
  const turned = orientation >= 5;
  const base = { format, width: turned ? height : width, height: turned ? width : height, depth };
  const over = checkSize(width, height, maxPixels);
  if (over) return { ...base, status: 'tooLarge', reason: over };
  if (!canvasIsExact()) {
    return { ...base, status: 'undecodable', reason: 'This browser changes canvas data for privacy, so exact counts are not possible here.' };
  }

  const broken = { ...base, status: 'undecodable', reason: 'The file looks complete, but the image data inside cannot be read.' };
  if (format === 'PNG' && typeof DecompressionStream === 'undefined') {
    return { ...base, status: 'undecodable', reason: 'This browser cannot unpack PNG data. Please use a newer browser.' };
  }
  if (format === 'PNG' && !(await pngDataIsWhole(bytes, head))) return broken;
  let bitmap;
  try {
    const blob = new Blob([head.clean()], { type: head.mime });
    bytes = null;
    bitmap = await createImageBitmap(blob);
  } catch {
    return broken;
  }
  try {
    if (bitmap.width !== width || bitmap.height !== height) {
      return { ...base, status: 'undecodable', reason: 'The browser gave the image a different size from its header.' };
    }
    const rows = Math.min(height, Math.max(64, Math.floor(1500000 / width)));
    const context = readContext(width, Math.min(height, rows + 2 * EDGE_MARGIN));
    const stats = newStats();
    const edges = newEdges();
    const every = Math.max(1, Math.floor(Math.max(width, height) / 700));
    for (let y = 0; y < height; y += rows) {
      const count = Math.min(rows, height - y);
      const top = Math.max(0, y - EDGE_MARGIN);
      const all = Math.min(height, y + count + EDGE_MARGIN) - top;
      const from = y - top;
      context.drawImage(bitmap, 0, -top);
      const { data } = context.getImageData(0, 0, width, all);
      const before = stats.clear + stats.semi;
      addStrip(stats, data.subarray(from * width * 4, (from + count) * width * 4), width, count, y);
      if (stats.clear + stats.semi > before || hasClearRow(data, width, 0, from) || hasClearRow(data, width, from + count, all)) {
        addEdges(edges, data, width, all, every, from, from + count, top);
      }
    }
    const result = finishStats(stats, width, height, orientation);

    const windows = checkerWindows(width, height);
    const small = readContext(windows[0].w, windows[0].h);
    const scores = windows.map(({ x, y, w, h }) => {
      small.drawImage(bitmap, -x, -y);
      return scoreChecker(small.getImageData(0, 0, w, h).data, w, h);
    });
    result.checker = judgeChecker(width, height, scores);
    result.edge = judgeEdges(edges, result.transparent);
    const unverified = format === 'WebP' && !(await browserReportsBadWebp());
    let preview = null;
    try {
      preview = drawPreview(bitmap, width, height, orientation);
    } catch { /* the counts are still right, so the page only says that there is no preview */ }
    return { ...base, status: 'done', unverified, result, preview };
  } finally {
    bitmap.close();
  }
}

// Used only inside the worker.
function serveWorker() {
  self.onmessage = async ({ data }) => {
    let reply;
    try {
      reply = await checkImage(data.file, data.maxPixels);
    } catch {
      reply = { status: 'interrupted', reason: 'The browser stopped this check, probably for lack of memory.' };
    }
    self.postMessage({ id: data.id, reply }, reply.preview ? [reply.preview] : []);
  };
  let ready = false;
  try {
    ready = typeof createImageBitmap === 'function' && typeof DecompressionStream === 'function' && Boolean(readContext(1, 1));
  } catch { /* no canvas in workers: the page takes over */ }
  self.postMessage({ ready });
}
