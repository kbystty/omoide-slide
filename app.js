/* 思い出スライド: 写真と問い掛けを大きく表示するだけのスライドショー。
 * 写真はiPadのIndexedDBにだけ保存し、外部へは送らない。
 * 問い掛けはファイル名から作る（例: "03_ここはどこでしょう？.jpg" → 並び順3、問い掛け「ここはどこでしょう？」）。
 */
'use strict';

const VERSION = '2026-12-26c';
const DB_NAME = 'omoide-slide';
const STORE = 'slides';
const PREF_KEY = 'omoide-slide-prefs';
const LONG_PRESS_MS = 3000;
const SETTINGS_IDLE_MS = 3 * 60 * 1000;
const MAX_EDGE = 2048;

const $ = (id) => document.getElementById(id);

/* ---------- 設定値 ---------- */
const prefs = Object.assign({ auto: false, interval: 20, order: 'num', size: 'l' },
  safeJSON(localStorage.getItem(PREF_KEY)));
function safeJSON(s) { try { return JSON.parse(s) || {}; } catch (e) { return {}; } }
function savePrefs() { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); }

/* ---------- IndexedDB ---------- */
let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'key' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let result;
    const r = fn(store);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}
const dbAll = () => tx('readonly', (s) => s.getAll());
const dbPut = (rec) => tx('readwrite', (s) => s.put(rec));
const dbDel = (key) => tx('readwrite', (s) => s.delete(key));
const dbClear = () => tx('readwrite', (s) => s.clear());

/* ---------- ファイル名 → 並び順と問い掛け ---------- */
function parseName(rawName) {
  const name = String(rawName || '').normalize('NFC');
  let base = name.replace(/\.[^.]+$/, '');
  const m = base.match(/^\s*(\d+)/);
  const num = m ? parseInt(m[1], 10) : null;
  base = base.replace(/^\s*\d+[\s_\-.．、・　]*/, '');
  // カメラが付けた名前（IMG_1234 など）は問い掛けとして出さない
  if (/^(img|dsc|dscn|dscf|pxl|mvimg|photo|image|screenshot|p)[\s_\-]?\d+/i.test(base)) base = '';
  const question = base.replace(/／/g, '\n').trim();
  const key = num !== null ? 'n:' + num : 'f:' + name;
  return { key, num, name, question };
}

function sortSlides(list) {
  return list.sort((a, b) => {
    if (a.num !== null && b.num !== null && a.num !== b.num) return a.num - b.num;
    if (a.num !== null && b.num === null) return -1;
    if (a.num === null && b.num !== null) return 1;
    return a.name.localeCompare(b.name, 'ja', { numeric: true });
  });
}

/* ---------- 画像を縮めて保存（iPadの容量とメモリのため） ---------- */
function isImage(file) {
  return /^image\//.test(file.type) || /\.(jpe?g|png|heic|heif|webp|gif)$/i.test(file.name);
}
function loadViaImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { resolve({ src: img, w: img.naturalWidth, h: img.naturalHeight, done: () => URL.revokeObjectURL(url) }); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読めません')); };
    img.src = url;
  });
}
async function decode(file) {
  if (typeof createImageBitmap !== 'function') return loadViaImg(file); // iPadOS 14にはない
  try {
    const bmp = await createImageBitmap(file);
    return { src: bmp, w: bmp.width, h: bmp.height, done: () => bmp.close && bmp.close() };
  } catch (e) {
    return loadViaImg(file);
  }
}
async function shrink(file) {
  const im = await decode(file);
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(im.w, im.h));
    if (scale === 1 && file.type === 'image/jpeg' && file.size < 1.5 * 1024 * 1024) return file;
    const w = Math.round(im.w * scale), h = Math.round(im.h * scale);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(im.src, 0, 0, w, h);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.88));
    c.width = c.height = 0;
    if (!blob) throw new Error('画像を変換できません');
    return blob;
  } finally {
    im.done();
  }
}

async function importFiles(files, replaceAll) {
  const imgs = Array.from(files).filter(isImage);
  const progress = $('progress');
  if (!imgs.length) { progress.textContent = '写真が選ばれていません。'; return; }
  if (replaceAll) await dbClear();
  let ok = 0, ng = [];
  for (let i = 0; i < imgs.length; i++) {
    const f = imgs[i];
    progress.textContent = `取り込み中… ${i + 1} / ${imgs.length}`;
    try {
      const info = parseName(f.name);
      const blob = await shrink(f);
      await dbPut({ key: info.key, num: info.num, name: info.name, question: info.question, blob, added: Date.now() });
      ok++;
    } catch (e) {
      ng.push(f.name);
    }
  }
  progress.textContent = `${ok}枚を取り込みました。` + (ng.length ? ` 読めなかった写真: ${ng.join('、')}` : '');
  await reload();
  renderList();
}

/* ---------- スライド表示 ---------- */
let slides = [];
let order = [];
let pos = 0;
let front = 'imgA';
let currentUrl = null;
let autoTimer = null;
let lastNav = 0;

async function reload() {
  const all = await dbAll();
  slides = sortSlides(all);
  makeOrder();
  pos = Math.min(pos, Math.max(order.length - 1, 0));
  show(true);
}

function makeOrder() {
  order = slides.map((_, i) => i);
  if (prefs.order === 'shuffle') {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  }
}

function show(instant) {
  const band = $('band'), q = $('question');
  document.body.classList.toggle('single', slides.length <= 1);
  if (!slides.length) {
    $('imgA').classList.remove('on'); $('imgB').classList.remove('on');
    band.className = 'empty';
    q.textContent = 'まだ写真がありません。\n家族の方へ: 画面の左上を3秒押し続けると設定が開きます。そこで写真を取り込んでください。';
    $('count').textContent = '';
    return;
  }
  const s = slides[order[pos]];
  const back = front === 'imgA' ? 'imgB' : 'imgA';
  const url = URL.createObjectURL(s.blob);
  const nextImg = $(back), oldImg = $(front);
  const old = currentUrl;
  nextImg.onload = () => {
    nextImg.classList.add('on');
    oldImg.classList.remove('on');
    setTimeout(() => { if (old) URL.revokeObjectURL(old); }, instant ? 0 : 1200);
  };
  nextImg.onerror = () => { oldImg.classList.remove('on'); };
  nextImg.src = url;
  currentUrl = url;
  front = back;
  band.className = s.question ? '' : 'blank';
  q.textContent = s.question || '';
  $('count').textContent = `${pos + 1} / ${slides.length}`;
  scheduleAuto();
}

function go(step) {
  if (!slides.length) return;
  const now = Date.now();
  if (now - lastNav < 400) return; // 押し間違い（二度押し）を無視
  lastNav = now;
  pos = (pos + step + order.length) % order.length;
  if (pos === 0 && step > 0 && prefs.order === 'shuffle') makeOrder();
  show(false);
}

function scheduleAuto() {
  clearTimeout(autoTimer);
  if (prefs.auto && slides.length > 1 && !document.body.classList.contains('setting')) {
    autoTimer = setTimeout(() => { lastNav = 0; go(1); }, prefs.interval * 1000);
  }
}

/* ---------- 画面の左半分・右半分 ---------- */
function bindZone(el, step) {
  el.addEventListener('pointerdown', (e) => { if (e.isPrimary) el.classList.add('pressed'); });
  el.addEventListener('pointerup', (e) => {
    el.classList.remove('pressed');
    if (e.isPrimary) go(step);
  });
  el.addEventListener('pointercancel', () => el.classList.remove('pressed'));
  el.addEventListener('pointerleave', () => el.classList.remove('pressed'));
  el.addEventListener('click', (e) => e.preventDefault());
}
bindZone($('prevZone'), -1);
bindZone($('nextZone'), 1);

/* ---------- 左上の長押しで設定を開く ---------- */
(function () {
  const corner = $('corner'), ring = $('ring');
  let start = 0, raf = 0, opened = false;
  function tick() {
    const p = Math.min(100, (Date.now() - start) / LONG_PRESS_MS * 100);
    if (Date.now() - start > 400) ring.classList.add('show');
    ring.style.setProperty('--p', p);
    if (p >= 100) { opened = true; stop(); openSettings(); return; }
    raf = requestAnimationFrame(tick);
  }
  function stop() { cancelAnimationFrame(raf); start = 0; ring.classList.remove('show'); ring.style.setProperty('--p', 0); }
  corner.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary) return;
    opened = false; start = Date.now(); raf = requestAnimationFrame(tick);
  });
  corner.addEventListener('pointerup', () => {
    const short = start && Date.now() - start < 400;
    stop();
    if (short && !opened) go(-1); // 短く押しただけなら、左半分と同じく「まえ」
  });
  corner.addEventListener('pointercancel', stop);
  corner.addEventListener('pointerleave', stop);
  corner.addEventListener('contextmenu', (e) => e.preventDefault());
})();
document.addEventListener('contextmenu', (e) => { if (!document.body.classList.contains('setting')) e.preventDefault(); });
document.addEventListener('gesturestart', (e) => e.preventDefault()); // ピンチで拡大しない

/* ---------- 設定画面 ---------- */
let idleTimer = null;
function openSettings() {
  document.documentElement.classList.add('setting');
  document.body.classList.add('setting');
  clearTimeout(autoTimer);
  window.scrollTo(0, 0);
  syncSegs();
  renderList();
  bumpIdle();
}
function closeSettings() {
  document.documentElement.classList.remove('setting');
  document.body.classList.remove('setting');
  window.scrollTo(0, 0);
  clearTimeout(idleTimer);
  revokeThumbs();
  show(true);
}
function bumpIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(closeSettings, SETTINGS_IDLE_MS); // 開いたまま放置されたらスライドに戻る
}
['pointerdown', 'keydown'].forEach((ev) => $('settings').addEventListener(ev, bumpIdle, true));
window.addEventListener('scroll', () => { if (document.body.classList.contains('setting')) bumpIdle(); }, { passive: true });
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeSettings));

function seg(id, key, conv) {
  const el = $(id);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    prefs[key] = conv(b.dataset.v);
    savePrefs();
    applyPrefs();
    syncSegs();
  });
}
seg('autoSeg', 'auto', (v) => v === 'on');
seg('intervalSeg', 'interval', (v) => parseInt(v, 10));
seg('orderSeg', 'order', (v) => v);
seg('sizeSeg', 'size', (v) => v);
function syncSegs() {
  const cur = { autoSeg: prefs.auto ? 'on' : 'off', intervalSeg: String(prefs.interval), orderSeg: prefs.order, sizeSeg: prefs.size };
  Object.keys(cur).forEach((id) => {
    $(id).querySelectorAll('button').forEach((b) => b.classList.toggle('sel', b.dataset.v === cur[id]));
  });
}
let lastOrder = prefs.order;
function applyPrefs() {
  document.body.classList.toggle('xl', prefs.size === 'xl');
  if (prefs.order !== lastOrder) { lastOrder = prefs.order; makeOrder(); pos = 0; }
}

let pendingReplace = false;
$('addBtn').addEventListener('click', () => { pendingReplace = false; $('fileInput').click(); });
$('replaceBtn').addEventListener('click', () => {
  if (slides.length && !confirm('今の写真を全部消して、これから選ぶ写真だけにします。よろしいですか？')) return;
  pendingReplace = true; $('fileInput').click();
});
$('fileInput').addEventListener('change', async (e) => {
  const files = e.target.files;
  if (files && files.length) await importFiles(files, pendingReplace);
  e.target.value = '';
});
$('clearBtn').addEventListener('click', async () => {
  if (!slides.length) return;
  if (!confirm(`取り込んだ写真${slides.length}枚を、このiPadから全部消します。よろしいですか？（Googleドライブの写真は消えません）`)) return;
  await dbClear();
  pos = 0;
  await reload();
  renderList();
});

let thumbUrls = [];
function revokeThumbs() { thumbUrls.forEach((u) => URL.revokeObjectURL(u)); thumbUrls = []; }
function renderList() {
  revokeThumbs();
  const list = $('list');
  list.textContent = '';
  $('listCount').textContent = `（${slides.length}枚）`;
  slides.forEach((s) => {
    const fig = document.createElement('figure');
    const img = document.createElement('img');
    const u = URL.createObjectURL(s.blob); thumbUrls.push(u); img.src = u;
    const cap = document.createElement('figcaption');
    cap.textContent = s.question || '（問い掛けなし）';
    const small = document.createElement('small'); small.textContent = s.name; cap.appendChild(small);
    const del = document.createElement('button');
    del.className = 'btn danger del'; del.textContent = 'この写真を消す';
    del.addEventListener('click', async () => {
      if (!confirm(`「${s.name}」をこのiPadから消します。よろしいですか？`)) return;
      await dbDel(s.key);
      await reload();
      renderList();
    });
    fig.append(img, cap, del);
    list.appendChild(fig);
  });
}

/* ---------- 画面を暗くしない・オフライン ---------- */
let wakeLock = null;
async function keepAwake() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 対応していなければ何もしない */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keepAwake(); scheduleAuto(); } });

const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
document.body.classList.toggle('browser', !standalone);
$('ver').textContent = ` 版: ${VERSION}`;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

applyPrefs();
reload().catch((e) => { $('question').textContent = '写真を読み込めませんでした: ' + e.message; });
keepAwake();
