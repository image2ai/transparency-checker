// Speed and memory in Chromium on this machine. Usage: node tests/speed.mjs [one|batch|max|page|crash|hang]
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cpus, totalmem, loadavg } from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => path.join(here, 'fixtures', n);
const mode = process.argv[2] || 'one';
const rounds = Number(process.argv[3] || 5);
const big = 'speed-12m.png';
const small = 'speed-1m.png';
const huge = 'speed-40m.png';
const plan = {
  one: { files: [big], limit: 3000 },
  batch: { files: [...Array(14).fill(big), ...Array(6).fill(small)], limit: 30000 },
  max: { files: [huge], limit: 10000 },
  page: { files: [big], limit: 6000, noWorker: true },
  // 181 million pixels with one bad image and more big ones after it.
  crash: { files: [...Array(7).fill(big), small, ...Array(8).fill(big)], limit: 60000, bad: 'crash' },
  hang: { files: [...Array(7).fill(big), small, ...Array(8).fill(big)], limit: 60000, bad: 'hang' },
}[mode];

const server = createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(readFileSync(path.join(here, '../dist/index.html'))); }).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const mid = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const runs = [];
for (let n = 0; n < rounds; n += 1) {
  const browser = await chromium.launch();
  const version = browser.version();
  const page = await browser.newPage();
  if (plan.noWorker) await page.addInitScript(() => { window.Worker = undefined; });
  if (plan.bad) {
    await page.addInitScript((bad) => {
      const real = window.Blob;
      window.Blob = class extends real {
        constructor(p, o) {
          if (o?.type === 'text/javascript') p = [...p, `\nconst realCheck=checkImage;checkImage=async(f,m)=>{if(f.name==='speed-1m.png'){${bad === 'crash' ? "setTimeout(()=>{throw new Error('forced')},0);await new Promise(()=>{})" : 'while(true){}'}}return realCheck(f,m)};`];
          super(p, o);
        }
      };
    }, plan.bad);
  }
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const cdp = await browser.newBrowserCDPSession();
  let peak = 0;
  const pids = async () => (await cdp.send('SystemInfo.getProcessInfo')).processInfo.filter((p) => p.type === 'renderer').map((p) => p.id);
  const ids = await pids();
  const sample = setInterval(() => {
    try {
      const mb = Math.max(...execFileSync('ps', ['-o', 'rss=', '-p', ids.join(',')]).toString().trim().split('\n').map((x) => x / 1024));
      peak = Math.max(peak, mb);
    } catch { /* process is gone */ }
  }, 100);
  // The clock starts in the page when the files arrive, and stops when the last row has a result.
  await page.evaluate(() => {
    document.getElementById('file').addEventListener('change', () => { window.t0 = performance.now(); }, { capture: true });
    const done = setInterval(() => {
      if (items.length && items.every((i) => !['waiting', 'working'].includes(i.status)) && window.t0) { window.t1 = performance.now(); clearInterval(done); clearInterval(window.clicks); }
    }, 10);
    // Once a second: press a background button and time it until the new color is on screen.
    window.lags = [];
    const names = ['black', 'magenta', 'white'];
    let n = 0;
    const press = () => {
      if (document.getElementById('results').hidden) return;
      const start = performance.now();
      document.querySelector(`[data-set-bg=${names[n++ % 3]}]`).click();
      requestAnimationFrame(() => { const c = new MessageChannel(); c.port1.onmessage = () => window.lags.push(performance.now() - start); c.port2.postMessage(0); });
    };
    window.clicks = setInterval(press, 1000);
    new MutationObserver((_, o) => { if (!document.getElementById('results').hidden) { o.disconnect(); press(); } }).observe(document.getElementById('results'), { attributes: true });
  });
  await page.setInputFiles('#file', plan.files.map(fx));
  await page.waitForFunction(() => window.t1, null, { timeout: 120000, polling: 100 });
  const r = await page.evaluate(() => ({ ms: window.t1 - window.t0, lags: window.lags, status: items.map((i) => i.status) }));
  clearInterval(sample);
  await browser.close();
  runs.push({ version, ms: Math.round(r.ms), lag: r.lags.length ? Math.round(Math.max(...r.lags)) : null, presses: r.lags.length, peakMB: Math.round(peak), ok: r.status.filter((s) => s === 'done').length, bad: r.status.filter((s) => s !== 'done') });
}
server.close();
const lags = runs.map((r) => r.lag).filter((v) => v !== null); // a very short run can end before a click is timed
const out = {
  mode, files: plan.files.length, megapixels: plan.files.reduce((n, f) => n + ({ [big]: 12, [small]: 1, [huge]: 40 })[f], 0), memorySampledEveryMs: 100, limitMs: plan.limit, medianMs: mid(runs.map((r) => r.ms)), worstLagMs: lags.length ? Math.max(...lags) : null, runsWithLag: `${lags.length}/${runs.length}`, peakMB: Math.max(...runs.map((r) => r.peakMB)),
  load: loadavg()[0].toFixed(1), machine: `${cpus()[0].model}, ${Math.round(totalmem() / 2 ** 30)} GB`, runs,
};
writeFileSync(path.join(here, `speed-${mode}.json`), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ ...out, runs: runs.map((r) => [r.ms, r.lag, r.presses, r.peakMB, r.ok, r.bad.join()].join('/')) }));
