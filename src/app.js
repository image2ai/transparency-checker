// Page logic: file input, queue, results and export.

const LINK = 'https://image2ai.cloud/tools/transparent-background-maker';
const $ = (id) => document.getElementById(id);
const number = (n) => n.toLocaleString('en-US');

const items = [];
let nextId = 1;
let selected = null;
let running = false;

// ---- Worker ----

let worker = null;
let stopCheck = null; // ends the check that is running in the worker
let workerMode = typeof Worker === 'function' ? 'worker' : 'page';

let starting = null;

// Resolves when the worker is ready, or when the page has to do the work itself.
function startWorker() {
  if (worker || workerMode === 'page') return Promise.resolve();
  starting ||= new Promise((resolve) => {
    let url = '';
    let fresh = null;
    let timer = 0;
    const end = (ready) => {
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
      if (fresh) {
        fresh.onmessage = null;
        fresh.onerror = null;
        if (!ready) fresh.terminate();
      }
      if (ready) {
        worker = fresh;
      } else {
        workerMode = 'page';
        planAgain();
      }
      starting = null;
      resolve();
    };
    try {
      const source = `${$('core-source').textContent}\nserveWorker();`;
      url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      fresh = new Worker(url);
      fresh.onmessage = ({ data }) => end(Boolean(data.ready));
      fresh.onerror = (event) => {
        event.preventDefault();
        end(false);
      };
      timer = setTimeout(end, 5000, false);
    } catch {
      end(false);
    }
  });
  return starting;
}

function askWorker(item) {
  return new Promise((resolve) => {
    const mine = worker;
    let timer = 0;
    const end = (reply) => {
      clearTimeout(timer);
      mine.onmessage = null;
      mine.onerror = null;
      mine.onmessageerror = null;
      stopCheck = null;
      resolve(reply);
    };
    const stop = (reason) => {
      mine.terminate();
      worker = null;
      end({ status: 'interrupted', reason });
    };
    mine.onmessage = ({ data }) => {
      if (data.id === item.id) end(data.reply);
    };
    mine.onerror = (event) => {
      event.preventDefault();
      stop('The check stopped with an error.');
    };
    mine.onmessageerror = () => stop('The check stopped with an error.');
    timer = setTimeout(stop, LIMITS.timeoutMs, 'No answer after 20 seconds, so this check was stopped.');
    stopCheck = stop;
    try {
      mine.postMessage({ id: item.id, file: item.file, maxPixels: LIMITS.pixels });
    } catch {
      stop('The browser could not hand over this file.');
    }
  });
}

async function checkItem(item) {
  await startWorker();
  if (!items.includes(item)) return null; // the list was cleared while the worker started
  if (workerMode === 'worker') return askWorker(item);
  $('page-mode').hidden = false;
  // Let the page paint "Checking" before it blocks.
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  return checkImage(item.file, LIMITS.mainThreadPixels);
}

// An error while drawing must not stop the queue, the summary or the export.
function attempt(draw, item) {
  try {
    draw(item);
  } catch (error) {
    console.error(error);
  }
}

// If the detail view fails, the last image's numbers must not stay under the new name.
function showDetail() {
  try {
    renderDetail();
  } catch (error) {
    console.error(error);
    attempt(detailFailed);
  }
}

// Says only that the details are missing. It makes no statement about a result, the list or the CSV:
// those depend on this image and on the rest of the batch, and the list shows them on its own.
function detailFailed() {
  $('detail').dataset.tone = 'error';
  $('detail-name').textContent = selected ? selected.name : '';
  $('detail-verdict').textContent = 'Details unavailable';
  $('detail-text').replaceChildren(el('p', 'reason', 'The page could not show the details of this image. Look at its row in the list instead.'));
  $('preview').hidden = true;
  $('stage-text').hidden = false;
  $('stage-text').textContent = 'No preview';
}

function refresh(item) {
  attempt(renderRow, item);
  if (selected === item) showDetail();
  attempt(renderSummary);
}

async function run() {
  if (running) return;
  running = true;
  try {
    for (let item = items.find((i) => i.status === 'waiting'); item; item = items.find((i) => i.status === 'waiting')) {
      item.status = 'working';
      refresh(item);
      const reply = await checkItem(item).catch(() => ({ status: 'interrupted', reason: 'The browser stopped this check, probably for lack of memory.' }));
      if (items.includes(item)) {
        Object.assign(item, reply);
        item.file = null;
        refresh(item);
      } else {
        reply?.preview?.close?.();
      }
    }
  } finally {
    running = false;
  }
}

// ---- Adding files ----

const MAX_ROWS = 40; // rows past the batch limit are only listed up to here
const MAX_NAMES = 1000; // names of files past those rows, kept for the CSV

let adding = Promise.resolve();
let clears = 0;

const nameOf = (file) => file.name || 'pasted image.png';

// Pixels an image takes from the batch. The page has a lower limit for one image than the worker,
// and an image over that limit is never decoded, so it takes nothing.
const cost = (pixels) => (workerMode === 'page' && pixels > LIMITS.mainThreadPixels ? 0 : pixels);

// Gives each image a place in the batch if its pixels fit next to those already used.
function giveRoom(list, used) {
  const fits = planBatch([used, ...list.map((i) => i.pixels)], { ...LIMITS, batchFiles: Infinity }).slice(1);
  list.forEach((item, i) => {
    item.status = fits[i] ? 'waiting' : 'overBatch';
    item.reason = fits[i] ? undefined : `A batch can hold ${LIMITS.batchPixels / 1e6} million pixels in total.`;
  });
}

const pixelsOf = (list) => list.reduce((sum, i) => sum + (i.status === 'overBatch' ? 0 : i.pixels), 0);

// The page took over from the worker, so the limit for one image is lower now. Images that were not
// checked yet get their places again, in order. Some that did not fit before may fit now.
function planAgain() {
  for (const item of items) if (item.file) item.pixels = cost(item.pixels);
  const open = items.filter((i) => i.file && (i.status === 'waiting' || i.status === 'overBatch'));
  giveRoom(open, pixelsOf(items.filter((i) => !open.includes(i))));
  open.forEach(refresh);
}

// Every added file takes one of the 20 places, in order, also when it does not fit by size.
function addFiles(files, pasted = false, before = clears) {
  const list = [...files];
  if (!list.length) return;
  adding = adding.then(async () => {
    await startWorker(); // the pixel limit depends on where the work is done
    if (clears !== before) return;
    const places = Math.max(0, LIMITS.batchFiles - items.length);
    const fresh = list.slice(0, Math.max(0, MAX_ROWS - items.length))
      .map((file) => ({ id: nextId++, name: nameOf(file), file, pasted, status: 'waiting', pixels: 0 }));
    await Promise.all(fresh.slice(0, places).map(async (item) => {
      if (item.file.size > LIMITS.fileBytes) return;
      item.pixels = await item.file.slice(0, 64).arrayBuffer().then((b) => peekPixels(new Uint8Array(b), LIMITS.pixels), () => 0);
    }));
    if (clears !== before) return; // cleared while the sizes were read
    // From here on nothing waits, so the mode cannot change between the plan and the list.
    for (const item of fresh) item.pixels = cost(item.pixels);
    giveRoom(fresh.slice(0, places), pixelsOf(items));
    for (const item of fresh.slice(places)) {
      item.status = 'overBatch';
      item.reason = `A batch can hold ${LIMITS.batchFiles} images. Clear the list to check more.`;
      item.file = null;
    }
    for (const item of fresh) {
      items.push(item);
      attempt(renderRow, item);
    }
    const rest = list.slice(fresh.length);
    notListed += rest.length;
    unlisted.push(...rest.slice(0, MAX_NAMES - unlisted.length).map(nameOf));
    document.body.classList.add('has-files');
    $('results').hidden = false;
    if (fresh.length && (!selected || pasted)) select(fresh[0]);
    attempt(renderSummary);
    run();
  }).catch(() => {});
}

let notListed = 0;
const unlisted = []; // names of the files counted in notListed, up to MAX_NAMES

function clearAll() {
  for (const item of items) item.preview?.close?.();
  items.length = 0;
  selected = null;
  notListed = 0;
  unlisted.length = 0;
  clears += 1;
  // Drop the running check. The queue loop sees that its item is gone and moves on.
  stopCheck?.('');
  $('rows').replaceChildren();
  $('detail-text').replaceChildren();
  $('preview').width = 1;
  $('preview').height = 1;
  $('results').hidden = true;
  document.body.classList.remove('has-files');
  $('pick').focus();
}

// ---- Rendering ----

function verdict(item) {
  if (item.status !== 'done') return STATUS_TEXT[item.status];
  if (item.unverified) return 'Not verified';
  return item.result.transparent ? 'Transparent pixels found' : 'No transparent pixels';
}

function tone(item) {
  if (item.status === 'waiting' || item.status === 'working') return 'busy';
  if (item.status !== 'done') return 'error';
  if (item.unverified) return 'unverified'; // the plain dot, neither clear nor solid
  return item.result.transparent ? 'clear' : 'solid';
}

function el(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderRow(item) {
  let row = $(`row-${item.id}`);
  if (!row) {
    row = el('button', 'row');
    row.id = `row-${item.id}`;
    row.type = 'button';
    row.addEventListener('click', () => select(item));
    row.append(el('span', 'dot'), el('span', 'row-name', item.name), el('span', 'row-state'));
    row.title = item.name;
    const li = el('li');
    li.append(row);
    $('rows').append(li);
  }
  row.dataset.tone = tone(item);
  row.setAttribute('aria-pressed', String(item === selected));
  row.querySelector('.row-state').textContent = verdict(item);
}

function select(item) {
  const old = selected;
  selected = item;
  if (old && items.includes(old)) attempt(renderRow, old);
  attempt(renderRow, item);
  showDetail();
}

function renderSummary() {
  const finished = items.filter((i) => !['waiting', 'working'].includes(i.status));
  const unsure = items.filter((i) => i.unverified).length;
  $('summary').textContent = `${finished.length} of ${items.length} finished${unsure ? `, ${unsure} not verified` : ''}${notListed ? `, ${notListed} more files not listed` : ''}`;
  $('export').disabled = finished.length !== items.length;
}

function fact(label, value, note) {
  const box = el('div', 'fact');
  box.append(el('dt', '', label), el('dd', '', value));
  if (note) box.querySelector('dd').append(el('small', '', note));
  return box;
}

const HINTS = {
  checker: {
    title: 'Painted checkerboard',
    possible: (r) => `Possible. A regular gray pattern repeats about every ${r.cell * 2} pixels near the border. Look at the preview: if the squares stay on every background, they are part of the image.`,
    none: () => 'No sign found. This does not prove there is none.',
  },
  edge: {
    title: 'Pale edge',
    possible: (r) => `Possible. About ${Math.round(r.share * 100)}% of the edge points we sampled are paler than the area inside. Look at the preview on black or magenta.`,
    none: (r) => r.reason || 'No sign found. This does not prove there is none.',
  },
};

function hint(kind, data) {
  const box = el('div', 'hint');
  box.dataset.state = data.state;
  box.dataset.hint = kind;
  const words = data.state === 'unsure' ? `Cannot tell. ${data.reason}` : HINTS[kind][data.state](data);
  box.append(el('h4', '', HINTS[kind].title), el('p', '', words));
  return box;
}

function renderDetail() {
  const item = selected;
  const box = $('detail-text');
  box.replaceChildren();
  $('detail').dataset.tone = tone(item);
  $('detail-name').textContent = item.name;
  $('detail-verdict').textContent = item.status === 'done' && !item.unverified
    ? (item.result.transparent ? 'Transparent pixels found after decoding' : 'No transparent pixels found after decoding')
    : verdict(item);
  drawStage(item);
  if (item.pasted) box.append(el('p', 'note', 'This is the image your clipboard supplied. It can differ from the original file.'));
  if (item.status !== 'done') {
    if (item.reason) box.append(el('p', 'reason', item.reason));
    return;
  }
  const r = item.result;
  const total = r.width * r.height;
  const share = (n) => {
    if (n === 0 || n === total) return `${n ? 100 : 0}%`;
    const p = (n / total) * 100;
    if (p < 0.01) return 'under 0.01%';
    return p > 99.99 ? 'over 99.99%' : `${p.toFixed(2)}%`;
  };
  if (item.depth === 16) {
    box.append(el('p', 'note', 'This is a 16-bit image and the browser reduced it to 8 bits. Pixels just below full opacity can count as opaque, so both the counts and the answer above can differ from the original file.'));
  }
  if (item.unverified) {
    box.append(el('p', 'note', 'This browser opened a damaged WebP test file without reporting an error. So we cannot tell if your WebP is damaged inside. If it is, the counts below may be wrong. You can check the file in another browser.'));
  }
  const bar = el('div', 'bar');
  bar.setAttribute('aria-hidden', 'true');
  for (const [name, n] of [['clear', r.clear], ['semi', r.semi], ['opaque', r.opaque]]) {
    if (n) {
      const part = el('i', name);
      part.style.flexGrow = String(Math.max(n / total, 0.006));
      bar.append(part);
    }
  }
  const facts = el('dl', 'facts');
  facts.append(
    fact('Fully transparent', number(r.clear), share(r.clear)),
    fact('Partly transparent', number(r.semi), share(r.semi)),
    fact('Opaque', number(r.opaque), share(r.opaque)),
    fact('Lowest alpha', `${r.minAlpha}`, 'of 255'),
    fact('Image', `${r.width} × ${r.height}`, item.format),
    fact('Visible area', r.bounds ? `${r.bounds.width} × ${r.bounds.height}` : 'none', r.bounds ? `from ${r.bounds.left}, ${r.bounds.top}` : ''),
  );
  const hints = el('div', 'hints');
  hints.append(el('h3', '', 'Things to check by eye'), hint('checker', r.checker),
    // "No transparent area" is an answer too, so an image that is not verified gets the neutral words.
    hint('edge', item.unverified && !r.transparent ? { state: 'none' } : r.edge));
  box.append(bar, facts);
  if (!r.transparent && !item.unverified) {
    const next = el('p', 'next');
    const link = el('a', '', 'Make the background transparent on image2ai.cloud');
    link.href = LINK;
    link.target = '_blank';
    link.rel = 'noopener';
    next.append(link, el('span', '', 'An AI tool from the same team. You upload the image there.'));
    box.append(next);
  }
  box.append(hints);
}

function drawStage(item) {
  const canvas = $('preview');
  const image = item.preview;
  let drawn = false;
  if (image) {
    try {
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d').drawImage(image, 0, 0);
      canvas.setAttribute('aria-label', `Preview of ${item.name}`);
      drawn = true;
    } catch { /* the text below says so, and the counts stay */ }
  }
  canvas.hidden = !drawn;
  $('stage-text').hidden = drawn;
  $('stage-text').textContent = { waiting: 'Checking…', working: 'Checking…', done: 'Preview unavailable' }[item.status] || 'No preview';
}

function setBackground(name) {
  $('stage').dataset.bg = name;
  for (const button of document.querySelectorAll('[data-set-bg]')) {
    button.setAttribute('aria-pressed', String(button.dataset.setBg === name));
  }
}

function exportCsv() {
  const url = URL.createObjectURL(new Blob([toCsv(items, unlisted, notListed - unlisted.length)], { type: 'text/csv;charset=utf-8' }));
  const link = el('a');
  link.href = url;
  link.download = 'transparency-check.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---- Samples, drawn here so nothing is downloaded ----

function sampleFile(name, paint) {
  return new Promise((resolve) => {
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = 600;
    paint(canvas.getContext('2d'));
    canvas.toBlob((blob) => resolve(new File([blob], name, { type: 'image/png' })), 'image/png');
  });
}

function paintMug(c, halo) {
  const shape = (grow) => {
    c.beginPath();
    c.roundRect(170 - grow, 170 - grow, 220 + grow * 2, 260 + grow * 2, 34 + grow);
    c.fill();
    c.beginPath();
    c.arc(400, 290, 62, 0, Math.PI * 2);
    c.lineWidth = 30 + grow * 2;
    c.stroke();
  };
  if (halo) {
    c.fillStyle = '#f4f4f2';
    c.strokeStyle = '#f4f4f2';
    shape(5);
  }
  c.fillStyle = '#1f5f8b';
  c.strokeStyle = '#1f5f8b';
  shape(0);
  c.fillStyle = '#f2b33d';
  c.fillRect(170, 270, 220, 44);
}

async function addSamples() {
  const before = clears;
  addFiles(await Promise.all([
    sampleFile('sample-painted-checkerboard.png', (c) => {
      for (let y = 0; y < 600; y += 20) {
        for (let x = 0; x < 600; x += 20) {
          c.fillStyle = (x + y) % 40 ? '#cfcfcf' : '#ffffff';
          c.fillRect(x, y, 20, 20);
        }
      }
      paintMug(c, false);
    }),
    sampleFile('sample-clean-cutout.png', (c) => paintMug(c, false)),
    sampleFile('sample-pale-edge.png', (c) => paintMug(c, true)),
  ]), false, before);
}

// ---- Events ----

$('pick').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', (event) => {
  addFiles(event.target.files);
  event.target.value = '';
});
$('samples').addEventListener('click', addSamples);
$('export').addEventListener('click', exportCsv);
$('clear').addEventListener('click', clearAll);
for (const button of document.querySelectorAll('[data-set-bg]')) {
  button.addEventListener('click', () => setBackground(button.dataset.setBg));
}
document.addEventListener('paste', (event) => {
  const files = [...(event.clipboardData?.files || [])];
  if (files.length) {
    event.preventDefault();
    addFiles(files, true);
  }
});
let depth = 0;
document.addEventListener('dragenter', (event) => {
  if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
  depth += 1;
  document.body.classList.add('dragging');
});
document.addEventListener('dragleave', () => {
  depth = Math.max(0, depth - 1);
  if (!depth) document.body.classList.remove('dragging');
});
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => {
  event.preventDefault();
  depth = 0;
  document.body.classList.remove('dragging');
  addFiles(event.dataTransfer?.files || []);
});
