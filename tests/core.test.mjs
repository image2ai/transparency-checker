import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import vm from 'node:vm';
import { isSite } from '../src/site.mjs';

const at= (name) => new URL(name, import.meta.url);
const names = ['LIMITS', 'parseImage', 'checkSize', 'planBatch', 'toCsv', 'safeName', 'turnPoint', 'scoreChecker', 'CSV_COLUMNS', 'newStats', 'addStrip', 'finishStats', 'readOrientation', 'peekPixels', 'newEdges', 'addEdges', 'EDGE_MARGIN'];
const core = vm.runInNewContext(`${readFileSync(at('../src/core.js'), 'utf8')}\n({${names.join(',')}})`, { Uint8Array, DataView, Uint8ClampedArray });
const plain = (value) => JSON.parse(JSON.stringify(value));

// A 3 x 2 PNG with extra chunks between the header and the image data.
function chunk(type, body, damage = 0) {
  const out = Buffer.concat([Buffer.alloc(4), Buffer.from(type, 'latin1'), Buffer.from(body), Buffer.alloc(4)]);
  out.writeUInt32BE(body.length, 0);
  out.writeUInt32BE((crc32(out.subarray(4, -4)) ^ damage) >>> 0, out.length - 4);
  return out;
}
const pngWith = (...extra) => new Uint8Array(Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', [0, 0, 0, 3, 0, 0, 0, 2, 8, 6, 0, 0, 0]),
  ...extra, chunk('IDAT', deflateSync(Buffer.alloc(26))), chunk('IEND', []),
]));
const TURN_6 = [0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0];

test('PNG: a wrong checksum in any chunk makes the file damaged', () => {
  assert.equal(core.parseImage(pngWith()).ok, true);
  for (const [type, body] of [['eXIf', TURN_6], ['iCCP', [120, 0, 0, 1]], ['tEXt', [65, 0, 66]], ['gAMA', [0, 0, 177, 143]], ['acTL', [0, 0, 0, 2, 0, 0, 0, 0]]]) {
    const good = core.parseImage(pngWith(chunk(type, body)));
    assert.equal(good.ok || good.status === 'unsupported', true, type);
    const bad = core.parseImage(pngWith(chunk(type, body, 1)));
    assert.deepEqual(plain(bad), { ok: false, status: 'corrupt', reason: `The ${type} chunk does not match its checksum.` });
  }
});

test('PNG: the rotation tag counts only with a correct checksum', () => {
  assert.equal(core.parseImage(pngWith()).orientation, 1);
  assert.equal(core.parseImage(pngWith(chunk('eXIf', TURN_6))).orientation, 6);
  const changed = pngWith(chunk('eXIf', TURN_6));
  changed[33 + 8 + 19] = 3; // another valid rotation, but the checksum is still the old one
  assert.equal(core.parseImage(changed).status, 'corrupt');
});

test('peek: files that will be rejected take no pixels from the batch', () => {
  const peek = (bytes) => core.peekPixels(bytes.slice(0, 64), 4e7);
  const acTL = chunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]);
  const gAMA = chunk('gAMA', [0, 0, 177, 143]);
  assert.deepEqual([peek(pngWith()), peek(pngWith(gAMA)), peek(pngWith(acTL)), peek(pngWith(gAMA, acTL))], [6, 6, 0, 0]);
  const webp = (kind, body) => new Uint8Array(Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), Buffer.from(kind), Buffer.from([20, 0, 0, 0]), Buffer.from(body), Buffer.alloc(20)]));
  const lossless = [0x2f, 2, 0x40, 0, 0]; // 3 x 2
  const lossy = [0, 0, 0, 0x9d, 1, 0x2a, 3, 0, 2, 0];
  assert.deepEqual([peek(webp('VP8L', lossless)), peek(webp('VP8 ', lossy))], [6, 6]);
  assert.equal(peek(webp('VP8L', [0x2e, ...lossless.slice(1)])), 0);
  for (const i of [3, 4, 5]) assert.equal(peek(webp('VP8 ', lossy.map((v, k) => (k === i ? v ^ 1 : v)))), 0, `byte ${i}`);
});

test('build: only a plain https address with a real host name is accepted', () => {
  for (const good of ['https://transparency-checker.pages.dev/', 'https://a.co/', 'https://xn--bcher-kva.example/', `https://${'a'.repeat(63)}.dev/`]) assert.equal(isSite(good), true, good);
  for (const bad of ['', 'name.example', 'http://name.example/', 'https://name.example', 'https://name.example/x', 'https://name.example/?', 'https://name.example/#', 'https://name.example:444/',
    'https://name.example:443/', `https://me${'@'}name.example/`, 'https://localhost/', 'https://./', 'https://../', 'https://a..dev/', 'https://.a.dev/', 'https://a.dev./', 'https://-a.dev/', 'https://a-.dev/',
    'https://a_b.dev/', 'https://Name.example/', 'https://1.2.3.4/', 'https://a.d3v/', `https://${'a'.repeat(64)}.dev/`, 'https://a.dev/"><script>', 'https://name.e/']) assert.equal(isSite(bad), false, bad);
  // A host name is at most 253 characters long, whatever its labels are.
  const long = (last) => `https://${[63, 63, 63, last].map((n) => 'a'.repeat(n)).join('.')}.dev/`;
  assert.equal(long(57).length, 'https://'.length + 253 + 1);
  assert.equal(isSite(long(57)), true);
  assert.equal(isSite(long(58)), false);
});

test('CSV: files that did not fit in the list get a row too', () => {
  const lines = core.toCsv([{ name: 'a.png', status: 'overBatch' }], ['b.png', '=1+1.png', '2026-12-23'], 7).trim().split('\r\n');
  assert.equal(lines.length, 6);
  const empty = ','.repeat(core.CSV_COLUMNS.length - 5);
  assert.deepEqual(lines.slice(2), ['b.png', '"\'=1+1.png"', '"\'2026-12-23"', 'More files: 7'].map((name) => `${name},,,,Not checked (list is full)${empty}`));
  assert.equal(core.toCsv([], ['b.png']).trim().split('\r\n').length, 2);
});

test('pixel limits: exactly at the line passes, one over fails', () => {
  assert.equal(core.checkSize(8192, 1, 4e7), '');
  assert.notEqual(core.checkSize(8193, 1, 4e7), '');
  assert.equal(core.checkSize(8000, 5000, 4e7), '');
  assert.notEqual(core.checkSize(8000, 5000, 4e7 - 1), '');
});

test('batch: skips the image that does not fit and still takes a later one', () => {
  assert.deepEqual(plain(core.planBatch([1.5e8, 6e7, 5e7, 1])), [true, false, true, false]);
  assert.deepEqual(plain(core.planBatch([2e8])), [true]);
  assert.deepEqual(plain(core.planBatch([2e8 + 1])), [false]);
  const many = plain(core.planBatch(Array(21).fill(1)));
  assert.equal(many.filter(Boolean).length, 20);
  assert.equal(many[20], false);
});

test('CSV: formulas in file names become text', () => {
  assert.equal(core.safeName('=1+1.png'), "'=1+1.png");
  assert.equal(core.safeName('\t =1+1.png'), "'=1+1.png");
  assert.equal(core.safeName('\u200e@SUM(1).png'), "'@SUM(1).png");
  assert.equal(core.safeName('plain.png'), 'plain.png');
  assert.equal(core.safeName('2026-12-23'), "'2026-12-23");
  assert.equal(core.safeName('00123'), "'00123");
  assert.equal(core.safeName('00123.webp'), '00123.webp');
  const item = { name: 'a",\nb.png', status: 'corrupt', format: undefined };
  const line = core.toCsv([item]).split('\r\n')[1];
  assert.equal(line.startsWith('"a"", b.png",'), true, line);
  assert.equal(line.split(',').length - 1, core.CSV_COLUMNS.length);
});

test('CSV: detected is yes exactly when clear + semi is above 0', () => {
  const row = (clear, semi) => {
    const result = { clear, semi, opaque: 5, minAlpha: 0, bounds: null, checker: { state: 'none' }, edge: { state: 'none' } };
    const cells = core.toCsv([{ name: 'x', status: 'done', format: 'PNG', width: 1, height: 1, result }]).split('\r\n')[1].split(',');
    return cells[core.CSV_COLUMNS.indexOf('transparency_detected_8bit')];
  };
  assert.deepEqual([row(0, 0), row(1, 0), row(0, 1)], ['no', 'yes', 'yes']);
});

test('damaged input never throws', () => {
  const file = at('fixtures/true-alpha.png');
  const webp = at('fixtures/lossless.webp');
  if (!existsSync(file)) return;
  for (const f of [file, webp, at('fixtures/turn-6.webp'), at('fixtures/turn-6.png')]) {
    const bytes = new Uint8Array(readFileSync(f));
    for (let n = 0; n < bytes.length; n += 7) assert.notEqual(core.parseImage(bytes.slice(0, n)).ok, true, `${f} cut at ${n}`);
    let seed = 1;
    for (let i = 0; i < 3000; i += 1) {
      const copy = bytes.slice();
      for (let k = 0; k < 3; k += 1) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        copy[seed % Math.min(copy.length, 400)] = (seed >> 8) & 255;
      }
      const r = core.parseImage(copy);
      if (r.ok) r.clean();
    }
  }
});

test('the rotation tag is removed before the browser sees the file', () => {
  for (const kind of ['png', 'webp']) {
    const f = at(`fixtures/turn-3.${kind}`);
    if (!existsSync(f)) return;
    const head = core.parseImage(new Uint8Array(readFileSync(f)));
    assert.equal(head.orientation, 3);
    const again = core.parseImage(head.clean());
    assert.equal(again.ok, true);
    assert.equal(again.orientation, 1);
  }
});

function board(w, h, cell, a, b, noise = 0) {
  const data = new Uint8ClampedArray(w * h * 4);
  let seed = 3;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const v = ((Math.floor(x / cell) + Math.floor(y / cell)) % 2 ? a : b) + ((seed >> 8) % (2 * noise + 1)) - noise;
      data.set([v, v, v, 255], (y * w + x) * 4);
    }
  }
  return data;
}

test('checkerboard score: high for boards, low for stripes and flat gray', () => {
  assert.ok(core.scoreChecker(board(256, 256, 16, 255, 204), 256, 256).score > 0.9);
  assert.ok(core.scoreChecker(board(256, 256, 11, 255, 240, 3), 256, 256).score > 0.6);
  const stripes = board(256, 256, 16, 200, 200);
  for (let y = 0; y < 256; y += 1) for (let x = 0; x < 256; x += 1) if (Math.floor(x / 16) % 2) stripes.fill(255, (y * 256 + x) * 4, (y * 256 + x) * 4 + 3);
  assert.ok(core.scoreChecker(stripes, 256, 256).score < 0.3);
  assert.equal(core.scoreChecker(board(256, 256, 16, 230, 230), 256, 256).score, 0);
});

test('peek gives the same size as the full reader', () => {
  const folder = at('fixtures/');
  if (!existsSync(folder)) return;
  let same = 0;
  for (const name of readdirSync(folder).filter((n) => /\.(png|webp)$/.test(n) && !/^(speed|bytes)/.test(n))) {
    const bytes = new Uint8Array(readFileSync(new URL(name, folder)));
    const full = core.parseImage(bytes);
    if (!full.ok) continue;
    const want = core.checkSize(full.width, full.height, 4e7) ? 0 : full.width * full.height;
    assert.equal(core.peekPixels(bytes.slice(0, 64), 4e7), want, name);
    same += 1;
  }
  assert.ok(same > 40);
  assert.equal(core.peekPixels(new Uint8Array(readFileSync(at('fixtures/animated.webp'))).slice(0, 64), 4e7), 0);
});

test('rotation tag: both byte orders work, a wrong type or count is ignored', () => {
  const tiff = (little, type, count, value) => {
    const b = new Uint8Array(26);
    const v = new DataView(b.buffer);
    v.setUint16(0, little ? 0x4949 : 0x4d4d);
    v.setUint16(2, 42, little);
    v.setUint32(4, 8, little);
    v.setUint16(8, 1, little);
    v.setUint16(10, 0x0112, little);
    v.setUint16(12, type, little);
    v.setUint32(14, count, little);
    v.setUint16(18, value, little);
    return core.readOrientation(b, 0, 26);
  };
  assert.deepEqual([tiff(true, 3, 1, 6), tiff(false, 3, 1, 6), tiff(true, 4, 1, 6), tiff(false, 3, 2, 6), tiff(true, 3, 1, 9)], [6, 6, 1, 1, 1]);
});

test('pale edge samples do not depend on where the strips are cut', () => {
  const w = 200;
  const h = 300;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const d = Math.hypot((x - 100) / 80, (y - 150) / 120);
      if (d < 1) data.set(d > 0.95 ? [240, 240, 240, 255] : [30, 60, 90, 255], (y * w + x) * 4);
    }
  }
  const cut = (rows, every) => {
    const edges = core.newEdges();
    for (let y = 0; y < h; y += rows) {
      const count = Math.min(rows, h - y);
      const top = Math.max(0, y - core.EDGE_MARGIN);
      const all = Math.min(h, y + count + core.EDGE_MARGIN) - top;
      core.addEdges(edges, data.subarray(top * w * 4, (top + all) * w * 4), w, all, every, y - top, y - top + count, top);
    }
    return plain(edges);
  };
  for (const every of [1, 3]) {
    const whole = cut(h, every);
    assert.ok(whole.samples > 200 && whole.pale > 100, JSON.stringify(whole));
    for (const rows of [16, 37, 64, 151]) assert.deepEqual(cut(rows, every), whole, `strips of ${rows}`);
  }
});
