/* =========================================================
   Stundenzettel – App-Logik (ohne Framework)
   Daten liegen lokal auf dem Gerät: Einträge in localStorage,
   Fotos in IndexedDB. Native Funktionen (Benachrichtigung,
   Teilen, Kamera) über Capacitor-Plugins, falls vorhanden.
   ========================================================= */
(() => {
'use strict';

/* ---------- Helfer ---------- */
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pad = n => String(n).padStart(2, '0');
const ic = n => `<svg class="ic"><use href="#i-${n}"/></svg>`;
const uid = () => (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

const cap = window.Capacitor;
const isNative = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
const plugin = name => (cap && cap.Plugins && cap.Plugins[name]) || null;

const store = {
  get(k, d){ try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v){ try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } }
};

/* ---------- Tagesarten ---------- */
const TYPES = {
  work:     { label:'Arbeit',         times:true  },
  rain:     { label:'Schlechtwetter', times:true  },
  vacation: { label:'Urlaub',         times:false },
  sick:     { label:'Krank',          times:false },
  holiday:  { label:'Feiertag',       times:false }
};
const TYPE_VAR = { work:'--c-work', rain:'--c-rain', vacation:'--c-vac', sick:'--c-sick', holiday:'--c-hol' };
const typeOf = e => (e && TYPES[e.type]) ? e.type : 'work';        // alte Einträge ohne "type" = Arbeit
const hasTimes = e => TYPES[typeOf(e)].times;

/* ---------- Datum / Zeit ---------- */
const WD = ['So','Mo','Di','Mi','Do','Fr','Sa'];
const iso = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m-1, d); };
const todayISO = () => iso(new Date());
const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
const mondayOf = s => addDays(s, -((parse(s).getDay() + 6) % 7));
const monthOf = s => s.slice(0, 7);
const addMonths = (m, n) => { const [y, mo] = m.split('-').map(Number); const d = new Date(y, mo-1+n, 1); return `${d.getFullYear()}-${pad(d.getMonth()+1)}`; };
const monthLabel = m => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo-1, 1).toLocaleDateString('de-DE', {month:'long', year:'numeric'}); };
const hhmm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dmy = s => { const [y, m, d] = s.split('-'); return `${d}.${m}.${y}`; };

// ISO-Kalenderwoche
const isoWeek = s => {
  const d = parse(s), thu = new Date(d);
  thu.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const wk1 = new Date(thu.getFullYear(), 0, 4);
  const week = 1 + Math.round(((thu - wk1) / 86400000 - 3 + ((wk1.getDay() + 6) % 7)) / 7);
  return { year: thu.getFullYear(), week };
};

const fmtNum = (h, dec = 1) => h.toLocaleString('de-DE', {minimumFractionDigits:dec, maximumFractionDigits:dec});
const fmtH = h => (h == null || isNaN(h)) ? '–' : fmtNum(h) + ' h';

const hoursBetween = (start, end, breakMin) => {
  if (!start || !end) return null;
  const [sh, sm] = start.split(':').map(Number), [eh, em] = end.split(':').map(Number);
  let mins = (eh*60 + em) - (sh*60 + sm);
  if (mins < 0) mins += 24*60;                     // über Mitternacht
  return Math.max(0, mins - (Number(breakMin) || 0)) / 60;
};
const entryHours = e => hasTimes(e) ? (hoursBetween(e.start, e.end, e.breakMin) || 0) : 0;

/* ---------- Zustand ---------- */
const KEY = 'stundenzettel.v1';                    // gleicher Schlüssel wie frühere Versionen
const SETTINGS_KEY = 'stundenzettel.settings';
const RUN_KEY = 'stundenzettel.running';
const SORT_KEY = 'stundenzettel.sort';
const REM_KEY = 'stundenzettel.reminder';
const MAX_PHOTOS = 3;

const DEFAULTS = { theme:'dark', monthGoal:160, dayGoal:8, breakMin:30, start:'07:00', end:'16:00' };
let settings = Object.assign({}, DEFAULTS, store.get(SETTINGS_KEY, {}));
let entries = store.get(KEY, []);
if (!Array.isArray(entries)) entries = [];
let running = store.get(RUN_KEY, null);            // { startedAt, loc } solange eingestempelt
let photos = new Map();                            // entryId -> [{id, entryId, data}]
let selDay = todayISO();
let hist = { month: monthOf(todayISO()), all: false, loc: '', newestFirst: (localStorage.getItem(SORT_KEY) !== 'asc') };
let statMonth = monthOf(todayISO());
let current = 'home';
let form = null;
let lastDeleted = null;

const persist = () => {
  if (store.set(KEY, entries)) return true;
  flash('msg', 'Speichern fehlgeschlagen (Speicher voll?)', false);
  return false;
};
const saveSettings = () => store.set(SETTINGS_KEY, settings);

/* ---------- Fotos: IndexedDB ---------- */
const idb = {
  db: null,
  open(){
    return new Promise(res => {
      try {
        const r = indexedDB.open('stundenzettel', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath:'id' });
        r.onsuccess = () => { this.db = r.result; res(true); };
        r.onerror = () => res(false);
      } catch { res(false); }
    });
  },
  op(mode, fn){
    return new Promise(res => {
      if (!this.db) return res(null);
      try {
        const q = fn(this.db.transaction('photos', mode).objectStore('photos'));
        q.onsuccess = () => res(q.result ?? true);
        q.onerror = () => res(null);
      } catch { res(null); }
    });
  },
  all(){ return this.op('readonly', s => s.getAll()).then(r => Array.isArray(r) ? r : []); },
  put(p){ return this.op('readwrite', s => s.put(p)); },
  del(id){ return this.op('readwrite', s => s.delete(id)); }
};

/* ---------- Meldungen ---------- */
function flash(id, text, ok){
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('ok', !!ok);
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.textContent = ''; }, 6000);
}
let toastTimer;
function toast(text, withUndo){
  $('toast-text').textContent = text;
  $('toast-undo').hidden = !withUndo;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), withUndo ? 6000 : 2400);
}

/* ---------- Design (Dunkel / Hell / Automatisch) ---------- */
function applyTheme(){
  let t = settings.theme;
  if (t === 'auto') t = (window.matchMedia && matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  const bg = t === 'light' ? '#e4e0d8' : '#15161b';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', bg);
  const SB = plugin('StatusBar');
  if (isNative && SB) {
    try {
      SB.setBackgroundColor({ color: bg }).catch(() => {});
      SB.setStyle({ style: t === 'light' ? 'LIGHT' : 'DARK' }).catch(() => {});
    } catch {}
  }
  document.querySelectorAll('[data-theme-set]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeSet === settings.theme)));
}
if (window.matchMedia) {
  const mq = matchMedia('(prefers-color-scheme: light)');
  (mq.addEventListener ? mq.addEventListener.bind(mq, 'change') : mq.addListener.bind(mq))(() => { if (settings.theme === 'auto') applyTheme(); });
}

/* ---------- Auswertung ---------- */
function monthStats(m){
  const list = entries.filter(e => e.date.startsWith(m));
  const s = { hours:0, count:list.length, workDays:new Set(), locs:new Map(), typeDays:{ work:new Set(), rain:new Set(), vacation:new Set(), sick:new Set(), holiday:new Set() } };
  for (const e of list) {
    const t = typeOf(e), h = entryHours(e);
    s.hours += h;
    s.typeDays[t].add(e.date);
    if (TYPES[t].times) {
      s.workDays.add(e.date);
      const name = (e.loc || '').trim() || '(ohne Ort)', k = name.toLowerCase();
      if (!s.locs.has(k)) s.locs.set(k, { name, hours:0, days:new Set() });
      const L = s.locs.get(k); L.hours += h; L.days.add(e.date);
    }
  }
  s.locList = [...s.locs.values()].sort((a, b) => b.hours - a.hours);
  return s;
}
const gauge = (val, goal) => `<div class="gauge"><i style="width:${goal > 0 ? Math.min(100, val/goal*100) : 0}%"></i></div>`;
const absChips = (s, only) => ['rain','vacation','sick','holiday']
  .filter(t => s.typeDays[t].size).map(t => `<span class="abs" style="--c:var(${TYPE_VAR[t]})"><i></i>${TYPES[t].label}<b>${s.typeDays[t].size}</b></span>`).join('');

/* ---------- Navigation ---------- */
const TABS = ['home', 'history', 'new', 'stats', 'settings'];
function go(name){
  if (current === 'new' && name !== 'new') cleanupFormPhotos();
  current = name;
  TABS.forEach(t => {
    $('view-' + t).classList.toggle('active', t === name);
    const b = $('nav-' + t);
    if (b && t !== 'new') b.classList.toggle('active', t === name);
  });
  refresh();
  window.scrollTo(0, 0);
}
function refresh(){
  renderTop();
  renderLocs();
  if (current === 'home') renderHome();
  else if (current === 'history') renderHistory();
  else if (current === 'stats') renderStats();
}
function renderTop(){
  const m = monthOf(todayISO());
  const short = new Date().toLocaleDateString('de-DE', { month:'short' });
  $('top-sum').innerHTML = `${esc(short)}<b>${fmtNum(monthStats(m).hours)} h</b>`;
}
function renderLocs(){
  const names = [...new Set(entries.map(e => (e.loc || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'de'));
  $('locs').innerHTML = names.map(n => `<option value="${esc(n)}">`).join('');
}

/* ---------- Start: Einstempeln ---------- */
let stampKey = '';
function renderStamp(force){
  const key = running ? 'run:' + running.startedAt : 'idle';
  if (!force && key === stampKey) return;
  stampKey = key;
  const box = $('stamp');
  box.classList.toggle('live', !!running);
  if (!running) {
    box.innerHTML = `
      <div class="stamp-row">
        <div><h2>Einstempeln</h2><p>Die Startzeit wird automatisch gespeichert.</p></div>
        <button class="stamp-btn" id="stamp-go" aria-label="Einstempeln">${ic('play')}</button>
      </div>
      <input type="text" id="stamp-loc" list="locs" autocomplete="off" placeholder="Baustelle / Einsatzort" aria-label="Einsatzort">`;
  } else {
    const s = new Date(running.startedAt);
    box.innerHTML = `
      <h2>Eingestempelt seit ${hhmm(s)} Uhr</h2>
      <div class="timer" id="timer" aria-live="off">00:00:00</div>
      <div class="stamp-loc">${running.loc ? esc(running.loc) : 'Kein Einsatzort angegeben'}</div>
      <button class="btn-primary" id="stamp-stop">${ic('stop')}Ausstempeln</button>
      <button class="link-btn" id="stamp-discard">Verwerfen</button>`;
    tick();
  }
}
function tick(){
  const t = $('timer');
  if (!t || !running) return;
  const s = Math.max(0, Math.floor((Date.now() - running.startedAt) / 1000));
  t.textContent = `${pad(Math.floor(s/3600))}:${pad(Math.floor(s%3600/60))}:${pad(s%60)}`;
}
setInterval(tick, 1000);

function stampIn(){
  const loc = ($('stamp-loc') && $('stamp-loc').value || '').trim();
  running = { startedAt: Date.now(), loc };
  store.set(RUN_KEY, running);
  renderStamp();
}
function stampOut(){
  const s = new Date(running.startedAt), n = new Date();
  const elapsedH = (n - s) / 3600000;
  openNew({ date: iso(s), loc: running.loc, start: hhmm(s), end: hhmm(n), brk: elapsedH > 6 ? settings.breakMin : 0, fromClock: true });
}
function stampDiscard(){
  running = null;
  store.set(RUN_KEY, null);
  renderStamp();
}
$('stamp').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'stamp-go') stampIn();
  if (b.id === 'stamp-stop') stampOut();
  if (b.id === 'stamp-discard') stampDiscard();
});

/* ---------- Start: Woche, Tag, Monat ---------- */
function entriesOn(d){ return entries.filter(e => e.date === d); }
const sortByStart = (a, b) => (a.start || '').localeCompare(b.start || '');

function renderHome(){
  renderStamp();
  const mon = mondayOf(selDay), today = todayISO();
  $('wk-title').textContent = monthLabel(monthOf(selDay));
  $('wk-kw').textContent = 'KW ' + isoWeek(selDay).week;
  let strip = '';
  for (let i = 0; i < 7; i++) {
    const d = addDays(mon, i), types = [...new Set(entriesOn(d).map(typeOf))].slice(0, 3);
    const dots = types.map(t => `<i style="color:var(${TYPE_VAR[t]});background:var(${TYPE_VAR[t]})"></i>`).join('');
    strip += `<button class="day-pill${d === selDay ? ' sel' : ''}${d === today ? ' today' : ''}" data-iso="${d}" aria-label="${esc(parse(d).toLocaleDateString('de-DE', {weekday:'long', day:'numeric', month:'long'}))}" aria-pressed="${d === selDay}">
      <span class="dn">${WD[parse(d).getDay()]}</span><span class="dd">${parse(d).getDate()}</span><span class="dots">${dots}</span></button>`;
  }
  $('week-strip').innerHTML = strip;

  const list = entriesOn(selDay).sort(sortByStart);
  $('day-title').textContent = parse(selDay).toLocaleDateString('de-DE', { weekday:'long', day:'numeric', month:'long' });
  const sum = list.reduce((s, e) => s + entryHours(e), 0);
  $('day-sum').textContent = sum > 0 ? fmtH(sum) : '';
  $('day-list').innerHTML = list.length
    ? list.map(e => entryCard(e, false)).join('')
    : `<div class="empty"><b>Kein Eintrag</b>Für diesen Tag ist noch nichts erfasst.</div>`;

  const m = monthOf(selDay), st = monthStats(m), goal = Number(settings.monthGoal) || 0;
  $('month-card').innerHTML = `
    <div class="mc-top">
      <div><h2>${esc(monthLabel(m))}</h2><span class="sub">${st.workDays.size} Arbeitstage</span></div>
      <div class="mc-num"><b>${fmtNum(st.hours)}</b><span>${goal ? ' / ' + fmtNum(goal, 0) + ' h' : ' h'}</span></div>
    </div>
    ${goal ? gauge(st.hours, goal) : ''}
    ${absChips(st) ? `<div class="abs-list" style="margin-top:14px">${absChips(st)}</div>` : ''}`;
}

/* ---------- Eintragskarte ---------- */
function entryCard(e, withDate){
  const t = typeOf(e), T = TYPES[t], h = entryHours(e), goal = Number(settings.dayGoal) || 8;
  const ph = photos.get(e.id) || [];
  const times = hasTimes(e);
  const pct = times ? Math.min(100, h / goal * 100) : 100;
  const title = times ? (e.loc || '–') : T.label;
  const subParts = [];
  if (times) subParts.push(`${esc(e.start)} – ${esc(e.end)} Uhr${e.breakMin ? ', ' + esc(e.breakMin) + ' Min. Pause' : ''}`);
  else if (e.loc) subParts.push(esc(e.loc));
  const d = parse(e.date);
  return `<article class="entry t-${t}" data-id="${esc(e.id)}">
    <div class="e-main">
      ${withDate ? `<div class="e-date">${pad(d.getDate())}.${pad(d.getMonth()+1)}.<span>${WD[d.getDay()]}</span></div>` : ''}
      <div class="e-body">
        ${t !== 'work' && times ? `<div class="badge"><i></i>${T.label}</div>` : ''}
        <div class="e-title">${esc(title)}</div>
        ${subParts.length ? `<div class="e-sub">${subParts.join('')}</div>` : ''}
        ${e.note ? `<div class="e-note">${esc(e.note)}</div>` : ''}
      </div>
      ${times ? `<div class="e-hours">${fmtNum(h)} h</div>` : ''}
    </div>
    <div class="bar" aria-hidden="true"><i style="width:${pct}%"></i></div>
    <div class="e-foot">
      <div class="thumbs">${ph.map(p => `<button class="thumb" data-photo="${esc(p.id)}" data-eid="${esc(e.id)}" aria-label="Foto ansehen"><img src="${p.data}" alt=""></button>`).join('')}</div>
      <div class="actions">
        <button class="ib" data-act="edit" data-id="${esc(e.id)}" aria-label="Bearbeiten">${ic('edit')}</button>
        <button class="ib danger" data-act="del" data-id="${esc(e.id)}" aria-label="Löschen">${ic('trash')}</button>
      </div>
    </div>
  </article>`;
}
function onEntryClick(ev){
  const b = ev.target.closest('[data-act],[data-photo]');
  if (!b) return;
  if (b.dataset.act === 'edit') editEntry(b.dataset.id);
  else if (b.dataset.act === 'del') deleteEntry(b.dataset.id);
  else if (b.dataset.photo) openPhoto(b.dataset.eid, b.dataset.photo);
}
$('day-list').addEventListener('click', onEntryClick);
$('log').addEventListener('click', onEntryClick);

$('week-strip').addEventListener('click', ev => {
  const b = ev.target.closest('[data-iso]');
  if (b) { selDay = b.dataset.iso; renderHome(); }
});
$('wk-prev').addEventListener('click', () => { selDay = addDays(selDay, -7); renderHome(); });
$('wk-next').addEventListener('click', () => { selDay = addDays(selDay, 7); renderHome(); });
$('wk-today').addEventListener('click', () => { selDay = todayISO(); renderHome(); });
$('add-day').addEventListener('click', () => openNew({ date: selDay }));
$('top-sum').addEventListener('click', () => { statMonth = monthOf(todayISO()); go('stats'); });

/* ---------- Verlauf ---------- */
function renderHistory(){
  $('h-month').textContent = hist.all ? 'Alle Monate' : monthLabel(hist.month);
  $('h-month').parentElement.classList.toggle('dim', hist.all);
  $('h-prev').disabled = $('h-next').disabled = hist.all;
  $('h-all').setAttribute('aria-pressed', String(hist.all));
  $('sort-btn').textContent = hist.newestFirst ? 'Neueste zuerst' : 'Älteste zuerst';

  const names = [...new Set(entries.filter(e => hasTimes(e)).map(e => (e.loc || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'de'));
  if (hist.loc && !names.some(n => n.toLowerCase() === hist.loc.toLowerCase())) hist.loc = '';
  $('h-loc').innerHTML = `<option value="">Alle Einsatzorte</option>` + names.map(n => `<option value="${esc(n)}"${n.toLowerCase() === hist.loc.toLowerCase() ? ' selected' : ''}>${esc(n)}</option>`).join('');

  let list = entries;
  if (!hist.all) list = list.filter(e => e.date.startsWith(hist.month));
  if (hist.loc) list = list.filter(e => (e.loc || '').trim().toLowerCase() === hist.loc.toLowerCase());
  const total = list.reduce((s, e) => s + entryHours(e), 0);
  $('h-summary').innerHTML = `${list.length} ${list.length === 1 ? 'Eintrag' : 'Einträge'}, <b>${fmtNum(total)} h</b> gesamt`;

  if (!list.length) {
    $('log').innerHTML = `<div class="empty"><b>Keine Einträge</b>${entries.length ? 'Für diese Auswahl gibt es nichts. Ändere Monat oder Einsatzort.' : 'Erfasse deinen ersten Arbeitstag mit dem + unten.'}</div>`;
    return;
  }
  const dir = hist.newestFirst ? -1 : 1;
  const sorted = [...list].sort((a, b) => dir * (a.date.localeCompare(b.date) || (a.start || '').localeCompare(b.start || '')));
  const weeks = new Map();
  for (const e of sorted) {
    const { year, week } = isoWeek(e.date), k = year + '-' + week;
    if (!weeks.has(k)) weeks.set(k, { year, week, items:[] });
    weeks.get(k).items.push(e);
  }
  let html = '';
  for (const w of weeks.values()) {
    const sum = w.items.reduce((s, e) => s + entryHours(e), 0);
    html += `<div class="week"><div class="week-top"><span class="label">KW ${pad(w.week)} – ${w.year}</span><span class="total">${fmtH(sum)}</span></div>${w.items.map(e => entryCard(e, true)).join('')}</div>`;
  }
  $('log').innerHTML = html;
}
$('h-prev').addEventListener('click', () => { hist.month = addMonths(hist.month, -1); renderHistory(); });
$('h-next').addEventListener('click', () => { hist.month = addMonths(hist.month, 1); renderHistory(); });
$('h-all').addEventListener('click', () => { hist.all = !hist.all; renderHistory(); });
$('h-loc').addEventListener('change', e => { hist.loc = e.target.value; renderHistory(); });
$('sort-btn').addEventListener('click', () => {
  hist.newestFirst = !hist.newestFirst;
  try { localStorage.setItem(SORT_KEY, hist.newestFirst ? 'desc' : 'asc'); } catch {}
  renderHistory();
});

/* ---------- Formular ---------- */
function renderTypeChips(){
  $('f-types').innerHTML = Object.entries(TYPES).map(([k, T]) =>
    `<button type="button" class="chip" data-type="${k}" style="--c:var(${TYPE_VAR[k]})" aria-pressed="${form.type === k}"><i></i>${T.label}</button>`).join('');
}
function setType(t){
  form.type = t;
  const times = TYPES[t].times;
  $('f-times').hidden = !times;
  $('f-loc-label').textContent = times ? 'Baustelle / Einsatzort' : 'Ort (optional)';
  renderTypeChips();
  updateDuration();
}
$('f-types').addEventListener('click', e => { const b = e.target.closest('[data-type]'); if (b) setType(b.dataset.type); });

function updateDuration(){
  $('f-duration').textContent = fmtH(hoursBetween($('f-start').value, $('f-end').value, $('f-break').value));
}
['f-start', 'f-end', 'f-break'].forEach(id => $(id).addEventListener('input', updateDuration));

function fillForm(o){
  $('f-date').value = o.date;
  $('f-loc').value = o.loc || '';
  $('f-start').value = o.start || '';
  $('f-end').value = o.end || '';
  $('f-break').value = o.brk ?? 0;
  $('f-note').value = o.note || '';
  $('form-title').textContent = form.isEdit ? 'Eintrag bearbeiten' : 'Neuer Eintrag';
  $('save-btn').textContent = form.isEdit ? 'Änderungen speichern' : 'Eintrag speichern';
  setType(form.type);
  renderFormPhotos();
  $('msg').textContent = '';
}
function openNew(o = {}){
  form = { id: uid(), isEdit:false, type: o.type || 'work', photos:[], orig:[], fromClock: !!o.fromClock };
  fillForm({ date: o.date || selDay, loc: o.loc, start: o.start || settings.start, end: o.end || settings.end, brk: o.brk ?? settings.breakMin });
  go('new');
}
function editEntry(id){
  const e = entries.find(x => x.id === id);
  if (!e) return;
  const ph = photos.get(id) || [];
  form = { id, isEdit:true, type: typeOf(e), photos:[...ph], orig: ph.map(p => p.id), fromClock:false };
  fillForm({ date:e.date, loc:e.loc, start: e.start || settings.start, end: e.end || settings.end, brk: e.breakMin ?? settings.breakMin, note:e.note });
  go('new');
}
function cancelForm(){
  cleanupFormPhotos();
  form = null;
  go('home');
}
$('cancel-btn').addEventListener('click', cancelForm);
$('nav-new').addEventListener('click', () => { if (current !== 'new') openNew({ date: selDay }); });

async function saveEntry(){
  const times = TYPES[form.type].times;
  const e = {
    id: form.id, type: form.type, date: $('f-date').value, loc: $('f-loc').value.trim(),
    start: times ? $('f-start').value : '', end: times ? $('f-end').value : '',
    breakMin: times ? (Number($('f-break').value) || 0) : 0, note: $('f-note').value.trim()
  };
  if (!e.date || (times && (!e.loc || !e.start || !e.end))) {
    flash('msg', times ? 'Bitte Datum, Ort, Beginn und Ende ausfüllen.' : 'Bitte ein Datum wählen.', false);
    return;
  }
  const i = entries.findIndex(x => x.id === e.id);
  if (i >= 0) entries[i] = e; else entries.push(e);
  if (!persist()) return;

  // Fotos: entfernte löschen, aktuelle übernehmen (neue liegen schon in IndexedDB)
  const keep = new Set(form.photos.map(p => p.id));
  for (const p of (photos.get(e.id) || [])) if (!keep.has(p.id)) await idb.del(p.id);
  if (form.photos.length) photos.set(e.id, [...form.photos]); else photos.delete(e.id);
  form.orig = form.photos.map(p => p.id);

  if (form.fromClock) { running = null; store.set(RUN_KEY, null); stampKey = ''; }
  selDay = e.date;
  form = null;
  go('home');
  toast('Eintrag gespeichert');
}
$('save-btn').addEventListener('click', saveEntry);

function deleteEntry(id){
  const e = entries.find(x => x.id === id);
  if (!e) return;
  lastDeleted = { entry: e, photos: photos.get(id) || null };
  entries = entries.filter(x => x.id !== id);
  photos.delete(id);                               // bleibt in IndexedDB, falls "Rückgängig"
  persist();
  refresh();
  toast('Eintrag gelöscht', true);
}
$('toast-undo').addEventListener('click', () => {
  if (!lastDeleted) return;
  entries.push(lastDeleted.entry);
  if (lastDeleted.photos) photos.set(lastDeleted.entry.id, lastDeleted.photos);
  lastDeleted = null;
  persist();
  refresh();
  toast('Eintrag wiederhergestellt');
});

/* ---------- Fotos ---------- */
function renderFormPhotos(){
  $('f-photos').innerHTML = form.photos.map(p =>
    `<div class="ph"><img src="${p.data}" alt="Foto"><button type="button" data-rm="${esc(p.id)}" aria-label="Foto entfernen">${ic('close')}</button></div>`).join('')
    + (form.photos.length < MAX_PHOTOS ? `<button type="button" class="ph-add" id="ph-add" aria-label="Foto hinzufügen">${ic('camera')}</button>` : '');
}
$('f-photos').addEventListener('click', e => {
  const rm = e.target.closest('[data-rm]');
  if (rm) { form.photos = form.photos.filter(p => p.id !== rm.dataset.rm); renderFormPhotos(); return; }
  if (e.target.closest('#ph-add')) addPhoto();
});
function cleanupFormPhotos(){
  if (!form) return;
  const orig = new Set(form.orig);
  form.photos.filter(p => !orig.has(p.id)).forEach(p => idb.del(p.id));   // nicht gespeicherte neue Fotos verwerfen
}
function shrink(src, max = 1024, q = 0.72){
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => {
      const k = Math.min(1, max / Math.max(im.width, im.height)), c = document.createElement('canvas');
      c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      res(c.toDataURL('image/jpeg', q));
    };
    im.onerror = () => rej(new Error('Bild konnte nicht gelesen werden'));
    im.src = src;
  });
}
async function attachPhoto(src){
  const p = { id: uid(), entryId: form.id, data: await shrink(src) };
  form.photos.push(p);
  await idb.put(p);
  renderFormPhotos();
}
async function addPhoto(){
  if (form.photos.length >= MAX_PHOTOS) return flash('msg', 'Maximal 3 Fotos pro Eintrag.', false);
  const CAM = plugin('Camera');
  if (!(isNative && CAM)) { $('photo-file').click(); return; }
  try {
    const r = await CAM.getPhoto({ quality:75, width:1280, correctOrientation:true, resultType:'dataUrl', source:'PROMPT',
      promptLabelHeader:'Foto hinzufügen', promptLabelPhoto:'Aus der Galerie', promptLabelPicture:'Foto aufnehmen', promptLabelCancel:'Abbrechen' });
    if (r && r.dataUrl) await attachPhoto(r.dataUrl);
  } catch (e) {
    if (/cancel/i.test(String(e && e.message))) return;
    flash('msg', 'Foto fehlgeschlagen: ' + (e && e.message ? e.message : e), false);
  }
}
$('photo-file').addEventListener('change', ev => {
  const f = ev.target.files[0];
  ev.target.value = '';
  if (!f) return;
  const r = new FileReader();
  r.onload = () => attachPhoto(r.result).catch(() => flash('msg', 'Bild konnte nicht gelesen werden.', false));
  r.readAsDataURL(f);
});
function openPhoto(eid, pid){
  const p = (photos.get(eid) || []).find(x => x.id === pid);
  if (!p) return;
  $('lb-img').src = p.data;
  $('lightbox').hidden = false;
}
const closePhoto = () => { $('lightbox').hidden = true; $('lb-img').removeAttribute('src'); };
$('lightbox').addEventListener('click', closePhoto);

/* ---------- Auswertung ---------- */
function renderStats(){
  $('s-month').textContent = monthLabel(statMonth);
  const s = monthStats(statMonth), goal = Number(settings.monthGoal) || 0;
  const rest = Math.max(0, goal - s.hours), avg = s.workDays.size ? s.hours / s.workDays.size : 0;
  $('s-summary').innerHTML = `
    <div class="mc-top">
      <div><h2>Gesamt</h2><span class="sub">${s.workDays.size} Arbeitstage, Ø ${fmtNum(avg)} h pro Tag</span></div>
      <div class="mc-num"><b>${fmtNum(s.hours)}</b><span>${goal ? ' / ' + fmtNum(goal, 0) + ' h' : ' h'}</span></div>
    </div>
    ${goal ? gauge(s.hours, goal) + `<p class="hint" style="margin:12px 0 0">${s.hours >= goal ? 'Monatsziel erreicht.' : 'Noch ' + fmtNum(rest) + ' h bis zum Monatsziel.'}</p>` : ''}`;
  const max = s.locList.length ? s.locList[0].hours : 0;
  $('s-locs').innerHTML = s.locList.length
    ? s.locList.map(L => `<div class="stat-row"><div class="stat-top"><span class="l">${esc(L.name)}</span><span class="r">${L.days.size} ${L.days.size === 1 ? 'Tag' : 'Tage'}<b>${fmtNum(L.hours)} h</b></span></div>${gauge(L.hours, max)}</div>`).join('')
    : `<div class="empty" style="margin-top:0"><b>Keine Arbeitszeiten</b>In diesem Monat ist noch nichts erfasst.</div>`;
  const abs = absChips(s);
  $('s-abs-card').hidden = !abs;
  $('s-abs').innerHTML = abs;
}
$('s-prev').addEventListener('click', () => { statMonth = addMonths(statMonth, -1); renderStats(); });
$('s-next').addEventListener('click', () => { statMonth = addMonths(statMonth, 1); renderStats(); });

/* ---------- Dateien teilen (PDF, CSV, Sicherung) ---------- */
async function shareFile(name, data, binary){
  const FS = plugin('Filesystem'), SH = plugin('Share');
  if (isNative && FS && SH) {
    await FS.writeFile(binary ? { path:name, data, directory:'CACHE' } : { path:name, data, directory:'CACHE', encoding:'utf8' });
    const { uri } = await FS.getUri({ path:name, directory:'CACHE' });
    await SH.share({ title:name, files:[uri], dialogTitle:'Teilen oder speichern' });
  } else {                                         // Browser: normaler Download
    let blob;
    if (binary) { const bin = atob(data), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); blob = new Blob([u]); }
    else blob = new Blob([data]);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  }
}
const isCancel = e => /cancel/i.test(String(e && e.message));
const sortAsc = (a, b) => a.date.localeCompare(b.date) || (a.start || '').localeCompare(b.start || '');

/* ---------- PDF ---------- */
async function exportPDF(month){
  const list = entries.filter(e => e.date.startsWith(month)).sort(sortAsc);
  if (!list.length) return flash('x-msg', 'In diesem Monat gibt es keine Einträge.', false);
  const J = window.jspdf && window.jspdf.jsPDF;
  if (!J) return flash('x-msg', 'PDF-Bibliothek nicht geladen.', false);
  try {
    const st = monthStats(month), doc = new J({ unit:'mm', format:'a4' });
    const M = 15, R = 195, X = { date:M, loc:M+24, start:M+104, end:M+122, brk:M+140 };
    const ink = () => doc.setTextColor(38, 40, 43), gray = () => doc.setTextColor(110, 114, 122);
    doc.setFillColor(232, 96, 12); doc.rect(0, 0, 210, 6, 'F');
    doc.setFont('helvetica', 'bold'); doc.setFontSize(22); ink(); doc.text('Stundenzettel', M, 21);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(12); gray(); doc.text(monthLabel(month), M, 28);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(16); ink(); doc.text(fmtNum(st.hours, 2) + ' Std.', R, 21, { align:'right' });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(10); gray(); doc.text('Gesamtstunden', R, 28, { align:'right' });

    let y = 38;
    const head = () => {
      doc.setFillColor(38, 40, 43); doc.rect(M-2, y, R-M+4, 8, 'F');
      doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.setTextColor(255, 255, 255);
      doc.text('Datum', X.date, y+5.4); doc.text('Einsatzort / Art', X.loc, y+5.4);
      doc.text('Beginn', X.start, y+5.4); doc.text('Ende', X.end, y+5.4); doc.text('Pause', X.brk, y+5.4);
      doc.text('Std.', R, y+5.4, { align:'right' });
      y += 8;
    };
    head();
    list.forEach((e, i) => {
      const t = typeOf(e), T = TYPES[t], times = T.times;
      const title = times ? (e.loc || '') : T.label + (e.loc ? ' - ' + e.loc : '');
      doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
      const lines = doc.splitTextToSize(title, 76).slice(0, 2);
      doc.setFontSize(8.5);
      const notes = e.note ? doc.splitTextToSize(e.note, 76).slice(0, 2) : [];
      const h = 3 + lines.length * 4.6 + notes.length * 3.9 + 2;
      if (y + h > 272) { doc.addPage(); y = 18; head(); }
      if (i % 2 === 0) { doc.setFillColor(244, 241, 234); doc.rect(M-2, y, R-M+4, h, 'F'); }
      const d = parse(e.date), base = y + 5;
      doc.setFont('helvetica', 'normal'); doc.setFontSize(10); ink();
      doc.text(`${WD[d.getDay()]} ${pad(d.getDate())}.${pad(d.getMonth()+1)}.`, X.date, base);
      lines.forEach((l, k) => doc.text(l, X.loc, base + k*4.6));
      if (times) {
        doc.text(e.start || '-', X.start, base); doc.text(e.end || '-', X.end, base);
        doc.text(e.breakMin ? e.breakMin + ' Min.' : '-', X.brk, base);
        doc.setFont('helvetica', 'bold'); doc.text(fmtNum(entryHours(e), 2), R, base, { align:'right' });
      } else { gray(); doc.text('-', R, base, { align:'right' }); ink(); }
      if (notes.length) { doc.setFont('helvetica', 'italic'); doc.setFontSize(8.5); gray(); notes.forEach((l, k) => doc.text(l, X.loc, base + lines.length*4.6 + k*3.9 - 0.4)); ink(); }
      y += h;
    });
    if (y > 250) { doc.addPage(); y = 18; }
    y += 4;
    doc.setDrawColor(232, 96, 12); doc.setLineWidth(0.6); doc.line(M-2, y, R+2, y);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(12); ink();
    doc.text('Summe', X.brk - 18, y + 8); doc.text(fmtNum(st.hours, 2) + ' Std.', R, y + 8, { align:'right' });
    const parts = [`Arbeitstage: ${st.workDays.size}`];
    ['rain', 'vacation', 'sick', 'holiday'].forEach(t => { if (st.typeDays[t].size) parts.push(`${TYPES[t].label}: ${st.typeDays[t].size}`); });
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5); gray(); doc.text(parts.join('   |   '), M, y + 8);

    const n = doc.getNumberOfPages(), created = dmy(todayISO());
    for (let p = 1; p <= n; p++) {
      doc.setPage(p); doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); gray();
      doc.text(`Erstellt am ${created}`, M, 289); doc.text(`Seite ${p} von ${n}`, R, 289, { align:'right' });
    }
    const name = `Stundenzettel-${month}.pdf`;
    if (isNative) await shareFile(name, doc.output('datauristring').split(',')[1], true);
    else doc.save(name);
    flash('x-msg', 'PDF erstellt.', true);
  } catch (e) {
    if (isCancel(e)) return;
    flash('x-msg', 'PDF fehlgeschlagen: ' + (e && e.message ? e.message : e), false);
  }
}

/* ---------- CSV (Excel, deutsches Format) ---------- */
async function exportCSV(month){
  const list = entries.filter(e => e.date.startsWith(month)).sort(sortAsc);
  if (!list.length) return flash('x-msg', 'In diesem Monat gibt es keine Einträge.', false);
  const cell = v => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = "'" + s;           // keine Excel-Formeln aus Freitext
    return /[;"\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const num = h => h.toFixed(2).replace('.', ',');
  const rows = [['Datum', 'Wochentag', 'Art', 'Einsatzort', 'Beginn', 'Ende', 'Pause (Min)', 'Stunden', 'Notiz']];
  let total = 0;
  list.forEach(e => {
    const h = entryHours(e); total += h;
    rows.push([dmy(e.date), WD[parse(e.date).getDay()], TYPES[typeOf(e)].label, e.loc || '', e.start || '', e.end || '', hasTimes(e) ? (e.breakMin || 0) : '', hasTimes(e) ? num(h) : '', e.note || '']);
  });
  rows.push(['', '', '', '', '', '', 'Summe', num(total), '']);
  const csv = '﻿' + rows.map(r => r.map(cell).join(';')).join('\r\n');
  try {
    await shareFile(`Stundenzettel-${month}.csv`, csv, false);
    flash('x-msg', 'CSV erstellt.', true);
  } catch (e) {
    if (isCancel(e)) return;
    flash('x-msg', 'CSV fehlgeschlagen: ' + (e && e.message ? e.message : e), false);
  }
}
$('x-pdf').addEventListener('click', () => exportPDF(statMonth));
$('x-csv').addEventListener('click', () => exportCSV(statMonth));

/* ---------- Einstellungen ---------- */
function renderSettings(){
  $('set-goal').value = settings.monthGoal;
  $('set-daygoal').value = settings.dayGoal;
  $('set-start').value = settings.start;
  $('set-end').value = settings.end;
  $('set-break').value = settings.breakMin;
  applyTheme();
}
document.querySelectorAll('[data-theme-set]').forEach(b => b.addEventListener('click', () => {
  settings.theme = b.dataset.themeSet; saveSettings(); applyTheme();
}));
[['set-goal','monthGoal',Number], ['set-daygoal','dayGoal',Number], ['set-start','start',String], ['set-end','end',String], ['set-break','breakMin',Number]].forEach(([id, key, cast]) => {
  $(id).addEventListener('change', e => {
    const v = e.target.value;
    if (v === '' || (cast === Number && isNaN(Number(v)))) { e.target.value = settings[key]; return; }
    settings[key] = cast(v); saveSettings(); refresh();
  });
});

/* ---------- Erinnerung (lokale Benachrichtigungen) ---------- */
const REM_DEFAULT = { on:false, time:'16:00', days:[1,2,3,4,5] };       // 1 = Montag … 7 = Sonntag
const DAYS = [['Mo',1], ['Di',2], ['Mi',3], ['Do',4], ['Fr',5], ['Sa',6], ['So',7]];
const NOTIF_BASE = 100;
const capWeekday = d => (d % 7) + 1;                                      // Capacitor: 1 = Sonntag … 7 = Samstag
let rem = Object.assign({}, REM_DEFAULT, store.get(REM_KEY, {}));
const saveRem = () => store.set(REM_KEY, rem);

function renderRem(){
  $('rem-on').checked = rem.on;
  $('rem-time').value = rem.time;
  $('rem-hint').hidden = isNative;
  $('rem-days').innerHTML = DAYS.map(([n, d]) => `<button type="button" class="day-chip${rem.days.includes(d) ? ' on' : ''}" data-d="${d}" aria-pressed="${rem.days.includes(d)}">${n}</button>`).join('');
}
async function ensurePermission(LN){
  const cur = await LN.checkPermissions();
  if (cur.display === 'granted') return true;
  return (await LN.requestPermissions()).display === 'granted';
}
async function applyReminder(feedback){
  const LN = plugin('LocalNotifications');
  if (!isNative || !LN) { if (feedback) flash('rem-msg', 'Nur in der installierten App verfügbar.', false); return; }
  try {
    await LN.cancel({ notifications: [1,2,3,4,5,6,7].map(d => ({ id: NOTIF_BASE + d })) });   // immer von vorn: keine Doppelten
    if (!rem.on || !rem.days.length) {
      if (feedback) flash('rem-msg', rem.on ? 'Bitte mindestens einen Wochentag wählen.' : 'Erinnerung ausgeschaltet.', !rem.on);
      return;
    }
    if (!(await ensurePermission(LN))) {
      rem.on = false; saveRem(); renderRem();
      flash('rem-msg', 'Benachrichtigungen sind blockiert. Bitte in den Android-Einstellungen der App erlauben.', false);
      return;
    }
    const [hour, minute] = rem.time.split(':').map(Number);
    await LN.schedule({ notifications: rem.days.map(d => ({
      id: NOTIF_BASE + d, title:'Stundenzettel', body:'Arbeitszeit und Einsatzort eintragen',
      schedule: { on:{ weekday: capWeekday(d), hour, minute }, allowWhileIdle:true }
    })) });
    if (feedback) {
      const names = DAYS.filter(([, d]) => rem.days.includes(d)).map(([n]) => n).join(', ');
      flash('rem-msg', `Erinnerung aktiv: ${names} um ${rem.time} Uhr.`, true);
    }
  } catch (e) {
    flash('rem-msg', 'Erinnerung fehlgeschlagen: ' + (e && e.message ? e.message : e), false);
  }
}
$('rem-on').addEventListener('change', e => { rem.on = e.target.checked; saveRem(); applyReminder(true); });
$('rem-time').addEventListener('change', e => { if (e.target.value) { rem.time = e.target.value; saveRem(); applyReminder(true); } });
$('rem-days').addEventListener('click', e => {
  const b = e.target.closest('.day-chip');
  if (!b) return;
  const d = Number(b.dataset.d);
  rem.days = rem.days.includes(d) ? rem.days.filter(x => x !== d) : [...rem.days, d].sort();
  saveRem(); renderRem(); applyReminder(true);
});
$('rem-test').addEventListener('click', async () => {
  const LN = plugin('LocalNotifications');
  if (!isNative || !LN) return flash('rem-msg', 'Nur in der installierten App verfügbar.', false);
  try {
    if (!(await ensurePermission(LN))) return flash('rem-msg', 'Benachrichtigungen sind blockiert.', false);
    await LN.schedule({ notifications: [{ id:199, title:'Stundenzettel', body:'Test: So sieht die Erinnerung aus.',
      schedule:{ at:new Date(Date.now() + 5000), allowWhileIdle:true } }] });
    flash('rem-msg', 'Test gesendet – die Benachrichtigung erscheint in 5 Sekunden.', true);
  } catch (e) { flash('rem-msg', 'Test fehlgeschlagen: ' + (e && e.message ? e.message : e), false); }
});

/* ---------- Sicherung / Wiederherstellung ---------- */
async function exportBackup(){
  const photoObj = {};
  photos.forEach((list, id) => { photoObj[id] = list.map(p => ({ id:p.id, data:p.data })); });
  const payload = JSON.stringify({ app:'stundenzettel', version:2, exported:new Date().toISOString(), entries, photos:photoObj });
  try {
    await shareFile(`stundenzettel-sicherung-${todayISO()}.json`, payload, false);
    flash('bk-msg', `Sicherung erstellt (${entries.length} Einträge).`, true);
  } catch (e) {
    if (isCancel(e)) return;
    flash('bk-msg', 'Sicherung fehlgeschlagen: ' + (e && e.message ? e.message : e), false);
  }
}
function normalizeEntry(e){
  if (!e || !e.id || !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) return null;
  const type = TYPES[e.type] ? e.type : 'work', times = TYPES[type].times;
  const loc = typeof e.loc === 'string' ? e.loc : '';
  if (times && (!loc || !e.start || !e.end)) return null;
  return { id:String(e.id), type, date:e.date, loc, start: times ? String(e.start) : '', end: times ? String(e.end) : '',
           breakMin: times ? (Number(e.breakMin) || 0) : 0, note: typeof e.note === 'string' ? e.note : '' };
}
async function importBackup(file){
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data) ? data : data.entries;
    if (!Array.isArray(list)) throw new Error('format');
    const valid = list.map(normalizeEntry).filter(Boolean);
    if (!valid.length) throw new Error('empty');
    const byId = new Map(entries.map(e => [e.id, e]));
    let added = 0;
    valid.forEach(e => { if (!byId.has(e.id)) added++; byId.set(e.id, e); });   // Zusammenführen: nichts geht verloren
    entries = [...byId.values()];
    if (!persist()) return;
    let newPhotos = 0;
    if (data.photos && typeof data.photos === 'object') {
      for (const e of valid) {
        const incoming = Array.isArray(data.photos[e.id]) ? data.photos[e.id] : [];
        const have = photos.get(e.id) || [];
        for (const p of incoming) {
          if (!p || !p.id || typeof p.data !== 'string' || !p.data.startsWith('data:image/') || have.some(h => h.id === p.id) || have.length >= MAX_PHOTOS) continue;
          const rec = { id:String(p.id), entryId:e.id, data:p.data };
          have.push(rec); await idb.put(rec); newPhotos++;
        }
        if (have.length) photos.set(e.id, have);
      }
    }
    refresh();
    flash('bk-msg', `${valid.length} Einträge gelesen, ${added} neu hinzugefügt${newPhotos ? ', ' + newPhotos + ' Fotos' : ''}.`, true);
  } catch {
    flash('bk-msg', 'Datei konnte nicht gelesen werden. Bitte eine Sicherungsdatei wählen.', false);
  }
}
$('bk-export').addEventListener('click', exportBackup);
$('bk-import').addEventListener('click', () => $('bk-file').click());
$('bk-file').addEventListener('change', e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importBackup(f);
});

/* ---------- Navigation-Buttons, Zurück-Taste ---------- */
['home', 'history', 'stats', 'settings'].forEach(t => $('nav-' + t).addEventListener('click', () => go(t)));
const AppP = plugin('App');
if (isNative && AppP && AppP.addListener) {
  AppP.addListener('backButton', () => {
    if (!$('lightbox').hidden) closePhoto();
    else if (current === 'new') cancelForm();
    else if (current !== 'home') go('home');
    else AppP.exitApp();
  });
}

/* ---------- Start ---------- */
applyTheme();
renderSettings();
renderRem();
go('home');
if (rem.on) applyReminder(false);                  // Benachrichtigungen beim Start abgleichen

(async () => {
  await idb.open();
  const all = await idb.all();
  const ids = new Set(entries.map(e => e.id));
  for (const p of all) {
    if (!ids.has(p.entryId)) { idb.del(p.id); continue; }       // verwaiste Fotos (gelöschte Einträge) aufräumen
    if (!photos.has(p.entryId)) photos.set(p.entryId, []);
    photos.get(p.entryId).push(p);
  }
  refresh();
})();
})();
