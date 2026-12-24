// Runs the built page in one browser and compares it with the numbers in fixtures/manifest.json.
// Usage: node tests/browser.mjs chromium|firefox|webkit [part ...]
import { chromium, firefox, webkit } from 'playwright';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name) => path.join(here, 'fixtures', name);
const manifest = JSON.parse(readFileSync(fx('manifest.json'), 'utf8'));
const group = (name) => manifest.filter((m) => m.group === name);
const [engine = 'chromium', ...only] = process.argv.slice(2);
const LINK = 'https://image2ai.cloud/tools/transparent-background-maker';
const FOOT = 'https://image2ai.cloud/';

const checks = [];
const facts = {};
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 400) });
  if (!ok) console.log(`FAIL [${engine}] ${name} ${String(detail).slice(0, 400)}`);
}

// Read once: the report names the exact page that was tested.
const built = readFileSync(path.join(here, '../dist/index.html'));
const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(built);
}).listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const browser = await { chromium, firefox, webkit }[engine].launch(engine === 'firefox' ? { firefoxUserPrefs: { 'network.proxy.type': 0 } } : {});
facts.version = browser.version();

async function open(init, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true, ...options });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  if (init) await page.addInitScript(init);
  await page.goto(url, { waitUntil: 'load' });
  return page;
}

const state = (page) => page.evaluate(() => items.map(({ name, status, reason, format, width, height, depth, unverified, result }) => ({ name, status, reason, format, width, height, depth, unverified, result })));
async function finish(page, timeout = 60000) {
  await page.waitForFunction(() => items.length && items.every((i) => !['waiting', 'working'].includes(i.status)), null, { timeout, polling: 100 });
  return state(page);
}
async function send(page, names, timeout) {
  await page.setInputFiles('#file', names.map((n) => (n.includes('/') ? n : fx(n))));
  await page.waitForFunction((n) => items.length >= n, names.length);
  return finish(page, timeout);
}
async function csv(page) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  return readFileSync(await download.path(), 'utf8');
}
const rowsOf = (text) => {
  const [head, ...rest] = text.replace(/^\ufeff/, '').trim().split('\r\n').map((l) => l.split(','));
  return rest.map((cells) => Object.fromEntries(head.map((h, i) => [h, cells[i]])));
};
const same = (r, e) => ['width', 'height', 'clear', 'semi', 'opaque', 'minAlpha'].every((k) => r[k] === e[k]) && JSON.stringify(r.bounds) === JSON.stringify(e.bounds);
const csvSame = (row, e) => +row.width === e.width && +row.height === e.height && +row.transparent_pixels_8bit === e.clear
  && +row.semi_transparent_pixels_8bit === e.semi && +row.opaque_pixels_8bit === e.opaque && +row.lowest_alpha_8bit === e.minAlpha
  && row.transparency_detected_8bit === (e.clear + e.semi > 0 ? 'yes' : 'no')
  && (e.bounds ? [row.visible_left, row.visible_top, row.visible_width, row.visible_height].join() === Object.values(e.bounds).join() : row.visible_left === 'none');

// Adds code to the end of the worker script.
const inWorker = (code) => `{ const real = window.Blob; window.Blob = class extends real { constructor(p, o) { super(o?.type === 'text/javascript' ? [...p, ${JSON.stringify(`\n${code}`)}] : p, o); } }; }`;

const parts = {
  async counts() {
    const list = [...group('count'), ...group('profile')];
    const got = [];
    const rows = [];
    const pages = [];
    for (let i = 0; i < list.length; i += 20) {
      const part = await open();
      got.push(...await send(part, list.slice(i, i + 20).map((m) => m.file)));
      rows.push(...rowsOf(await csv(part)));
      pages.push(part);
    }
    const page = pages[0];
    list.forEach((m, i) => {
      check(`count ${m.file}`, got[i].status === 'done' && same(got[i].result, m.expect), JSON.stringify([got[i], m.expect]));
      check(`csv ${m.file}`, csvSame(rows[i], m.expect), JSON.stringify(rows[i]));
    });
    // WebKit opens damaged WebP files, so there each WebP result must say that it is not verified.
    for (const [i, m] of list.entries()) {
      const want = engine === 'webkit' && m.file.endsWith('.webp');
      check(`verified mark ${m.file}`, Boolean(got[i].unverified) === want && rows[i].status === (want ? 'Done (file not verified)' : 'Done'), JSON.stringify([got[i].unverified, rows[i].status]));
    }
    await page.click(`#rows li:nth-child(${list.findIndex((m) => m.file === 'lossless.webp') + 1}) button`);
    check('verified title', (await page.textContent('#detail-verdict')) === (engine === 'webkit' ? 'Not verified' : 'Transparent pixels found after decoding'), await page.textContent('#detail-verdict'));
    // The gradient holds each alpha value 64 times, one value per column. Read it back after decoding.
    // A fixture list made before the levels were added would skip the loop below without a word.
    const ramps = manifest.filter((x) => /^alpha-ramp-/.test(x.file));
    check('gradient fixtures come with their expected levels', ramps.length === 3 && ramps.every((x) => Array.isArray(x.levels) && x.levels.length === 256) && ramps.every((x) => list.includes(x)), JSON.stringify(ramps.map((x) => [x.file, Array.isArray(x.levels)])));
    for (const m of list.filter((x) => x.levels)) {
      const { levels, moved } = await page.evaluate(async (data) => {
        const head = parseImage(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
        const bitmap = await createImageBitmap(new Blob([head.clean()], { type: head.mime }));
        const context = readContext(head.width, head.height);
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, head.width, head.height).data;
        const found = { levels: Array(256).fill(0), moved: 0 };
        for (let i = 0; i < pixels.length / 4; i += 1) {
          found.levels[pixels[i * 4 + 3]] += 1;
          if (pixels[i * 4 + 3] !== i % 256) found.moved += 1;
        }
        return found;
      }, readFileSync(fx(m.file)).toString('base64'));
      const off = m.levels.findIndex((n, a) => n !== levels[a]);
      check(`every alpha value ${m.file}`, m.levels.length === 256 && off < 0 && moved === 0, JSON.stringify({ off, moved, levels }));
    }
    const edges = got.slice(-3).map((g) => g.result.edge.state);
    facts.profileEdges = edges;
    check('pale edge is the same with and without a color profile', new Set(edges).size === 1, edges);
    check('no page errors', pages.every((p) => !p.errors.length), JSON.stringify(pages.map((p) => p.errors)));
  },

  async unverified() {
    // The same in every browser: pretend that this one opens damaged WebP files without an error.
    const page = await open(inWorker('browserReportsBadWebp = async () => false;'));
    const got = await send(page, ['lossy-opaque.webp', 'lossless.webp', 'opaque-rgb.png']);
    check('not verified: only WebP is marked', got.map((x) => Boolean(x.unverified)).join() === 'true,true,false', JSON.stringify(got.map((x) => x.unverified)));
    const states = await page.locator('.row-state').allTextContents();
    check('not verified: list rows say it', states.join('|') === 'Not verified|Not verified|No transparent pixels', states);
    check('not verified: summary counts them', (await page.textContent('#summary')) === '3 of 3 finished, 2 not verified', await page.textContent('#summary'));
    for (const [n, title, links] of [[1, 'Not verified', 0], [2, 'Not verified', 0], [3, 'No transparent pixels found after decoding', 1]]) {
      await page.click(`#rows li:nth-child(${n}) button`);
      const text = await page.textContent('#detail');
      check(`not verified: title and link of image ${n}`, (await page.textContent('#detail-verdict')) === title && (await page.locator('#detail a').count()) === links, text);
      check(`not verified: words of image ${n}`, /damaged WebP test file/.test(text) === (n < 3) && (n > 2 || !/transparent pixels|No transparent area/i.test(text)), text);
    }
    check('not verified: CSV status', rowsOf(await csv(page)).map((r) => r.status).join('|') === 'Done (file not verified)|Done (file not verified)|Done');
    await page.click('#clear');
    await send(page, ['opaque-rgb.png']);
    check('not verified: gone after clearing', (await page.textContent('#summary')) === '1 of 1 finished', await page.textContent('#summary'));
    check('no page errors when not verified', !page.errors.length, page.errors);
  },

  async preview() {
    // The preview fails in different ways. The counts, the queue, the summary and the CSV must not notice.
    const getContext = (body) => `{ const real = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function getContext(...a) { if (this.id === 'preview') { ${body} } return real.apply(this, a); }; }`;
    for (const [name, init, later] of [
      ['drawing throws', getContext("throw new Error('forced');")],
      ['no 2D context', getContext('return null;')],
      ['worker cannot make it', inWorker("drawPreview = () => { throw new Error('forced'); };")],
      ['the whole detail view throws', undefined, "renderDetail = () => { throw new Error('forced'); };"],
    ]) {
      const page = await open(init);
      if (later) await page.evaluate(later);
      const files = ['true-alpha.png', 'opaque-rgb.png', 'indexed.png'];
      const got = await send(page, files);
      check(`preview, ${name}: all images finish`, got.every((x, i) => x.status === 'done' && same(x.result, manifest.find((m) => m.file === files[i]).expect)), JSON.stringify(got));
      check(`preview, ${name}: summary`, (await page.textContent('#summary')) === '3 of 3 finished', await page.textContent('#summary'));
      await page.click('#rows li:nth-child(2) button');
      if (!later) {
        const seen = await page.evaluate(() => [$('detail-name').textContent, $('stage-text').hidden, $('stage-text').textContent, $('preview').hidden, document.querySelectorAll('.fact').length]);
        check(`preview, ${name}: says so and keeps the numbers`, JSON.stringify(seen) === JSON.stringify(['opaque-rgb.png', false, 'Preview unavailable', true, 6]), JSON.stringify(seen));
      }
      const rows = rowsOf(await csv(page));
      check(`preview, ${name}: CSV`, rows.length === 3 && rows.every((r) => r.status === 'Done' && r.opaque_pixels_8bit !== ''), JSON.stringify(rows));
      await page.setInputFiles('#file', fx('gray-key.png'));
      await page.waitForFunction(() => items.length === 4);
      const more = await finish(page);
      check(`preview, ${name}: the queue takes another image`, more[3].status === 'done' && !page.errors.length, JSON.stringify([more[3], page.errors]));
    }
    // A detail view that works for one image and then fails for the next: nothing of the first may stay under the second name.
    const page = await open();
    await send(page, ['true-alpha.png', 'opaque-rgb.png']);
    await page.click('#rows li:nth-child(1) button');
    const first = await page.evaluate(() => [$('detail-name').textContent, document.querySelectorAll('#detail-text .fact').length, $('preview').hidden]);
    await page.evaluate("renderDetail = () => { throw new Error('forced'); };");
    await page.click('#rows li:nth-child(2) button');
    const second = await page.evaluate(() => [$('detail-name').textContent, $('detail-verdict').textContent, $('detail').dataset.tone, document.querySelectorAll('#detail-text .fact').length, document.querySelectorAll('#detail a').length, $('preview').hidden, $('stage-text').hidden, $('stage-text').textContent]);
    check('preview, detail fails after a good one: the first image leaves nothing behind', first[0] === 'true-alpha.png' && first[1] > 0 && first[2] === false
      && JSON.stringify(second) === JSON.stringify(['opaque-rgb.png', 'Details unavailable', 'error', 0, 0, true, false, 'No preview']), JSON.stringify([first, second]));
    const kept = rowsOf(await csv(page));
    check('preview, detail fails after a good one: the CSV keeps both results', kept.length === 2 && kept.every((r) => r.status === 'Done' && r.opaque_pixels_8bit !== '') && !page.errors.length, JSON.stringify([kept, page.errors]));
    // The same failure in the middle of a batch: one image is finished, the next one is held back while it is being checked.
    // The text says only that the details are missing. It promises nothing about a result or the CSV.
    const early = await open();
    const told = await early.evaluate(async (data) => {
      const real = checkItem;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      let calls = 0;
      checkItem = async (item) => { calls += 1; if (calls === 2) await gate; return real(item); }; // the second check waits for the gate
      renderDetail = () => { throw new Error('forced'); };
      const file = (name) => new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], name, { type: 'image/png' });
      addFiles([file('first.png'), file('held.png')]);
      const until = async (ready) => { for (let i = 0; i < 3000 && !ready(); i += 1) await new Promise((r) => setTimeout(r, 10)); return ready(); };
      const reached = await until(() => items.length === 2 && items[0].status === 'done' && items[1].status === 'working');
      const look = (item) => { select(item); return [$('detail-name').textContent, $('detail-verdict').textContent, $('detail-text').textContent, $('export').disabled, document.querySelectorAll('#detail-text .fact').length, $(`row-${item.id}`).querySelector('.row-state').textContent]; };
      const during = [look(items[0]), look(items[1])];
      release();
      const finished = await until(() => items.every((i) => i.status === 'done'));
      return { reached, finished, during, after: [look(items[0]), look(items[1])] };
    }, readFileSync(fx('true-alpha.png')).toString('base64'));
    const missing = 'The page could not show the details of this image. Look at its row in the list instead.';
    const views = [...told.during, ...told.after];
    check('preview, detail fails in the middle of a batch: the text promises nothing', told.reached && !/csv|result/i.test(missing)
      && views.every((v, i) => v[0] === ['first.png', 'held.png'][i % 2] && v[1] === 'Details unavailable' && v[2] === missing && v[4] === 0), JSON.stringify(told));
    check('preview, detail fails in the middle of a batch: the export waits for the whole batch', told.finished && told.during.every((v) => v[3] === true) && told.after.every((v) => v[3] === false), JSON.stringify(told));
    check('preview, detail fails in the middle of a batch: the list keeps showing each image', told.during[0][5] !== '' && told.during[0][5] === told.after[0][5]
      && told.during[1][5] !== '' && told.during[1][5] !== told.after[1][5] && told.after[1][5] === told.after[0][5], JSON.stringify(views.map((v) => v[5])));
    const late = rowsOf(await csv(early));
    check('preview, detail fails in the middle of a batch: the CSV has both results afterwards', late.length === 2 && late.every((r) => r.status === 'Done' && r.opaque_pixels_8bit !== '') && !early.errors.length, JSON.stringify([late, early.errors]));
  },

  async sixteen() {
    const page = await open();
    const list = group('sixteen');
    const got = await send(page, list.map((m) => m.file));
    const way = same(got[0].result, list[0].expectEither.round) ? 'round' : same(got[0].result, list[0].expectEither.high) ? 'high' : 'neither';
    facts.sixteenBit = way;
    check('16-bit values match one known rule', way !== 'neither', JSON.stringify(got[0].result));
    if (way === 'neither') return;
    const alphas = await page.evaluate(async (data) => {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const context = readContext(bitmap.width, bitmap.height);
      context.drawImage(bitmap, 0, 0);
      return [...context.getImageData(0, 0, bitmap.width, bitmap.height).data].filter((_, i) => i % 4 === 3);
    }, readFileSync(fx('sixteen-bit.png')).toString('base64'));
    const values = [0, 1, 128, 129, 32768, 65280, 65407, 65535];
    const off = alphas.findIndex((a, i) => a !== (way === 'round' ? Math.floor((values[i % 8] + 128) / 257) : values[i % 8] >> 8));
    check('16-bit: every pixel follows that rule', alphas.length === 216 && off < 0, `${off} ${alphas.slice(0, 8)}`);
    const rows = rowsOf(await csv(page));
    for (const i of [0, 1]) {
      const e = list[i].expectEither[way];
      check(`16-bit ${list[i].file} uses the same rule`, same(got[i].result, e) && csvSame(rows[i], e), JSON.stringify([got[i].result, e]));
      await page.click(`#rows li:nth-child(${i + 1}) button`);
      const clear = e.clear + e.semi > 0;
      const text = await page.textContent('#detail-verdict');
      check(`16-bit ${list[i].file} answer`, text === (clear ? 'Transparent pixels found after decoding' : 'No transparent pixels found after decoding'), text);
      check(`16-bit ${list[i].file} link`, (await page.locator('#detail a').count()) === (clear ? 0 : 1));
      check(`16-bit ${list[i].file} note`, /16-bit image/.test(await page.textContent('#detail-text')));
    }
  },

  async turns() {
    const page = await open();
    const list = group('turn');
    const got = await send(page, list.map((m) => m.file));
    const rows = rowsOf(await csv(page));
    for (const [i, m] of list.entries()) {
      check(`turn ${m.file}`, same(got[i].result, m.expect) && csvSame(rows[i], m.expect), JSON.stringify([got[i].result, m.expect]));
      await page.click(`#rows li:nth-child(${i + 1}) button`);
      const seen = await page.evaluate((marks) => {
        const c = document.getElementById('preview');
        const g = c.getContext('2d');
        return Object.fromEntries(Object.entries(marks).map(([k, { at }]) => [k, [...g.getImageData(at[0], at[1], 1, 1).data]]));
      }, m.marks);
      for (const [corner, { color }] of Object.entries(m.marks)) {
        check(`turn ${m.file} ${corner}`, color.every((v, k) => Math.abs(v - seen[corner][k]) <= 3), JSON.stringify([color, seen[corner]]));
      }
    }
  },

  async errors() {
    const page = await open();
    const list = group('error');
    const got = await send(page, [...list.map((m) => m.file), 'small-ok.png']);
    const rows = rowsOf(await csv(page));
    list.forEach((m, i) => {
      // WebKit fills in the missing part of a damaged WebP and reports no error. The page says so under Limits.
      if (engine === 'webkit' && m.file.startsWith('half-') && m.file.endsWith('.webp')) {
        (facts.knownLimits ||= []).push(`${m.file}: ${got[i].status}`);
        check(`${m.file} is not called verified`, got[i].status !== 'done' || got[i].unverified, JSON.stringify(got[i]));
        return;
      }
      check(`error ${m.file}`, got[i].status === m.status && !got[i].result, JSON.stringify(got[i]));
      check(`error ${m.file} has no counts in CSV`, rows[i].transparent_pixels_8bit === '' && rows[i].transparency_detected_8bit === '');
    });
    check('the file after the errors is checked', got.at(-1).status === 'done');
    check('no page errors', !page.errors.length, page.errors);
    const forced = await open(() => {
      const real = window.Blob;
      window.Blob = class extends real {
        constructor(p, o) {
          if (o?.type === 'text/javascript') p = [...p, '\nconst realDecode=createImageBitmap;let n=0;self.createImageBitmap=(...a)=>++n===2?Promise.reject(new Error("forced")):realDecode(...a);'];
          super(p, o);
        }
      };
    });
    const f = await send(forced, ['true-alpha.png', 'indexed.png', 'gray-key.png']);
    check('forced decode error', f.map((x) => x.status).join() === 'done,undecodable,done' && !f[1].result, JSON.stringify(f.map((x) => x.status)));
  },

  async clears() {
    // Clear at different moments, then add an image. It must finish in the worker with its own result.
    for (const [name, wait] of [['while the worker starts', 'starting && !worker'], ['while sizes are read', 'worker && !items.length'], ['during a check', 'stopCheck'], ['when idle', "items[0]?.status === 'done'"]]) {
      const page = await open();
      const got = await page.evaluate(async ([big, small, when]) => {
        const load = async (n, data) => new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], n, { type: 'image/png' });
        const test = eval(`() => (${when})`);
        const read = Blob.prototype.arrayBuffer; // slower, so that the moment can be hit
        Blob.prototype.arrayBuffer = async function arrayBuffer() { await new Promise((r) => setTimeout(r, 50)); return read.call(this); };
        addFiles([await load('old.png', big)]);
        for (let i = 0; i < 5000 && !test(); i += 1) await (i < 200 ? Promise.resolve() : new Promise((r) => setTimeout(r, 1)));
        const reached = Boolean(test());
        clearAll();
        addFiles([await load('new.png', small)]);
        for (let i = 0; i < 1000 && !(items.length && items.every((x) => x.status === 'done')); i += 1) await new Promise((r) => setTimeout(r, 10));
        return { reached, mode: workerMode, rows: document.querySelectorAll('#rows li').length, items: items.map((x) => [x.name, x.status, x.result?.clear]) };
      }, [readFileSync(fx('speed-1m.png')).toString('base64'), readFileSync(fx('true-alpha.png')).toString('base64'), wait]);
      const want = manifest.find((m) => m.file === 'true-alpha.png').expect.clear;
      check(`clear ${name}`, got.reached && got.mode === 'worker' && got.rows === 1 && got.items.length === 1 && got.items[0][0] === 'new.png' && got.items[0][2] === want, JSON.stringify(got));
    }
  },

  async queue() {
    // Files added in two steps share the same 20 places.
    const two = await open();
    await send(two, Array(19).fill('small-ok.png'));
    await two.setInputFiles('#file', Array(3).fill(fx('small-ok.png')));
    await two.waitForFunction(() => items.length === 22);
    await finish(two);
    await two.setInputFiles('#file', fx('small-ok.png'));
    await two.waitForFunction(() => items.length === 23);
    const got = await finish(two);
    check('two steps: 20 places in total', got.every((x, i) => x.status === (i < 20 ? 'done' : 'overBatch')), got.map((x) => x.status));
    await two.setInputFiles('#file', Array(100).fill(fx('small-ok.png')));
    await two.waitForFunction(() => items.length === 40);
    check('a huge drop lists 40 rows and says so', /^40 of 40 finished, 83 more files not listed$/.test(await two.textContent('#summary')), await two.textContent('#summary'));

    // One file that cannot be handed to the worker does not stop the queue.
    const post = await open(() => {
      const real = Worker.prototype.postMessage;
      let n = 0;
      Worker.prototype.postMessage = function postMessage(...a) { n += 1; if (n === 2) throw new Error('forced'); return real.apply(this, a); };
    });
    const p = await send(post, ['true-alpha.png', 'opaque-rgb.png', 'indexed.png']);
    check('failed hand-over: only that image fails', p.map((x) => x.status).join() === 'done,interrupted,done', p.map((x) => x.status));
    const more = await send(post, ['gray-key.png']).then(() => finish(post));
    check('failed hand-over: the queue goes on', more.at(-1).status === 'done' && more.length === 4, more.map((x) => x.status));

    // A worker that starts with an error: it is closed and the page does the work, with its lower limit.
    const none = await open(() => {
      const real = window.Blob;
      window.ended = 0;
      const end = Worker.prototype.terminate;
      Worker.prototype.terminate = function terminate() { window.ended += 1; return end.call(this); };
      window.Blob = class extends real { constructor(a, o) { super(o?.type === 'text/javascript' ? ['throw new Error("forced")'] : a, o); } };
    });
    const q = await send(none, ['true-alpha.png', 'speed-40m.png']);
    check('worker cannot start: the page takes over', q.map((x) => x.status).join() === 'done,tooLarge' && await none.evaluate(() => workerMode === 'page' && window.ended === 1 && items[1].pixels === 0), JSON.stringify(q.map((x) => [x.status, x.reason])));

    // The worker breaks at the third image and cannot start again. Images that had no room next to the
    // large ones get it now, because the page skips large images. 120 million are used and 80 million are free.
    const swap = await open(`{ const real = window.Blob; let n = 0; window.Blob = class extends real { constructor(p, o) {
      if (o?.type === 'text/javascript') {
        n += 1;
        p = n === 1 ? [...p, "\\nlet k = 0; const realCheck = checkImage; checkImage = async (f, m) => { k += 1; if (k === 3) { setTimeout(() => { throw new Error('forced'); }, 0); await new Promise(() => {}); } return realCheck(f, m); };"] : ['throw new Error("forced")'];
      }
      super(p, o);
    } }; }`);
    const s = await send(swap, [...Array(5).fill('pixels-40m.png'), ...Array(8).fill('m10.png'), 'small-ok.png']);
    check('mode change: the batch is planned again', s.map((x) => x.status).join() === ['done', 'done', 'interrupted', 'tooLarge', 'tooLarge', ...Array(8).fill('done'), 'overBatch'].join(), JSON.stringify(s.map((x) => [x.status, x.reason])));
    check('mode change: page mode, all finished', await swap.evaluate(() => workerMode === 'page' && !running && $('summary').textContent === '14 of 14 finished' && !$('export').disabled));

    // Every file gets a CSV row, also those that are not in the list.
    const drop = await open();
    await drop.setInputFiles('#file', Array(100).fill(fx('small-ok.png')));
    await drop.waitForFunction(() => items.length === 40);
    await finish(drop);
    const hundred = rowsOf(await csv(drop));
    check('100 files: 100 CSV rows', hundred.length === 100 && hundred.every((r, i) => r.file === 'small-ok.png' && r.status === (i < 20 ? 'Done' : i < 40 ? 'Over the limit for one batch' : 'Not checked (list is full)')
      && (r.opaque_pixels_8bit === '') === (i >= 20)), JSON.stringify(hundred.map((r) => r.status)));
    await drop.click('#clear');
    await drop.evaluate(() => { addFiles(Array.from({ length: 1100 }, (_, i) => new File(['x'], `=${i}.png`))); return adding; });
    await finish(drop);
    const names = rowsOf(await csv(drop));
    check('1,100 files: 1,000 names past the list, then one row for the rest', names.length === 1041 && names[1039].file === '"\'=1039.png"' && names[1040].file === 'More files: 60' && names[1040].status === 'Not checked (list is full)', JSON.stringify(names.slice(-2)));

    // Clear while the samples are being drawn: they must not come back.
    const late = await open();
    await late.evaluate(async () => { const p = addSamples(); clearAll(); await p; await adding; });
    await late.waitForTimeout(500);
    check('cleared samples stay away', (await state(late)).length === 0);
    // A checked list gives its previews back when it is cleared.
    await send(late, ['true-alpha.png']);
    check('clear closes previews', await late.evaluate(() => { const b = items[0].preview; clearAll(); return b.width === 0 && document.getElementById('detail-text').childElementCount === 0; }));
    check('no page errors in the queue', ![two, post, none, swap, drop, late].some((x) => x.errors.length), JSON.stringify([two, post, none, swap, drop, late].map((x) => x.errors)));
  },

  async limits() {
    const page = await open();
    const list = group('limit');
    const got = await send(page, list.map((m) => m.file));
    list.forEach((m, i) => check(`limit ${m.file}`, got[i].status === m.status, JSON.stringify([got[i].status, got[i].reason])));
    const many = await open();
    const g21 = await send(many, Array(21).fill('small-ok.png'));
    check('21st image is over the batch', g21.slice(0, 20).every((x) => x.status === 'done') && g21[20].status === 'overBatch', g21.map((x) => x.status));
    const total = await open();
    const sum = await send(total, [...Array(19).fill('m10.png'), 'm10-plus-1.png']);
    check('batch 1 row over 200 million is skipped', sum.at(-1).status === 'overBatch' && sum.slice(0, 19).every((x) => x.status === 'done'), sum.map((x) => x.status));
    const exact = await open();
    const ex = await send(exact, Array(20).fill('m10.png'));
    check('batch of exactly 200 million passes', ex.every((x) => x.status === 'done'), ex.map((x) => x.status));
    const later = await open();
    const lt = await send(later, [...Array(17).fill('m10.png'), 'm10-plus-1.png', 'pixels-40m.png', 'small-ok.png']);
    check('a later smaller image still fits', lt[18].status === 'overBatch' && lt[19].status === 'done', lt.map((x) => x.status));
  },

  async breaks() {
    const inject = (mode, third) => {
      const real = window.Blob;
      window.Blob = class extends real {
        constructor(p, o) {
          if (o?.type === 'text/javascript') {
            p = [...p, `\nconst realCheck=checkImage;checkImage=async(f,m)=>{if(f.name==='${third}'){self.postMessage({note:Date.now()});${mode === 'crash' ? "setTimeout(()=>{throw new Error('forced')},300);await new Promise(()=>{})" : 'while(true){}'}}return realCheck(f,m)};`];
          }
          super(p, o);
        }
      };
      window.marks = {};
      addEventListener('DOMContentLoaded', () => {
        setInterval(() => {
          for (const i of items) {
            const m = (window.marks[i.name] ||= {});
            m[i.status] ||= performance.now();
          }
        }, 20);
      });
    };
    const run = async (mode, names, third) => {
      const page = await open(`(${inject.toString()})(${JSON.stringify(mode)}, ${JSON.stringify(third)})`);
      const got = await send(page, names, 90000);
      const m = await page.evaluate((n) => window.marks[n], third);
      const ms = m.interrupted - m.working;
      check(`${mode}: only that image fails`, got.every((x) => (x.name === third ? x.status === 'interrupted' && !x.result : x.status === 'done')), JSON.stringify(got.map((x) => [x.name, x.status])));
      facts[`${mode}Ms`] = Math.round(ms);
      check(`${mode}: timing`, mode === 'crash' ? ms < 1300 : ms >= 19900 && ms <= 21000, ms);
    };
    const names = ['true-alpha.png', 'indexed.png', 'gray-key.png', 'rgb-key.png', 'lossless.webp'];
    await Promise.all([run('crash', names, 'gray-key.png'), run('hang', names, 'gray-key.png')]);
  },

  async page() {
    const page = await open();
    const calls = [];
    page.on('request', (r) => { if (!/^(blob|data):/.test(r.url())) calls.push(r.url()); });
    const before = await page.locator('a').evaluateAll((a) => a.map((x) => x.href));
    check('only the footer credit link before a result', JSON.stringify(before) === JSON.stringify([FOOT]), JSON.stringify(before));
    await page.setInputFiles('#file', ['true-alpha.png', 'opaque-rgb.png', 'cut-short.png'].map(fx));
    await finish(page);
    await page.evaluate(async () => {
      const bytes = await new Promise((r) => { const c = document.createElement('canvas'); c.width = 80; c.height = 80; c.toBlob(r, 'image/png'); });
      const make = () => { const d = new DataTransfer(); d.items.add(new File([bytes], 'given.png', { type: 'image/png' })); return d; };
      document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: make() }));
      let paste;
      try { paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: make() }); } catch { /* below */ }
      if (!paste?.clipboardData?.files.length) {
        paste = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(paste, 'clipboardData', { value: make() });
      }
      document.dispatchEvent(paste);
    });
    await page.waitForFunction(() => items.length === 5);
    await finish(page);
    check('paste is labelled', /clipboard supplied/.test(await page.textContent('#detail-text')));
    await page.click('#samples');
    await page.waitForFunction(() => items.length === 8);
    const all = await finish(page);
    facts.samples = all.slice(-3).map((x) => [x.name, x.result.transparent, x.result.checker.state, x.result.edge.state].join(' '));
    check('samples show what they are named for', facts.samples.join('|') === 'sample-painted-checkerboard.png false possible none|sample-clean-cutout.png true none none|sample-pale-edge.png true none possible', facts.samples);
    const links = [];
    for (let i = 0; i < all.length; i += 1) {
      await page.click(`#rows li:nth-child(${i + 1}) button`);
      const hrefs = await page.locator('a').evaluateAll((a) => a.map((x) => x.href));
      // The footer credit link is on the page for every image; the tool link only for fully opaque ones.
      const want = all[i].status === 'done' && !all[i].unverified && !all[i].result.transparent ? [LINK, FOOT] : [FOOT];
      if (JSON.stringify(hrefs) !== JSON.stringify(want)) links.push([all[i].name, hrefs]);
    }
    check('link only for fully opaque images', !links.length, JSON.stringify(links));
    const foot = await page.locator('footer a').evaluateAll((a) => a.map((x) => [x.textContent, x.getAttribute('href'), x.target, x.rel]));
    check('footer credit has one link, to the image2ai home page', JSON.stringify(foot) === JSON.stringify([['image2ai', FOOT, '_blank', 'noopener']]) && (await page.textContent('footer p')) === 'Built by Ethan Chen, Pix2AI Labs · image2ai', JSON.stringify(foot));
    for (const bg of ['black', 'magenta', 'white']) await page.click(`[data-set-bg=${bg}]`);
    await csv(page);
    check('no requests after load', !calls.length, calls);

    // Keyboard only
    const keys = await open();
    await keys.setInputFiles('#file', ['true-alpha.png', 'opaque-rgb.png'].map(fx));
    await finish(keys);
    await keys.focus('#rows li:nth-child(1) button');
    const tabKey = engine === 'webkit' ? 'Alt+Tab' : 'Tab';
    await keys.keyboard.press(tabKey);
    await keys.keyboard.press('Enter');
    check('keyboard changes the result', (await keys.textContent('#detail-name')) === 'opaque-rgb.png', await keys.textContent('#detail-name'));
    await keys.focus('#pick');
    // The wait starts before the key goes down. A picker that does not open fails this one check, and the checks after it still run.
    const opening = keys.waitForEvent('filechooser', { timeout: 15000 }).catch(() => null);
    await keys.keyboard.press('Enter');
    check('keyboard opens the file picker', Boolean(await opening));
    await keys.click('#clear');
    check('clear removes everything', (await state(keys)).length === 0 && !(await keys.isVisible('#results')));

    const small = await open(undefined, { viewport: { width: 360, height: 780 } });
    const wide = () => small.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    check('360 px: no sideways scroll when empty', (await wide()) <= 0, await wide());
    await send(small, ['true-alpha.png', 'opaque-rgb.png', 'turn-6.png']);
    check('360 px: no sideways scroll with results', (await wide()) <= 0, await wide());
    mkdirSync(path.join(here, 'shots'), { recursive: true });
    await small.screenshot({ path: path.join(here, `shots/${engine}-360.png`), fullPage: true });
    await page.click('#rows li:nth-child(6) button');
    await page.screenshot({ path: path.join(here, `shots/${engine}-1280.png`), fullPage: true });
    const fresh = await open();
    await fresh.screenshot({ path: path.join(here, `shots/${engine}-start.png`) });
    check('no page errors', ![page, keys, small, fresh].some((p) => p.errors.length), JSON.stringify([page.errors, keys.errors, small.errors]));
  },

  async noworker() {
    const page = await open(() => { delete window.Worker; window.Worker = undefined; });
    const got = await send(page, ['true-alpha.png', 'speed-12m.png', 'pixels-40m.png', 'broken-data.png', 'indexed.png']);
    check('page mode results', got.map((x) => x.status).join() === 'done,done,tooLarge,undecodable,done', JSON.stringify(got.map((x) => [x.status, x.reason])));
    check('page mode count is right', same(got[1].result, manifest.find((m) => m.file === 'speed-12m.png').expect));
    check('page mode is announced', await page.isVisible('#page-mode'));
  },
};

const chosen = only.length ? only : Object.keys(parts);
await Promise.all(chosen.map(async (name) => {
  const start = Date.now();
  try {
    await parts[name]();
  } catch (e) {
    check(`${name} ran to the end`, false, e.message);
  }
  facts[`${name}Seconds`] = Math.round((Date.now() - start) / 1000);
}));
await browser.close();
server.close();
const failed = checks.filter((c) => !c.ok);
if (!only.length) writeFileSync(path.join(here, `report-${engine}.json`), JSON.stringify({ engine, page: createHash('sha256').update(built).digest('hex'), facts, total: checks.length, failed }, null, 1));
console.log(`[${engine} ${facts.version}] ${checks.length - failed.length}/${checks.length} passed`, JSON.stringify(facts));
process.exitCode = failed.length ? 1 : 0;
