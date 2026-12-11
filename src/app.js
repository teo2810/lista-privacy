// Liste Privacy v7 · organizzatore di famiglia. UI + orchestrazione.
// Struttura fissa: intestazione (icona della sezione · titolo · ＋ · impostazioni) + contenuto adattivo + navigazione a 5 voci (in basso o laterale).
// Nessun innerHTML con dati utente (solo textContent) -> niente XSS da liste condivise.
// Ogni lista (Spesa, Compiti, Premi, To-do, ...) e lo "spazio famiglia" (membri, calendario, spese, routine)
// sono stanze cifrate end-to-end: stessi record LWW, stesso sync a delta cifrati, stessa condivisione con #key=.
import { relay as defaultRelay } from '../config.js';
import {
  generateSecret, secretFromPassphrase, deriveKeys, randomBytes, b64uEncode, b64uDecode,
  encodeKeyToken, encodePassphraseToken, parseKeyToken, extractKeyToken, buildShareLink,
} from './crypto.js';
import { mergeStates, Clock, opSet, opDone, opDelete, opMeta, newItemId, visibleItems, getTitle, getField } from './merge.js';
import { openStore, newListRecord } from './store.js';
import { syncOnce, recordVersion } from './sync.js';
import { h } from './dom.js';
import { icon, starIcon, iconName, SECTION_ICONS } from './icons.js';
import { Liquid, MOTION } from './liquid.js';
import {
  SCREEN_COLORS, KINDS, FAMILY_KIND, PALETTE, EXPENSE_CATS, catColor, personColor, initial,
  ymd, hhmm, parseYmd, addDays, daysBetween, cap, longDate, shortDay, relDays, monthGrid, MONTHS, WEEKDAYS,
  formatEuro, parseEuro, checkAmount, whoShown, ADD_TYPES, defaultAddType, buildAdd, timerBanner, uniqueParts, familyView, premiView, monthExpenses, routineDone, nextEvent, demoData,
  NAV_SCREENS, ADD_TILES, defaultAddMode, pushNav, routineProgress, buildExport, parseExport, importMessage, routineHistory, routineLast, whenLabel, shortDate,
} from './family.js';

const $ = sel => document.querySelector(sel);
const app = $('#app');

let store;
let clock;
let relayUrl = defaultRelay;
const lists = new Map();      // id -> record stanza (in memoria, salvato su IndexedDB a ogni modifica)
const keyCache = new Map();   // id -> { key, roomId }
let familyId = null;          // stanza famiglia in cui scrivere
let demoLoaded = false;

// stato UI (solo in memoria)
let screen = 'oggi';          // oggi | liste | calendario | routine | spese | impostazioni
let prevScreen = 'oggi';      // dove torna l'ingranaggio quando si chiude Impostazioni
let setView = '';             // Impostazioni: '' | 'share' | 'persone' | 'dispositivi'
let shareRoom = null;         // stanza con link e chiave visibili (Impostazioni › Link e chiave)
let routineEdit = false;
let routineHist = null;       // v6: routine con il pannello storico aperto
let deviceId = '';
let currentId = null;         // lista aperta in "Liste" (null = griglia)
let shareOpen = false;
let notice = '';
let pendingJoin = null;       // { token, salt } in attesa di passphrase
let premiKid = null;
let premiEdit = false;
let calMonth = null;          // { y, m }
let calSel = null;            // 'YYYY-MM-DD'
let calWho = '';
let formOpen = '';
let formError = '';
let popId = null;             // missione appena spuntata (animazione 400 ms)
const progPrev = new Map();   // lista -> % avanzamento mostrato (la barra parte da lì)
const timers = new Map();     // routine id -> { end, left } (solo locale, non sincronizzato)

let syncing = false;
let syncTimer = null;
let syncState = 'local';      // local | syncing | ok | offline | error
let liquid = null;

// ---- Persistenza ------------------------------------------------------------

let saving = 0;
function track(promise) {
  saving++;
  document.documentElement.dataset.saving = String(saving);
  const done = () => { saving--; document.documentElement.dataset.saving = String(saving); };
  promise.then(done, e => { done(); console.error(e); });
  return promise;
}

async function persist(list) { lists.set(list.id, list); await track(store.putList(list)); }

function commit(id, fn) {
  if (!lists.has(id)) return null;
  const prev = lists.get(id);
  const next = fn(prev);
  if (next.state !== prev.state) next.updated = Date.now();
  lists.set(id, next);
  track(store.putList(next)).catch(() => {});
  return next;
}

async function keysFor(list) {
  if (!keyCache.has(list.id)) keyCache.set(list.id, await deriveKeys(b64uDecode(list.secret)));
  return keyCache.get(list.id);
}

let lastTs = 0;
function nextId() { lastTs = Math.max(Date.now(), lastTs + 1); return newItemId(lastTs); }

/** Applica operazioni a una stanza: ops = funzioni (state) => { state, record }. Segna i record come da sincronizzare. */
function applyOps(id, ops) {
  commit(id, l => {
    let state = l.state; const dirty = { ...l.dirty };
    for (const op of ops) { const r = op(state); state = r.state; dirty[r.record.id] = recordVersion(r.record); }
    return { ...l, state, dirty };
  });
}
function mutateIn(id, ...ops) { applyOps(id, ops); render(); scheduleSync(); }
function mutate(fn) { mutateIn(currentId, s => fn({ state: s })); }

// ---- Viste ---------------------------------------------------------------------

const listKind = l => getField(l.state, 'kind') || l.listKind || 'lista';
const isFamily = l => listKind(l) === FAMILY_KIND;
const userLists = () => [...lists.values()].filter(l => !isFamily(l)).sort((a, b) => a.created - b.created);
const familyRooms = () => [...lists.values()].filter(isFamily).sort((a, b) => a.created - b.created);
function family() { return familyView(familyRooms().map(l => l.state)); }
function familyRoom() { return lists.get(familyId) && isFamily(lists.get(familyId)) ? lists.get(familyId) : familyRooms()[0] || null; }
function listLabel(l) { return getTitle(l.state) || l.title || 'Lista condivisa'; }
const now = () => new Date();

// ---- Sync --------------------------------------------------------------------

// v5: lo stato dei dati vive solo in Impostazioni (riga «Solo locale»); html[data-sync] lo espone anche ai test.
const STATUS = {
  local: ['Attivo', 'Solo locale', 'Dati solo su questo dispositivo'],
  syncing: ['Sync…', 'Sincronizzazione cifrata', 'Sul relay passano solo dati cifrati'],
  ok: ['Sincronizzato', 'Sincronizzazione cifrata', 'Sul relay passano solo dati cifrati'],
  offline: ['Offline', 'Sincronizzazione cifrata', 'Offline: le modifiche partono appena torni in linea'],
  error: ['Errore', 'Sincronizzazione cifrata', 'Errore di sincronizzazione: riprovo a breve'],
};
function statusChip() {
  const [txt] = STATUS[syncState];
  return h('span', { id: 'status', class: 'stchip st-' + syncState, role: 'status', 'data-state': syncState }, txt);
}
function setStatus(s) {
  syncState = s;
  document.documentElement.dataset.sync = s;
  const el = $('#status');
  if (el) el.replaceWith(statusChip());
}

function scheduleSync(delay = 400) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncAll(), delay);
}

async function syncAll() {
  if (syncing) { scheduleSync(800); return; }
  if (!relayUrl) { setStatus('local'); return; }
  if (!navigator.onLine) { setStatus('offline'); return; }
  syncing = true;
  setStatus('syncing');
  let failed = null;
  try {
    for (const l of [...lists.values()]) {
      if (!lists.has(l.id)) continue;
      const { key, roomId } = await keysFor(l);
      const before = JSON.stringify(lists.get(l.id).state) + String(!!lists.get(l.id).syncChecked);
      try {
        await syncOnce({
          relay: relayUrl, roomId, key,
          getList: () => lists.get(l.id),
          commit: fn => commit(l.id, fn),
          observe: t => clock.observe(t),
        });
      } catch (e) { failed = e; continue; }
      commit(l.id, x => (x.syncChecked ? x : { ...x, syncChecked: true }));
      const after = JSON.stringify(lists.get(l.id).state) + String(!!lists.get(l.id).syncChecked);
      if (before !== after) {
        const cur = lists.get(l.id);
        if (cur.joined && isFamily(cur) && familyId !== cur.id) { familyId = cur.id; store.setMeta('familyId', cur.id); }
        render();
      }
    }
  } finally { syncing = false; }
  if (failed) setStatus(failed instanceof TypeError || failed.name === 'AbortError' ? 'offline' : 'error');
  else setStatus('ok');
}

// ---- Azioni --------------------------------------------------------------------

async function createRoom({ title, passphrase = '', kind = 'lista' }) {
  let secret, ck = 'key', salt = null;
  if (passphrase) {
    const s = randomBytes(16);
    secret = await secretFromPassphrase(passphrase, s);
    ck = 'passphrase'; salt = b64uEncode(s);
  } else secret = generateSecret();
  const { roomId } = await deriveKeys(secret);
  await persist({ ...newListRecord({ id: roomId, secret: b64uEncode(secret), kind: ck, salt, title }), listKind: kind });
  applyOps(roomId, [s => opMeta(s, clock, { title, kind })]);
  return roomId;
}

async function createList(title, passphrase, kind) {
  const id = await createRoom({ title, passphrase, kind });
  closeAdd(true);
  openList(id);
  scheduleSync(100);
}

async function ensureFamily() {
  const f = familyRoom();
  if (f) return f.id;
  const id = await createRoom({ title: 'Famiglia', kind: FAMILY_KIND });
  familyId = id; await store.setMeta('familyId', id);
  return id;
}
async function famMutate(...ops) { const id = await ensureFamily(); mutateIn(id, ...ops); }
const setRec = (id, fields) => s => opSet(s, clock, id, fields);

async function joinWithSecret(secret, kind, saltB64) {
  const { roomId } = await deriveKeys(secret);
  if (!lists.has(roomId)) {
    await persist({ ...newListRecord({ id: roomId, secret: b64uEncode(secret), kind, salt: saltB64, title: '' }), joined: true, syncChecked: false });
  }
  pendingJoin = null; notice = '';
  closeAdd(true);
  openList(roomId);
  scheduleSync(100);
}

async function joinFromInput(input, passphrase) {
  try {
    const p = parseKeyToken(extractKeyToken(input));
    if (p.type === 'key') return await joinWithSecret(p.secret, 'key', null);
    if (!passphrase) { pendingJoin = { token: input, salt: p.salt }; notice = ''; showJoin(); return; }
    const secret = await secretFromPassphrase(passphrase, p.salt);
    return await joinWithSecret(secret, 'passphrase', b64uEncode(p.salt));
  } catch {
    notice = 'Chiave non valida';
    showJoin();
  }
}
// «Unisciti» vive nella finestra «Aggiungi» (modo join): la mostra, anche quando arriva da un link #key=
function showJoin() {
  if (add && !$('#sheet').hidden) { add.mode = 'join'; add.error = notice; if (pendingJoin) add.v.join = pendingJoin.token; renderAdd(); $('#joinPass')?.focus(); return; }
  go('liste', null);
  openAdd('voce', null, { mode: 'join', join: pendingJoin ? pendingJoin.token : '' });
  add.error = notice; renderAdd(); $('#joinPass')?.focus();
}

function go(s, id) {
  if (s !== screen && !navBack) pushNav(navStack, screen);   // v7: scheda lasciata -> stack del tasto Indietro
  if (s !== screen) { formOpen = ''; formError = ''; routineHist = null; if (s === 'impostazioni') { prevScreen = screen; setView = ''; shareRoom = null; } }
  screen = s;
  if (id !== undefined) { currentId = id; shareOpen = false; premiEdit = false; }
  render();
  if (s !== 'oggi' || id !== undefined) app.scrollTop = 0;
}
function openList(id) { go('liste', id); }

async function loadDemo() {
  const d = demoData(now());
  for (const L of d.lists) {
    const id = await createRoom({ title: L.title, kind: L.kind });
    const ops = L.items.map(it => setRec(nextId(), { text: it.text, note: it.note || '', who: it.who || '', icon: it.icon || '', stars: it.stars || 0, done: !!it.done, del: false }));
    for (const k of L.kids || []) ops.push(setRec('kid_' + nextId(), { text: k.name, stars: k.stars }));
    if (L.goal) ops.push(s => opMeta(s, clock, { goal: L.goal, target: L.target }));
    applyOps(id, ops);
  }
  const fid = await ensureFamily();
  applyOps(fid, [
    ...d.members.map(m => setRec('m_' + nextId(), { text: m.name, color: m.color, kind: m.kind })),
    ...d.events.map(e => setRec('e_' + nextId(), { text: e.text, date: e.date, time: e.time, who: e.who, note: e.note || '' })),
    ...d.expenses.map(e => setRec('x_' + nextId(), { text: e.text, amount: e.amount, cat: e.cat, who: e.who, date: e.date })),
    ...d.routines.flatMap(r => { const rid = 'r_' + nextId();
      return [setRec(rid, { text: r.text, time: r.time, who: r.who, kind: r.kind, mins: r.mins || 0, icon: r.icon || '', note: r.note || '', date: r.date || '', gap: r.gap || 0 }),
        ...(r.history || []).map(x => setRec('h_' + nextId(), { rid, ts: x.ts, by: x.by || '', del: false }))]; }),
  ]);
  demoLoaded = true; await store.setMeta('demoLoaded', true);
  go('oggi', null);
  scheduleSync(200);
}

// ---- Pezzi di UI ------------------------------------------------------------------

const avatar = (name, members, cls = 'a22') => { const c = personColor(name, members); return h('div', { class: cls + ' ring', style: { background: c.bg, color: c.fg, '--pc': c.ring }, title: name }, initial(name)); };
const whoPill = (name, members) => h('span', { class: 'who' }, avatar(name, members, 'wa'), h('span', { class: 'wn' }, name));
const dot = color => h('span', { class: 'dot', style: { background: color } });
function whoOptions(members, sel = '', none = 'Nessuno') {
  return [h('option', { value: '' }, none), ...members.map(m => { const o = h('option', { value: m.name }, m.name); if (m.name === sel) o.selected = true; return o; })];
}
const field = (label, input) => h('label', { class: 'fl' }, h('span', { class: 'fll' }, label), input);
// v5: niente freccia nell'intestazione; il ritorno sta nel contenuto (le coordinate dell'intestazione non cambiano mai)
const crumb = (id, label, fn) => h('button', { id, class: 'crumb', type: 'button', onclick: fn }, icon('back', { size: 16, width: 2.8 }), label);

// ---- Oggi ---------------------------------------------------------------------

function listSummary(l) {
  const k = listKind(l);
  if (k === 'premi') { const pv = premiView(l.state); return pv.kids.length ? pv.kids.map(x => x.name + ' ' + x.stars).join(' · ') : 'Nessun bambino'; }
  const open = visibleItems(l.state).filter(i => !i.done).length;
  return k === 'spesa' || k === 'lista' ? open + (open === 1 ? ' voce' : ' voci') : open + ' ' + (KINDS[k] || KINDS.lista).open;
}
const shortEuro = cents => formatEuro(cents).replace(/,\d\d$/, '');

function renderOggi() {
  const t = now(), today = ymd(t);
  const fam = family();
  const ul = userLists();
  const openItems = ul.filter(l => listKind(l) !== 'premi').reduce((s, l) => s + visibleItems(l.state).filter(i => !i.done).length, 0);
  const evToday = fam.events.filter(e => e.date === today);
  const reminders = fam.routines.filter(r => r.kind === 'promemoria' && !routineDone(r, t)).length;
  const todo = fam.routines.filter(r => !routineDone(r, t)).length;
  const nx = nextEvent(fam.events, t);
  const badges = new Map();
  for (const l of ul) if (listKind(l) === 'premi') for (const k of premiView(l.state).kids) badges.set(k.name, (badges.get(k.name) || 0) + k.open);

  const wrap = h('div', { class: 'screen s-oggi' });
  const hero = h('section', { class: 'hero' },
    h('div', { class: 'hm' },
      h('div', { class: 'd' }, longDate(t)),
      h('h2', { class: 't' }, 'Oggi in famiglia'),
      h('div', { class: 'stats' },
        h('div', { class: 'st' }, h('span', { class: 'n num', id: 'statItems' }, String(openItems)), h('span', { class: 'l' }, 'voci nelle liste')),
        h('div', { class: 'st hi' }, h('span', { class: 'n num', id: 'statEvents' }, String(evToday.length)), h('span', { class: 'l' }, evToday.length === 1 ? 'evento oggi' : 'eventi oggi')),
        h('div', { class: 'st' }, h('span', { class: 'n num', id: 'statReminders' }, String(reminders)), h('span', { class: 'l' }, 'promemoria'))),
      h('div', { class: 'next', id: 'nextEvent' }, nx
        ? [dot(personColor(nx.who, fam.members).dot), h('span', {}, 'Prossimo · ' + (nx.date === today ? (nx.time || 'oggi') : shortDay(nx.date)) + ' ' + nx.text + (whoShown(nx) ? ' · ' + whoShown(nx) : ''))]
        : [dot('#B8A9C9'), h('span', {}, 'Nessun evento in arrivo')])));
  if (fam.members.length) {
    const hfam = h('div', { class: 'hfam' });
    for (const m of fam.members.slice(0, 6)) {
      const c = PALETTE[m.color % PALETTE.length];
      const b = badges.get(m.name);
      hfam.append(h('button', { class: 'hf', type: 'button', 'data-who': m.name, 'aria-label': m.name + (b ? ', ' + b + ' missioni' : ''), onclick: () => { calWho = m.name; go('calendario'); } },
        h('span', { class: 'hav', style: { background: c.tint, color: c.fg, '--pc': c.ring } }, initial(m.name), b ? h('i', {}, String(b)) : null), h('span', { class: 'hn' }, m.name)));
    }
    hero.append(hfam);
  }
  wrap.append(hero);

  if (!ul.length && !familyRoom()) {
    wrap.append(h('section', { class: 'card start' },
      h('h2', {}, 'Benvenuti!'),
      h('p', {}, 'Tutto resta su questo dispositivo. Tocca ＋ in alto per creare la prima lista, oppure prova l\'app con una famiglia di esempio.'),
      h('div', { class: 'btnrow' }, h('button', { id: 'demoBtnHome', class: 'soft', onclick: () => loadDemo() }, 'Prova con dati demo'))));
    return wrap;
  }

  const cards = h('div', { class: 'cards', id: 'cards' });
  const ct = (title, ic, bg, color) => h('span', { class: 'ct' }, h('span', { class: 'ic', style: { background: bg } }, icon(ic, { size: 18, color })), title);
  const sm = (id, v, u) => h('span', { class: 'sm' }, h('span', { class: 'v num', id }, v), h('span', { class: 'u' }, u));

  const lul = h('span', { id: 'lists', class: 'det rows' });
  if (!ul.length) lul.append(h('span', { class: 'small' }, 'Nessuna lista.'));
  for (const l of ul.slice(0, 4)) {
    const k = listKind(l);
    lul.append(h('span', { class: 'li', 'data-id': l.id }, dot((KINDS[k] || KINDS.lista).dot), h('span', { class: 'lt' }, listLabel(l)),
      h('span', { class: 'c' }, k === 'premi' ? [starIcon(12), ' ', listSummary(l)] : listSummary(l))));
  }
  cards.append(h('button', { class: 'card cardbtn', id: 'cardListe', type: 'button', onclick: () => go('liste', null) },
    ct('Liste', 'list', '#C9EFE0', '#2F7A55'), lul, sm('smListe', String(openItems), 'voci nelle liste')));

  const upcoming = fam.events.filter(e => e.date >= today && (e.date > today || (e.time || '23:59') >= hhmm(t))).slice(0, 3);
  cards.append(h('button', { class: 'card cardbtn', id: 'cardCal', type: 'button', onclick: () => go('calendario') },
    ct('Calendario', 'cal', '#E4DDF8', '#6B55B0'),
    h('span', { class: 'det' }, upcoming.length ? upcoming.map((e, i) => { const c = personColor(e.who, fam.members); return h('span', { class: 'ev' + (i === 2 ? ' x3' : ''), style: { '--pc': c.ring, '--bg': c.tint } }, h('span', { class: 'tm num' }, e.date === today ? (e.time || 'Oggi') : shortDay(e.date)),
      h('span', { class: 'evt' }, h('span', { class: 'tx' }, e.text), h('span', { class: 'wh' }, e.date === today ? (whoShown(e) || (e.who ? 'oggi' : 'Famiglia')) : relDays(daysBetween(today, e.date))))); })
      : h('span', { class: 'small' }, 'Nessun evento in arrivo')),
    sm('smCal', String(evToday.length), evToday.length === 1 ? 'evento oggi' : 'eventi oggi')));

  const mx = monthExpenses(fam.expenses, t);
  cards.append(h('button', { class: 'card cardbtn', id: 'cardSpese', type: 'button', onclick: () => go('spese') },
    ct('Spese', 'receipt', '#E3EFC4', '#5A6A12'),
    h('span', { class: 'det' }, h('span', { class: 'big num' }, formatEuro(mx.total)), h('span', { class: 'small' }, cap(MONTHS[t.getMonth()]) + ' · famiglia'),
      h('span', { class: 'bar' }, mx.cats.length ? mx.cats.map(c => h('i', { style: { flex: String(c.amount), background: c.color } })) : h('i', { style: { flex: '1', background: '#EFEEE9' } })),
      h('span', { class: 'leg' }, mx.cats.slice(0, 2).map(c => h('span', {}, h('i', { style: { background: c.color } }), c.id + ' ' + c.pct + '%')))),
    sm('smSpese', shortEuro(mx.total), 'spesi a ' + MONTHS[t.getMonth()])));

  const timerR = fam.routines.find(r => r.kind === 'timer');
  const remind = fam.routines.find(r => r.kind === 'promemoria' && !routineDone(r, t));
  const rc = remind ? personColor(remind.who, fam.members) : null;
  cards.append(h('section', { class: 'card', id: 'cardRoutine' },
    h('button', { class: 'ct', type: 'button', onclick: () => go('routine') }, h('span', { class: 'ic', style: { background: '#F8D4E4' } }, icon('heart', { size: 18, color: '#B24A75' })), 'Routine'),
    h('div', { class: 'det' },
      timerR ? timerBox(timerR, fam.members) : null,
      remind ? h('div', { class: 'med', style: { '--pc': rc.ring, '--bg': rc.tint } }, remind.text + (remind.time ? ' · ' + remind.time : ''), h('span', {}, [remind.who, remind.note].filter(Boolean).join(' · ') || 'promemoria')) : null,
      !timerR && !remind ? h('div', { class: 'small' }, 'Nessuna routine per oggi') : null),
    h('button', { class: 'sm smbtn', type: 'button', onclick: () => go('routine') }, h('span', { class: 'v num', id: 'smRoutine' }, String(todo)), h('span', { class: 'u' }, todo === 1 ? 'cosa da fare' : 'cose da fare'))));
  wrap.append(cards);
  return wrap;
}

function timerLeft(r) {
  const tm = timers.get(r.id);
  const ms = tm ? (tm.end ? Math.max(0, tm.end - Date.now()) : tm.left) : r.mins * 60000;
  const s = Math.ceil(ms / 1000);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function toggleTimer(r) {
  const tm = timers.get(r.id);
  if (tm && tm.end) timers.set(r.id, { end: 0, left: Math.max(0, tm.end - Date.now()) });
  else timers.set(r.id, { end: Date.now() + (tm ? tm.left : r.mins * 60000), left: 0 });
  render();
}
function timerBox(r, members = []) {
  const running = !!timers.get(r.id)?.end;
  const c = personColor(r.who, members);
  return h('div', { class: 'timer', style: { '--pc': c.ring } },
    h('div', {}, h('div', { class: 'tt' }, r.text), h('div', { class: 'ts num' }, [r.who, timers.has(r.id) ? null : r.time].filter(Boolean).join(' · '),
      timers.has(r.id) ? h('span', { 'data-timer': r.id }, timerLeft(r)) : null)),
    h('button', { class: 'pbtn', 'aria-label': running ? 'Pausa' : 'Avvia timer', onclick: () => toggleTimer(r) }, icon(running ? 'pause' : 'play', { size: 18, color: '#6B4E00' })));
}

// ---- Liste -----------------------------------------------------------------------

function listParticipants(l) {
  if (listKind(l) === 'premi') return premiView(l.state).kids.map(k => k.name).slice(0, 4);
  return [...new Set(visibleItems(l.state).map(i => i.who).filter(Boolean))].slice(0, 4);
}
function tileCount(l) {
  const k = listKind(l);
  if (k === 'premi') return listSummary(l);
  const open = visibleItems(l.state).filter(i => !i.done).length;
  return open + ' ' + (KINDS[k] || KINDS.lista).open;
}
function renderListe() {
  const ul = userLists();
  if (currentId && (!lists.has(currentId) || isFamily(lists.get(currentId)))) currentId = null;
  const wrap = h('div', { class: 'screen s-liste' + (currentId ? ' open' : '') });
  const cur = currentId ? lists.get(currentId) : null;
  if (cur) {
    wrap.append(crumb('backBtn', 'Tutte le liste', () => go('liste', null)));
    wrap.append(listKind(cur) === 'premi' ? renderPremi(cur) : renderList(cur));
    return wrap;
  }
  // griglia di schede grandi: 2 colonne su telefono, 3 da 700 px; nessuna scheda «Nuova lista» (si crea dal ＋ in alto)
  const members = family().members;
  const grid = h('div', { class: 'lgrid', id: 'listGrid' });
  for (const l of ul) {
    const k = listKind(l); const K = KINDS[k] || KINDS.lista;
    grid.append(h('button', { class: 'ltile', type: 'button', 'data-id': l.id, 'data-kind': k, style: { background: K.tile }, onclick: () => openList(l.id) },
      h('span', { class: 'ti', 'aria-hidden': 'true' }, icon(K.icon, { size: 30, color: '#3E3650' })),
      h('span', { class: 'go', 'aria-hidden': 'true' }, icon('next', { size: 16, width: 3, color: '#3E3650' })),
      h('span', { class: 'tn' }, listLabel(l)),
      h('span', { class: 'tc' }, tileCount(l)),
      h('span', { class: 'avs' }, listParticipants(l).map(w => avatar(w, members, 'a')))));
  }
  if (!ul.length) grid.append(h('p', { class: 'hint empty' }, 'Nessuna lista. Tocca ＋ in alto per crearne una o per unirti con un link.'));
  wrap.append(grid);
  return wrap;
}

function relUpdated(ts) {
  if (!ts) return '';
  const m = Math.floor((Date.now() - ts) / 60000);
  return m < 1 ? 'aggiornata ora' : m < 60 ? 'aggiornata ' + m + ' min fa' : 'aggiornata alle ' + hhmm(new Date(ts));
}

function renderList(l) {
  const k = listKind(l);
  const members = family().members;
  const wrap = h('div');
  const items = visibleItems(l.state);
  const done = items.filter(i => i.done).length;
  const whos = [...new Set(items.map(i => i.who).filter(Boolean))].slice(0, 4);
  wrap.append(h('section', { class: 'lhead k-' + k },
    h('div', { class: 'r1' },
      h('div', {}, h('h2', { id: 'listTitle', class: 'lt' }, listLabel(l)),
        h('div', { class: 'ls num' }, done + ' di ' + items.length + ' ' + (KINDS[k] || KINDS.lista).unit + (l.updated ? ' · ' + relUpdated(l.updated) : ''))),
      h('div', { class: 'avs' }, whos.map(w => avatar(w, members, 'a')))),
    h('div', { class: 'prog', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(items.length), 'aria-valuenow': String(done) },
      h('i', { 'data-list': l.id, 'data-to': String(items.length ? Math.round((done / items.length) * 100) : 0), style: { width: (progPrev.has(l.id) ? progPrev.get(l.id) : (items.length ? Math.round((done / items.length) * 100) : 0)) + '%' } }))));
  const ul = h('ul', { id: 'items', class: 'grp' });
  for (const it of items) {
    const cb = h('input', { type: 'checkbox', 'aria-label': 'Fatto: ' + it.text, onchange: e => mutate(x => opDone(x.state, clock, it.id, e.target.checked)) });
    cb.checked = it.done;
    ul.append(h('li', { class: 'item it' + (it.done ? ' done' : ''), 'data-id': it.id },
      h('label', { class: 'chk' }, cb),
      h('div', { class: 'txt' }, h('span', { class: 'nm' }, it.text), it.note ? h('div', { class: 'q' }, it.note) : null),
      it.who ? avatar(it.who, members) : null,
      h('button', { class: 'del', 'aria-label': 'Elimina ' + it.text, onclick: () => mutate(x => opDelete(x.state, clock, it.id)) }, icon('x', { size: 16, width: 2.4 }))));
  }
  if (!items.length) ul.append(h('li', { class: 'hint' }, 'Lista vuota.'));
  if (l.joined && l.syncChecked && relayUrl && !l.cursor && !getTitle(l.state) && !items.length) {
    wrap.append(h('p', { id: 'emptyHint', class: 'hint warn' }, l.kind === 'passphrase'
      ? 'Nessun dato trovato sul relay. Se ti sei unito con un link, controlla la passphrase (con una passphrase errata si apre una lista diversa e vuota).'
      : 'Nessun dato trovato sul relay per questa chiave. Controlla di aver incollato la chiave o il link completo: con una chiave sbagliata si apre una lista diversa e vuota.'));
  }
  wrap.append(ul);
  wrap.append(addRow('Aggiungi voce…', text => mutate(x => opSet(x.state, clock, nextId(), { text, done: false, del: false }))));
  return wrap;
}

function addRow(placeholder, onAdd) {
  return h('form', { id: 'addForm', class: 'addrow', onsubmit: e => {
    e.preventDefault();
    const inp = $('#addInput');
    const text = inp.value.trim();
    if (!text) return;
    inp.value = '';
    onAdd(text);
    $('#addInput')?.focus();
  } }, h('input', { id: 'addInput', class: 'addin', type: 'text', maxlength: '500', autocomplete: 'off', placeholder, 'aria-label': placeholder }),
  h('button', { id: 'addBtn', class: 'addb', type: 'submit', 'aria-label': 'Aggiungi' }, icon('check', { size: 22, width: 3, color: '#6B3320' })));
}

const KIC = ['#DCEBFC', '#FFE3D3', '#E4DDF8', '#CDEFD9', '#FFF1B8', '#F8DCE6'];
function renderPremi(l) {
  const pv = premiView(l.state);
  if (!pv.kids.find(k => k.name === premiKid)) premiKid = pv.kids[0]?.name || null;
  const kid = pv.kids.find(k => k.name === premiKid);
  const members = family().members;
  const wrap = h('div');
  const head = h('section', { class: 'khead' },
    h('div', { class: 'd' }, 'STELLINE DELLA SETTIMANA'),
    h('h2', { class: 't' }, h('span', { id: 'listTitle' }, listLabel(l)), starIcon(26)));
  if (pv.kids.length) {
    head.append(h('div', { class: 'jars' }, pv.kids.map(k => {
      const c = personColor(k.name, members);
      return h('button', { class: 'jar' + (k.name === premiKid ? ' on' : ''), 'aria-pressed': String(k.name === premiKid), 'data-kid': k.name, onclick: () => { premiKid = k.name; render(); } },
        h('div', { class: 'jav', style: { background: c.bg, color: c.fg } }, initial(k.name)),
        h('div', {}, h('div', { class: 'jn' }, k.name), h('div', { class: 'js num' }, String(k.stars), ' ', starIcon(18))));
    })));
    const segs = Math.min(20, pv.target);
    head.append(h('div', { class: 'goal' },
      h('div', { class: 'g1' }, kid.name + ' · verso «' + pv.goal + '»', h('span', { class: 'num', id: 'goalCount' }, Math.min(kid.stars, pv.target) + ' / ' + pv.target)),
      h('div', { class: 'gbar', 'aria-hidden': 'true' }, Array.from({ length: segs }, (_, i) => h('i', { class: i < Math.round((kid.stars / pv.target) * segs) ? 'on' : '' })))));
  } else head.append(h('p', { class: 'kempty' }, 'Ancora nessun bambino: compare qui con la prima missione.'),
    h('button', { id: 'premiStart', class: 'soft', type: 'button', onclick: e => openAdd(family().members.length ? 'missione' : 'persona', e.currentTarget, { premi: l.id }) }, family().members.length ? 'Aggiungi la prima missione' : 'Aggiungi una persona'));
  wrap.append(head);

  wrap.append(h('div', { class: 'ksec' }, h('h2', {}, 'Missioni di oggi'),
    h('button', { id: 'premiEdit', class: 'klink', onclick: () => { premiEdit = !premiEdit; render(); } }, premiEdit ? 'Fine' : 'Modifica')));
  const ul = h('ul', { id: 'items', class: 'kgrp' });
  const missions = pv.missions.filter(m => !kid || m.who === kid.name);
  missions.forEach((m, i) => {
    ul.append(h('li', { class: 'item kit' + (m.done ? ' done' : ''), 'data-id': m.id },
      h('div', { class: 'kic', style: { background: KIC[i % KIC.length] }, 'aria-hidden': 'true' }, icon(iconName(m.icon, 'star'), { size: 24, color: '#3E3650' })),
      h('div', { class: 'txt' }, h('span', { class: 'nm' }, m.text), h('div', { class: 'q' }, m.done ? 'Fatto!' : m.note)),
      h('div', { class: 'rt' },
        premiEdit
          ? h('button', { class: 'del', 'aria-label': 'Elimina ' + m.text, onclick: () => mutate(x => opDelete(x.state, clock, m.id)) }, icon('x', { size: 16, width: 2.4 }))
          : h('div', { class: 'stars', 'aria-label': (m.stars || 1) + ' stelline' }, Array.from({ length: Math.min(5, m.stars || 1) }, () => starIcon(18))),
        h('button', { class: 'kcb' + (m.done ? ' on' : '') + (popId === m.id ? ' pop' : ''), 'aria-pressed': String(m.done), 'aria-label': 'Fatto: ' + m.text, onclick: () => { popId = m.id; mutate(x => opDone(x.state, clock, m.id, !m.done)); } },
          m.done ? icon('check', { size: 20, width: 3.2, color: '#1F5A3A' }) : null))));
  });
  if (!missions.length) ul.append(h('li', { class: 'hint' }, kid ? 'Nessuna missione per ' + kid.name + '.' : 'Nessuna missione.'));
  wrap.append(ul);
  if (premiEdit) {
    wrap.append(h('form', { id: 'goalForm', class: 'card formcard', onsubmit: e => {
      e.preventDefault(); const g = $('#goalInput').value.trim() || 'Premio'; const tg = Number($('#targetInput').value) || 10;
      mutate(x => opMeta(x.state, clock, { goal: g, target: tg }));
    } }, h('h2', {}, 'Premio da raggiungere'),
      field('Premio', h('input', { id: 'goalInput', type: 'text', maxlength: '80', value: pv.goal })),
      field('Stelline necessarie', h('input', { id: 'targetInput', type: 'number', min: '1', max: '99', value: String(pv.target) })),
      h('button', { type: 'submit' }, 'Salva premio')));
  }
  return wrap;
}

// ---- Calendario --------------------------------------------------------------------

function renderCalendario() {
  const t = now(), today = ymd(t);
  if (!calMonth) calMonth = { y: t.getFullYear(), m: t.getMonth() };
  if (!calSel) calSel = today;
  const fam = family();
  if (calWho && !fam.members.find(m => m.name === calWho)) calWho = '';
  const evs = fam.events.filter(e => !calWho || e.who === calWho || !e.who);
  const wrap = h('div', { class: 'screen s-cal' });
  // filtri come tessere colorate: sfondo tinto, fascia inferiore 5 px e avatar con anello nel colore della persona
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filtra per persona' });
  chips.append(h('button', { class: 'chip' + (calWho ? '' : ' on'), 'aria-pressed': String(!calWho), onclick: () => { calWho = ''; render(); } },
    h('span', { class: 'ca all', 'aria-hidden': 'true' }, icon('users', { size: 14, width: 2.4, color: '#3B2F73' })), h('span', { class: 'cn' }, 'Tutti')));
  for (const m of fam.members) {
    const c = PALETTE[m.color % PALETTE.length];
    chips.append(h('button', { class: 'chip' + (calWho === m.name ? ' on' : ''), style: { '--pc': c.ring, '--bg': c.tint }, 'aria-pressed': String(calWho === m.name), 'data-who': m.name, onclick: () => { calWho = m.name; render(); } },
      h('span', { class: 'ca', style: { background: c.bg, color: c.fg, '--pc': c.ring }, 'aria-hidden': 'true' }, initial(m.name)), h('span', { class: 'cn' }, m.name)));
  }
  wrap.append(chips);

  const byDate = new Map();
  for (const e of evs) { if (!byDate.has(e.date)) byDate.set(e.date, []); byDate.get(e.date).push(e); }
  const shift = n => { const d = new Date(calMonth.y, calMonth.m + n, 1); calMonth = { y: d.getFullYear(), m: d.getMonth() }; render(); };
  const days = h('div', { class: 'days', id: 'calDays' });
  for (const c of monthGrid(calMonth.y, calMonth.m)) {
    const es = byDate.get(c.date) || [];
    days.append(h('button', { class: (c.out ? 'o ' : '') + (c.date === today ? 'td ' : '') + (c.date === calSel ? 'sel' : ''), 'data-date': c.date,
      'aria-label': c.day + ' ' + MONTHS[parseYmd(c.date).getMonth()] + (es.length ? ', ' + es.length + ' eventi' : ''), onclick: () => { calSel = c.date; render(); } },
      h('span', {}, String(c.day)), es.length ? h('span', { class: 'dd' }, es.slice(0, 3).map(e => h('i', { style: { background: personColor(e.who, fam.members).dot } }))) : null));
  }
  wrap.append(h('section', { class: 'cal' },
    h('div', { class: 'calh' },
      h('button', { class: 'calnav', id: 'calPrev', 'aria-label': 'Mese precedente', onclick: () => shift(-1) }, icon('back', { size: 18, width: 2.4, color: '#61706A' })),
      h('span', { id: 'calTitle' }, cap(MONTHS[calMonth.m]) + ' ' + calMonth.y),
      h('button', { class: 'calnav', id: 'calNext', 'aria-label': 'Mese successivo', onclick: () => shift(1) }, icon('next', { size: 18, width: 2.4, color: '#61706A' }))),
    h('div', { class: 'wk', 'aria-hidden': 'true' }, ['L', 'M', 'M', 'G', 'V', 'S', 'D'].map(x => h('div', {}, x))),
    days));

  const sd = parseYmd(calSel);
  const ag = h('section', { class: 'ag', id: 'agenda' });
  // v6: il giorno toccato ha subito la sua azione (stessa finestra «Aggiungi», tipo Evento, giorno già scelto)
  ag.append(h('div', { class: 'agh' }, h('div', { class: 'agd', id: 'agDay' }, (calSel === today ? 'OGGI · ' + WEEKDAYS[sd.getDay()].toUpperCase() + ' ' + sd.getDate() : longDate(sd))),
    h('button', { id: 'calNewEv', class: 'evbtn', type: 'button', 'data-date': calSel, onclick: e => openAdd('evento', e.currentTarget, { date: calSel, who: calWho }) }, icon('cal', { size: 18 }), 'Nuovo evento · ' + shortDate(calSel))));
  const dayEv = byDate.get(calSel) || [];
  if (!dayEv.length) ag.append(h('div', { class: 'hint agempty' }, 'Nessun evento in questo giorno.'));
  for (const e of dayEv) ag.append(agendaItem(e, fam.members, true));
  // agenda senza scroll a 390x844: fino a 2 «prossimi» (1 se il giorno ha già 2+ eventi)
  const later = evs.filter(e => e.date > calSel).slice(0, dayEv.length >= 2 ? 1 : 2);
  if (later.length) {
    ag.append(h('div', { class: 'agd mt' }, 'PROSSIMI'));
    for (const e of later) ag.append(agendaItem(e, fam.members, false, today));
  }
  wrap.append(ag);

  return wrap;
}

function agendaItem(e, members, canDelete, today) {
  const c = personColor(e.who, members);
  const detail = uniqueParts([today ? relDays(daysBetween(today, e.date)) : '', e.who ? '' : 'Tutta la famiglia', e.note]).join(' · ');   // la persona è nella pillola
  return h('div', { class: 'agi', style: { '--pc': c.ring, '--bg': c.tint, '--bd': c.bd }, 'data-id': e.id, 'data-who': e.who || '' },
    h('div', { class: 'h num' }, today ? shortDay(e.date) : (e.time || 'Tutto il giorno')),
    h('div', { class: 'agt' }, h('div', { class: 'n' }, e.text), detail ? h('div', { class: 's' }, detail) : null),
    e.who ? whoPill(e.who, members) : null,
    canDelete ? h('button', { class: 'del', 'aria-label': 'Elimina ' + e.text, onclick: () => famMutate(setRec(e.id, { del: true })) }, icon('x', { size: 16, width: 2.4 })) : null);
}

// ---- Spese -------------------------------------------------------------------------

function renderSpese() {
  const t = now();
  const fam = family();
  const mx = monthExpenses(fam.expenses, t);
  const wrap = h('div', { class: 'screen s-spese' });
  wrap.append(h('section', { class: 'shead' },
    h('div', { class: 'd' }, 'TOTALE DI ' + MONTHS[t.getMonth()].toUpperCase() + ' ' + t.getFullYear()),
    h('div', { class: 'big num', id: 'speseTotal' }, formatEuro(mx.total)),
    h('div', { class: 'bar' }, mx.cats.length ? mx.cats.map(c => h('i', { style: { flex: String(c.amount), background: c.color } })) : h('i', { style: { flex: '1', background: 'rgba(255,255,255,.7)' } })),
    h('div', { class: 'legs' }, mx.cats.map(c => h('span', {}, h('i', { style: { background: c.color } }), c.id + ' ' + c.pct + '% · ' + formatEuro(c.amount))))));
  const ul = h('ul', { id: 'expenses', class: 'grp' });
  for (const e of mx.list) {
    ul.append(h('li', { class: 'it exp', 'data-id': e.id },
      h('span', { class: 'cdot', style: { background: catColor(e.cat) } }),
      h('div', { class: 'txt' }, h('span', { class: 'nm' }, e.text), h('div', { class: 'q' }, [e.cat, e.who, e.date ? shortDay(e.date) : ''].filter(Boolean).join(' · '))),
      h('span', { class: 'amt num' }, formatEuro(e.amount)),
      h('button', { class: 'del', 'aria-label': 'Elimina ' + e.text, onclick: () => famMutate(setRec(e.id, { del: true })) }, icon('x', { size: 16, width: 2.4 }))));
  }
  if (!mx.list.length) ul.append(h('li', { class: 'hint' }, 'Nessuna spesa questo mese. Tocca ＋ in alto per aggiungerne una.'));
  wrap.append(ul);
  return wrap;
}

// ---- Routine -----------------------------------------------------------------------

/** v6: segna una routine come fatta oggi e registra l'esecuzione nello storico (togliere la spunta non cancella lo storico). */
function markRoutine(r, done) {
  const ops = [setRec(r.id, { date: done ? ymd(now()) : '' })];
  if (done) ops.push(setRec('h_' + nextId(), { rid: r.id, ts: Date.now(), by: r.who || '', del: false }));
  famMutate(...ops);
}
function routineIcon(r) { return iconName(r.icon, r.kind === 'timer' ? 'timer' : 'bell'); }

function renderRoutine() {
  const t = now();
  const fam = family();
  if (routineHist && !fam.routines.some(r => r.id === routineHist)) routineHist = null;
  if (routineHist) return renderStorico(fam.routines.find(r => r.id === routineHist), fam);
  const pr = routineProgress(fam.routines, t);
  const wrap = h('div', { class: 'screen s-routine' });
  wrap.append(h('section', { class: 'sum' },
    h('div', { class: 'a1' }, h('span', { class: 'at' }, 'Oggi'), h('span', { class: 'ac num', id: 'routineCount' }, pr.done + ' di ' + pr.total + ' fatte'),
      fam.routines.length ? h('button', { id: 'routineEdit', class: 'klink', type: 'button', onclick: () => { routineEdit = !routineEdit; render(); } }, routineEdit ? 'Fine' : 'Modifica') : null),
    h('div', { class: 'prog', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(pr.total), 'aria-valuenow': String(pr.done) },
      h('i', { 'data-list': 'routine', 'data-to': String(pr.pct), style: { width: (progPrev.has('routine') ? progPrev.get('routine') : pr.pct) + '%' } }))));
  const ul = h('ul', { id: 'routines', class: 'rl' });
  for (const r of fam.routines) {
    const done = routineDone(r, t);
    const c = personColor(r.who, fam.members);
    const running = !!timers.get(r.id)?.end;
    const last = routineLast(routineHistory(fam.history, r.id), r.gap, t);
    ul.append(h('li', { class: 'ri' + (done ? ' done' : ''), 'data-id': r.id, 'data-who': r.who || '', style: { '--pc': c.ring, '--bg': c.tint, '--bd': c.bd } },
      h('button', { class: 'rmain', type: 'button', title: 'Apri lo storico', 'data-hist': r.id, onclick: () => { routineHist = r.id; render(); app.scrollTop = 0; } },
        h('span', { class: 'e', 'aria-hidden': 'true' }, icon(routineIcon(r), { size: 24, color: '#3E3650' })),
        h('span', { class: 'mid' }, h('span', { class: 'nm' }, r.text + (r.kind === 'timer' ? ' · ' + r.mins + ' min' : '')),
          h('span', { class: 'q num' }, [r.day && r.day !== ymd(t) ? shortDay(r.day) : '', r.time, r.kind === 'timer' ? 'timer ' + r.mins + ' min' : (done ? 'Fatto oggi!' : r.note || '')].filter(Boolean).join(' · ') || 'promemoria',
            r.kind === 'timer' && timers.has(r.id) ? [' · ', h('span', { 'data-timer': r.id }, timerLeft(r))] : null),
          last ? h('span', { class: 'lh num' }, h('span', { class: 'last' }, last.last)) : null,
          last && last.next ? h('span', { class: 'nx num' + (last.ready ? ' ok' : '') }, icon('clock', { size: 14 }), last.next) : null,
          r.who ? whoPill(r.who, fam.members) : null)),
      routineEdit ? h('button', { class: 'del', 'aria-label': 'Elimina ' + r.text, onclick: () => famMutate(setRec(r.id, { del: true })) }, icon('x', { size: 16 })) : null,
      r.kind === 'timer'
        ? h('button', { class: 'kcb play', 'aria-label': running ? 'Pausa' : 'Avvia timer', onclick: () => toggleTimer(r) }, icon(running ? 'pause' : 'play', { size: 20, color: '#6B4E00' }))
        : h('button', { class: 'kcb' + (done ? ' on' : ''), 'aria-pressed': String(done), 'aria-label': 'Fatto oggi: ' + r.text, onclick: () => markRoutine(r, !done) },
          done ? icon('check', { size: 22, color: '#1F5A3A' }) : null)));
  }
  if (!fam.routines.length) ul.append(h('li', { class: 'hint' }, 'Nessuna routine. Tocca ＋ in alto per un promemoria o un timer.'));
  wrap.append(ul);
  return wrap;
}

/** v6: pannello storico di una routine (dal più recente), con cancellazione delle voci sbagliate. */
function renderStorico(r, fam) {
  const t = now();
  const entries = routineHistory(fam.history, r.id);
  const last = routineLast(entries, r.gap, t);
  const c = personColor(r.who, fam.members);
  const wrap = h('div', { class: 'screen s-routine hist' });
  wrap.append(crumb('histBack', 'Tutte le routine', () => { routineHist = null; render(); }));
  wrap.append(h('section', { class: 'hhead', id: 'histHead', 'data-id': r.id, style: { '--pc': c.ring, '--bg': c.tint, '--bd': c.bd } },
    h('span', { class: 'e', 'aria-hidden': 'true' }, icon(routineIcon(r), { size: 26, color: '#3E3650' })),
    h('div', { class: 'mid' }, h('h2', { class: 'nm', id: 'histTitle' }, r.text),
      h('div', { class: 'q num' }, [r.who, r.time, r.gap ? 'intervallo minimo ' + r.gap + ' h' : ''].filter(Boolean).join(' · ') || 'routine'),
      last ? h('div', { class: 'lh num', id: 'histLast' }, last.last) : h('div', { class: 'lh', id: 'histLast' }, 'Mai registrata'),
      last && last.next ? h('div', { class: 'nx num' + (last.ready ? ' ok' : ''), id: 'histNext' }, icon('clock', { size: 14 }), last.next) : null)));
  wrap.append(h('div', { class: 'ksec' }, h('h2', {}, 'Storico'), h('span', { class: 'hcount num' }, entries.length + (entries.length === 1 ? ' volta' : ' volte'))));
  const ul = h('ul', { id: 'histList', class: 'grp hlist' });
  for (const x of entries) {
    const d = new Date(x.ts);
    ul.append(h('li', { class: 'it hrow', 'data-id': x.id, 'data-ts': String(x.ts) },
      h('span', { class: 'hi', 'aria-hidden': 'true' }, icon('history', { size: 20, color: '#8A2E50' })),
      h('div', { class: 'txt' }, h('span', { class: 'nm num' }, cap(whenLabel(x.ts, t))), h('div', { class: 'q' }, [shortDate(ymd(d)) + ' ' + d.getFullYear(), x.by].filter(Boolean).join(' · '))),
      x.by ? avatar(x.by, fam.members) : null,
      h('button', { class: 'del', 'aria-label': 'Elimina la voce del ' + whenLabel(x.ts, t), onclick: () => famMutate(setRec(x.id, { del: true })) }, icon('trash', { size: 18 }))));
  }
  if (!entries.length) ul.append(h('li', { class: 'hint' }, 'Ancora nessuna esecuzione. Segna la routine come fatta per registrarla qui.'));
  wrap.append(ul);
  return wrap;
}

// ---- Impostazioni (zona tecnica, dall'ingranaggio) --------------------------------------------

const setRow = ({ id, ic, bg, fg = '#3E3650', title, sub, right, onclick, tag }) => h(onclick ? 'button' : 'div', { id, class: 'sr', ...(onclick ? { type: 'button', onclick } : {}), ...(tag || {}) },
  h('span', { class: 'si', style: { background: bg }, 'aria-hidden': 'true' }, icon(ic, { size: 20, color: fg })),
  h('span', { class: 'mid' }, h('span', { class: 'tx' }, title), sub ? h('span', { class: 'sb' }, sub) : null), right || null,
  onclick ? icon('next', { size: 20, width: 2.4, color: '#8A8296', cls: 'chev' }) : null);
const setGroup = (label, ...rows) => h('section', { class: 'sg' }, h('h2', { class: 'sl' }, label), h('div', { class: 'grp sgrp' }, rows));

// i dati demo si caricano una sola volta e mai sopra dati già presenti (anche importati): niente doppioni di liste e persone
const demoDone = () => demoLoaded || userLists().length > 0 || family().members.length > 0;

function renderImpostazioni() {
  const wrap = h('div', { class: 'screen s-set' + (setView ? ' sub' : '') });
  if (setView === 'share') return renderShare(wrap);
  if (setView === 'persone') return renderPersone(wrap);
  if (setView === 'dispositivi') return renderDispositivi(wrap);
  const fam = family();
  const [, stTitle, stSub] = STATUS[syncState];
  const sav = h('span', { class: 'sav' }, fam.members.slice(0, 5).map(m => avatar(m.name, fam.members, 'a')));
  wrap.append(
    setGroup('PRIVACY E CONDIVISIONE',
      setRow({ id: 'rowLocal', ic: 'lock', bg: '#E4DDF8', fg: '#4A3C86', title: stTitle, sub: stSub, right: statusChip() }),
      setRow({ id: 'rowShare', ic: 'link', bg: '#C9EFE0', fg: '#13664A', title: 'Link e chiave di condivisione', sub: 'La chiave non lascia mai il dispositivo', onclick: () => { setView = 'share'; render(); app.scrollTop = 0; } })),
    setGroup('FAMIGLIA E DISPOSITIVI',
      setRow({ id: 'rowPeople', ic: 'users', bg: '#FDEBE3', fg: '#8A3F24', title: 'Persone', sub: fam.members.length ? null : 'Nessuna persona', right: sav, onclick: () => { setView = 'persone'; render(); app.scrollTop = 0; } }),
      setRow({ id: 'rowDevices', ic: 'phone', bg: '#E6F0FB', fg: '#2B5585', title: 'Dispositivi', sub: 'Questo dispositivo · ' + (relayUrl ? 'sync cifrata' : '1 collegato'), onclick: () => { setView = 'dispositivi'; render(); app.scrollTop = 0; } })),
    h('section', { class: 'sg' }, h('h2', { class: 'sl' }, 'DATI'), h('div', { class: 'grp sgrp' },
      h('div', { class: 'sbtns' },
        h('button', { id: 'exportBtn', type: 'button', onclick: exportData }, icon('upload', { size: 20 }), 'Esporta'),
        h('button', { id: 'importBtn', type: 'button', onclick: () => $('#importFile').click() }, icon('download', { size: 20 }), 'Importa')),
      notice && setView === '' ? h('p', { id: 'dataMsg', class: 'hint dmsg', role: 'status' }, notice) : null,
      h('button', { id: 'demoBtn', class: 'linkbtn demo', type: 'button', disabled: demoDone(), onclick: () => loadDemo() }, demoDone() ? 'Dati demo già caricati' : 'Carica dati demo (famiglia inventata)'))),
    h('button', { id: 'wipeBtn', class: 'danger', type: 'button', onclick: wipeAll }, icon('trash', { size: 20 }), 'Rimuovi i dati da questo telefono'));
  return wrap;
}

function shareToken(l) { return l.kind === 'passphrase' ? encodePassphraseToken(b64uDecode(l.salt)) : encodeKeyToken(b64uDecode(l.secret)); }
function renderShare(wrap) {
  wrap.append(crumb('setBack', 'Impostazioni', () => { setView = ''; render(); }));
  wrap.append(h('section', { class: 'card sintro' }, h('h2', {}, 'Link e chiave di condivisione'),
    h('p', { class: 'hint' }, 'Ogni lista e lo spazio famiglia hanno la loro chiave. La chiave sta dopo il # del link e non viene mai inviata al server: il relay vede solo dati cifrati.'),
    h('button', { id: 'joinOpen', class: 'soft', type: 'button', onclick: e => openAdd('voce', e.currentTarget, { mode: 'join' }) }, 'Unisciti con link o chiave')));
  const rooms = [...familyRooms(), ...userLists()];
  if (!familyRoom()) wrap.append(h('button', { id: 'famCreate', class: 'soft', type: 'button', onclick: async () => { await ensureFamily(); render(); } }, 'Crea lo spazio famiglia'));
  const box = h('div', { class: 'shlist', id: 'shareList' });
  for (const l of rooms) {
    const fam = isFamily(l);
    const title = fam ? 'Famiglia' : listLabel(l);
    const K = fam ? { icon: 'users', tile: '#FDEBE3' } : (KINDS[listKind(l)] || KINDS.lista);
    const token = shareToken(l);
    const link = buildShareLink(location.origin + location.pathname, token);
    const open = shareRoom === l.id;
    const card = h('div', { class: 'card shcard', 'data-id': l.id, 'data-title': title },
      h('div', { class: 'shr' }, h('span', { class: 'si', style: { background: K.tile }, 'aria-hidden': 'true' }, icon(K.icon, { size: 20, color: '#3E3650' })),
        h('span', { class: 'mid' }, h('span', { class: 'tx' }, title), h('span', { class: 'sb' }, fam ? 'Membri, calendario, spese e routine' : l.kind === 'passphrase' ? 'Con passphrase: il link ha solo il salt' : 'Link con chiave casuale a 256 bit')),
        h('button', { class: 'shcopy', type: 'button', onclick: async e => { const b = e.currentTarget; try { await navigator.clipboard.writeText(link); b.textContent = 'Copiato!'; } catch { shareRoom = l.id; render(); } } }, 'Copia link')),
      h('div', { class: 'shrow' },
        h('button', { class: 'linkbtn shshow', type: 'button', 'aria-expanded': String(open), onclick: () => { shareRoom = open ? null : l.id; render(); } }, open ? 'Nascondi link e chiave' : 'Mostra link e chiave'),
        fam ? null : h('button', { class: 'linkbtn danger shdel', type: 'button', onclick: async () => {
          if (!(await askConfirm('Eliminare «' + title + '» da questo dispositivo? Le altre copie e il relay restano.', 'Rimuovi'))) return;
          await store.deleteList(l.id); lists.delete(l.id); keyCache.delete(l.id);
          if (currentId === l.id) currentId = null;
          render();
        } }, 'Rimuovi da questo dispositivo')));
    if (open) card.append(h('div', { class: 'sharepanel' },
      h('p', { class: 'hint' }, l.kind === 'passphrase' ? 'Invia il link e comunica la passphrase a parte.' : 'Chi ha questo link legge e modifica.'),
      h('div', { class: 'linkbox shlink' }, link),
      h('p', { class: 'hint' }, 'Oppure solo la chiave:'), h('div', { class: 'linkbox shkey' }, token)));
    box.append(card);
  }
  if (!rooms.length) box.append(h('p', { class: 'hint' }, 'Ancora nessuna lista da condividere.'));
  wrap.append(box);
  return wrap;
}
function renderPersone(wrap) {
  const fam = family();
  wrap.append(crumb('setBack', 'Impostazioni', () => { setView = ''; render(); }));
  const ml = h('ul', { id: 'members', class: 'grp sgrp' });
  for (const m of fam.members) {
    const c = PALETTE[m.color % PALETTE.length];
    ml.append(h('li', { class: 'sr mrow', 'data-who': m.name }, h('span', { class: 'a22 big ring', style: { background: c.bg, color: c.fg, '--pc': c.ring } }, initial(m.name)),
      h('span', { class: 'mid' }, h('span', { class: 'tx' }, m.name), h('span', { class: 'sb' }, m.kind === 'bambino' ? 'bambino' : 'adulto')),
      h('button', { class: 'del', 'aria-label': 'Rimuovi ' + m.name, onclick: async () => { if (await askConfirm('Rimuovere ' + m.name + '?', 'Rimuovi')) famMutate(setRec(m.id, { del: true })); } }, icon('x', { size: 16, width: 2.4 }))));
  }
  if (!fam.members.length) ml.append(h('li', { class: 'hint pad' }, 'Nessuna persona.'));
  wrap.append(h('section', { class: 'sg' }, h('h2', { class: 'sl' }, 'PERSONE'), ml,
    h('p', { class: 'hint pad' }, 'Per aggiungere una persona (solo nome o soprannome) tocca ＋ in alto.')));
  return wrap;
}
function renderDispositivi(wrap) {
  const [, stTitle, stSub] = STATUS[syncState];
  wrap.append(crumb('setBack', 'Impostazioni', () => { setView = ''; render(); }));
  wrap.append(setGroup('DISPOSITIVI',
    setRow({ id: 'rowThis', ic: 'phone', bg: '#E6F0FB', fg: '#2B5585', title: 'Questo dispositivo', sub: 'ID locale ' + deviceId + ' · dati in IndexedDB' }),
    setRow({ id: 'rowSync', ic: 'lock', bg: '#E4DDF8', fg: '#4A3C86', title: stTitle, sub: stSub, right: statusChip() })));
  wrap.append(setGroup('SERVER DI SYNC',
    setRow({ id: 'rowRelay', ic: 'server', bg: '#C9EFE0', fg: '#13664A', title: 'Relay', sub: relayUrl ? relayUrl : 'Nessuno · solo locale',
      right: h('button', { id: 'relayBtn', class: 'soft small2', type: 'button', onclick: () => { $('#relayInput').value = relayUrl; $('#settings').showModal(); } }, 'Modifica') })));
  wrap.append(h('p', { class: 'hint pad' }, 'Gli altri dispositivi si collegano aprendo il link della famiglia o di una lista (Link e chiave di condivisione).'));
  return wrap;
}

async function exportData() {
  const data = buildExport([...lists.values()], { familyId });
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
  const a = h('a', { href: url, download: 'liste-privacy-' + ymd(now()) + '.json' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice = 'Esportate ' + data.lists.length + ' stanze. Il file contiene le chiavi: tienilo al sicuro.'; render();
}
async function importText(text) {
  let parsed;
  try { parsed = parseExport(JSON.parse(text)); } catch { parsed = { error: 'File non valido: JSON illeggibile.' }; }
  if (parsed.error) { notice = parsed.error; render(); return 0; }
  let n = 0, skipped = parsed.skipped || 0;
  for (const l of parsed.lists) {
    const { roomId } = await deriveKeys(b64uDecode(l.secret));
    if (roomId !== l.id) { skipped++; continue; }         // segreto e id devono corrispondere
    if (lists.has(l.id)) commit(l.id, x => ({ ...x, state: mergeStates(x.state, l.state) }));
    else await persist({ ...newListRecord({ id: l.id, secret: l.secret, kind: l.kind, salt: l.salt, title: l.title }), listKind: l.listKind || '', state: mergeStates({}, l.state), created: l.created || Date.now() });
    for (const r of Object.values(lists.get(l.id).state)) for (const c of Object.values(r.f || {})) clock.observe(c.t);
    n++;
  }
  if (!familyRoom() && parsed.meta.familyId && lists.has(parsed.meta.familyId)) { familyId = parsed.meta.familyId; await store.setMeta('familyId', familyId); }
  notice = importMessage(n, skipped);
  render(); scheduleSync(200);
  return n;
}
async function wipeAll() {
  if (!(await askConfirm('Rimuovere tutti i dati da questo telefono? Liste, famiglia e impostazioni vengono cancellate qui. Le copie sugli altri dispositivi restano.', 'Rimuovi'))) return;
  await store.clearAll();
  await store.setMeta('device', deviceId);
  lists.clear(); keyCache.clear(); timers.clear(); progPrev.clear();
  familyId = null; demoLoaded = false; routineHist = null; relayUrl = defaultRelay; currentId = null; notice = '';
  setStatus(relayUrl ? 'ok' : 'local');
  go('oggi', null);
}

// ---- Finestra «Aggiungi» comune ----------------------------------------------------
// Tutti i «+» aprono questa finestra. Apertura liquida: il + si gonfia in una goccia pesca che si allarga
// e diventa la finestra (700 ms); chiusura inversa (550 ms). Con prefers-reduced-motion appare/sparisce subito.
let add = null;               // { type, v: {...}, error, origin: DOMRect }
const reduceMotion = () => !!globalThis.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
const listOpts = kindFilter => userLists().filter(kindFilter);

function openAdd(type, originEl, preset = {}) {
  const ul = userLists();
  const cur = screen === 'liste' && currentId ? lists.get(currentId) : null;
  const vlist = preset.list || (cur && listKind(cur) !== 'premi' ? cur.id : (ul.find(l => listKind(l) === 'spesa') || ul.find(l => listKind(l) !== 'premi'))?.id) || '';
  const vpremi = preset.premi || (cur && listKind(cur) === 'premi' ? cur.id : ul.find(l => listKind(l) === 'premi')?.id) || '';
  const reopen = !!add && !$('#sheet').hidden;
  add = { type, mode: preset.mode || 'item', error: '', origin: originEl?.getBoundingClientRect?.() || (reopen ? add.origin : null),
    v: { timer: !!preset.timer, mins: '30', kind: 'lista', pass: '', join: preset.join || '', joinPass: '', name: '', qty: '', list: vlist, premi: vpremi, date: preset.date || ymd(now()), time: '', gap: '', amount: '', cat: EXPENSE_CATS[0].id, stars: '1', color: null, role: 'adulto', who: preset.who || '' } };
  const root = $('#sheet');
  if (reopen) { renderAdd(); return; }
  root.replaceChildren();
  const dim = h('div', { class: 'dim', onclick: () => closeAdd() });
  const win = h('div', { class: 'win', id: 'addSheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'addTitle' });
  root.append(dim, win);
  renderAdd();
  root.hidden = false;
  app.inert = true; $('#nav').inert = true; $('#hd').inert = true;
  document.documentElement.dataset.sheet = 'open';
  const focus = () => $('#addSheet input')?.focus({ preventScroll: true });
  if (reduceMotion() || !add.origin || !add.origin.width) { root.dataset.anim = 'open'; focus(); return; }
  root.dataset.anim = 'opening';
  const o = add.origin, p = win.getBoundingClientRect();
  const goo = h('div', { class: 'goo', 'aria-hidden': 'true' });
  root.append(goo);
  const big = Math.max(o.width, o.height) > 80, g0 = big ? 1.04 : 1.6, r0 = big ? '30px' : '50%';
  const cx = o.left + o.width / 2, cy = o.top + o.height / 2;
  const box = (l, t, w, hh) => ({ left: l + 'px', top: t + 'px', width: w + 'px', height: hh + 'px' });
  const D = MOTION.sheetOpen;
  // A: il + si gonfia · B: goccia che cola verso il basso · C: diventa la finestra
  goo.animate([
    { ...box(o.left, o.top, o.width, o.height), borderRadius: r0, backgroundColor: '#FFD3C2', offset: 0 },
    { ...box(cx - o.width * g0 / 2, cy - o.height * g0 / 2, o.width * g0, o.height * g0), borderRadius: r0, backgroundColor: '#FFD3C2', offset: 0.18 },
    { ...box(Math.max(p.left, cx - p.width * 0.62), o.top, p.width * 0.7, p.height * 0.42), borderRadius: '42% 58% 62% 38% / 30% 36% 64% 70%', backgroundColor: '#FFD3C2', offset: 0.5 },
    { ...box(p.left, p.top, p.width, p.height), borderRadius: '38px', backgroundColor: '#FFFFFF', offset: 1 },
  ], { duration: D, easing: 'cubic-bezier(.33,.0,.2,1)', fill: 'forwards' });
  originEl.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(1.18)', offset: 0.18 }, { transform: 'scale(1)' }], { duration: D * 0.5, easing: 'ease-out' });
  dim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: D, easing: 'ease-out' });
  const wa = win.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 0, transform: 'translateY(10px)', offset: 0.62 }, { opacity: 1, transform: 'none' }], { duration: D, easing: 'ease-out' });
  wa.finished.then(() => { goo.remove(); if (root.dataset.anim === 'opening') root.dataset.anim = 'open'; focus(); }, () => {});
}

function closeAdd(instant = false) {
  const root = $('#sheet');
  if (!add || root.hidden || (root.dataset.anim === 'closing' && !instant)) return;
  const o = add.origin;
  const done = () => {
    root.hidden = true; root.replaceChildren(); root.dataset.anim = 'closed'; app.inert = false; $('#nav').inert = false; $('#hd').inert = false; delete document.documentElement.dataset.sheet; add = null;
    pendingJoin = null; notice = '';                   // un'unione abbandonata (link #key=p1 con passphrase) non resta in memoria
  };
  if (instant || reduceMotion() || !o || !o.width) { done(); return; }
  root.dataset.anim = 'closing';
  const win = root.querySelector('.win'), dim = root.querySelector('.dim');
  const p = win.getBoundingClientRect();
  const goo = h('div', { class: 'goo', 'aria-hidden': 'true' });
  root.append(goo);
  const D = MOTION.sheetClose;
  const box = (l, t, w, hh) => ({ left: l + 'px', top: t + 'px', width: w + 'px', height: hh + 'px' });
  goo.animate([
    { ...box(p.left, p.top, p.width, p.height), borderRadius: '38px', backgroundColor: '#FFFFFF', offset: 0 },
    { ...box(p.left + p.width * 0.25, p.top, p.width * 0.7, p.height * 0.4), borderRadius: '42% 58% 62% 38% / 30% 36% 64% 70%', backgroundColor: '#FFD3C2', offset: 0.55 },
    { ...box(o.left, o.top, o.width, o.height), borderRadius: (Math.max(o.width, o.height) > 80 ? '30px' : '50%'), backgroundColor: '#FFD3C2', offset: 1 },
  ], { duration: D, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' });
  win.animate([{ opacity: 1 }, { opacity: 0, offset: 0.3 }, { opacity: 0 }], { duration: D, fill: 'forwards' });
  dim.animate([{ opacity: 1 }, { opacity: 0 }], { duration: D, fill: 'forwards' }).finished.then(done, done);
}

function addField(label, input) { return h('label', { class: 'af' }, h('span', { class: 'lab' }, label), input); }
function addInput(id, key, props = {}) {
  return h('input', { id, class: 'field', autocomplete: 'off', ...props, value: add.v[key] ?? '', oninput: e => {
    add.v[key] = e.target.value;
    if (key === 'mins') { const el = $('#addTimerTxt'); if (el) el.textContent = timerBanner(e.target.value); }
  } });
}
function addSelect(id, key, options) {
  const s = h('select', { id, class: 'field', onchange: e => { add.v[key] = e.target.value; } }, options.map(([v, t]) => h('option', { value: v }, t)));
  s.value = add.v[key] ?? '';
  return s;
}

function renderAdd() {
  const win = $('#addSheet'); if (!win || !add) return;
  const fam = family();
  const t = add.type;
  const mode0 = t === 'voce' ? add.mode : 'item';
  const sel = mode0 === 'item' ? t : mode0;                       // v7: tessera selezionata (tipo, oppure newlist/join)
  // v7: 8 tessere 2x4; «Nuova lista» e «Unisciti» mantengono gli id storici mode-newlist / mode-join
  const types = h('div', { class: 'types', role: 'radiogroup', 'aria-label': 'Cosa vuoi aggiungere?' }, ADD_TILES.map(ty => {
    const on = ty.id === sel, special = ty.id === 'newlist' || ty.id === 'join';
    return h('button', { type: 'button', ...(special ? { id: 'mode-' + ty.id } : {}), class: 'ty' + (on ? ' on' : '') + (special ? ' sp' : ''), role: 'radio', 'aria-checked': String(on), 'data-type': ty.id,
      onclick: () => { if (special) { add.type = 'voce'; add.mode = ty.id; notice = ''; } else { add.type = ty.id; add.mode = 'item'; } add.error = ''; renderAdd(); if (special) $('#addSheet input')?.focus({ preventScroll: true }); } },
      h('span', { class: 'e', 'aria-hidden': 'true' }, icon(ty.icon, { size: 22 })), h('span', { class: 'tl' }, ty.label));
  }));
  const two = [];
  const mode = t === 'voce' ? add.mode : 'item';
  if (mode === 'newlist') {
    two.push(addField('Tipo', addSelect('newKind', 'kind', Object.entries(KINDS).map(([k, v]) => [k, v.label]))),
      addField('Passphrase (facoltativa)', addInput('newPass', 'pass', { type: 'password', autocomplete: 'new-password' })));
  } else if (mode === 'join') {
    if (pendingJoin) two.push(addField('Passphrase', addInput('joinPass', 'joinPass', { type: 'password', autocomplete: 'current-password' })));
  } else if (t === 'voce') {
    two.push(addField('Quantità', addInput('addQty', 'qty', { type: 'text', maxlength: '80', placeholder: '1 confezione' })),
      addField('Lista', addSelect('addList', 'list', listOpts(l => listKind(l) !== 'premi').map(l => [l.id, listLabel(l)]))));
  } else if (t === 'evento' || t === 'promemoria') {
    const tm = t === 'promemoria' && add.v.timer;
    two.push(tm ? addField('Minuti', addInput('addMins', 'mins', { type: 'number', min: '1', max: '240', inputmode: 'numeric' })) : addField('Giorno', addInput('addDate', 'date', { type: 'date' })),
      addField('Ora', addInput('addTime', 'time', { type: 'time' })));
  } else if (t === 'spesa') {
    two.push(addField('Importo €', addInput('addAmount', 'amount', { type: 'text', inputmode: 'decimal', placeholder: '0,00' })),
      addField('Categoria', addSelect('addCat', 'cat', EXPENSE_CATS.map(c => [c.id, c.id]))));
  } else if (t === 'missione') {
    two.push(addField('Stelline', addSelect('addStars', 'stars', [1, 2, 3, 4, 5].map(n => [String(n), n + (n === 1 ? ' stellina' : ' stelline')]))),
      addField('Lista Premi', addSelect('addPremi', 'premi', listOpts(l => listKind(l) === 'premi').map(l => [l.id, listLabel(l)]))));
  } else if (t === 'persona') {
    const used = new Set(fam.members.map(m => m.color));
    if (add.v.color == null) add.v.color = [...PALETTE.keys()].find(i => !used.has(i)) ?? 0;
    two.push(h('div', { class: 'af' }, h('span', { class: 'lab', id: 'addColorLab' }, 'Colore'),
      h('div', { class: 'colors', role: 'radiogroup', 'aria-labelledby': 'addColorLab' }, PALETTE.slice(0, 6).map((c, i) =>
        h('button', { type: 'button', class: 'sw' + (add.v.color === i ? ' on' : ''), role: 'radio', 'aria-checked': String(add.v.color === i), 'aria-label': 'Colore ' + (i + 1), 'data-color': String(i), style: { '--pc': c.ring, background: c.bg },
          onclick: () => { add.v.color = i; renderAdd(); } })))),
      addField('Ruolo', addSelect('addRole', 'role', [['adulto', 'Adulto'], ['bambino', 'Bambino']])));
  }
  const people = t === 'persona' || mode !== 'item' ? null : h('div', { class: 'af' }, h('span', { class: 'lab', id: 'addWhoLab' }, 'Per chi?'),
    h('div', { class: 'people', role: 'radiogroup', 'aria-labelledby': 'addWhoLab' }, fam.members.length ? fam.members.map(m => {
      const c = PALETTE[m.color % PALETTE.length]; const on = add.v.who === m.name;
      return h('button', { type: 'button', class: 'pp' + (on ? ' on' : ''), role: 'radio', 'aria-checked': String(on), 'data-who': m.name, style: { '--pc': c.ring, '--bg': c.tint },
        onclick: () => { add.v.who = on ? '' : m.name; renderAdd(); } }, h('span', { class: 'pa', style: { background: c.bg, color: c.fg } }, initial(m.name)), h('span', { class: 'pn' }, m.name));
    }) : h('span', { class: 'hint' }, 'Aggiungi le persone di casa con «Persona».')));
  const focusId = document.activeElement?.id;
  win.replaceChildren(
    h('div', { class: 'handle', 'aria-hidden': 'true' }),
    h('div', { class: 'wh1' }, h('h2', { class: 'wt', id: 'addTitle' }, 'Aggiungi'),
      h('button', { type: 'button', class: 'wx', id: 'addClose', 'aria-label': 'Chiudi', onclick: () => closeAdd() }, icon('x', { size: 18, width: 2.8, color: '#3E3650' }))),
    h('form', { id: 'addForm2', class: 'wform', novalidate: true, 'data-type': t, onsubmit: e => { e.preventDefault(); saveAdd(); } },
      h('span', { class: 'lab' }, 'Cosa vuoi aggiungere?'), types,
      mode === 'newlist' ? addField('Nome della lista', addInput('newTitle', 'name', { type: 'text', maxlength: '80', placeholder: 'Gita al mare' }))
        : mode === 'join' ? addField('Link o chiave', addInput('joinInput', 'join', { type: 'text', placeholder: 'Incolla il link o la chiave', ...(pendingJoin ? { readonly: true } : {}) }))
        : addField('Nome', addInput('addName', 'name', { type: 'text', maxlength: t === 'persona' ? '40' : '120', placeholder: { voce: 'Latte', evento: 'Piscina', spesa: 'Spesa settimanale', missione: 'Rifare il letto', promemoria: add.v.timer ? 'Timer schermo' : 'Sciroppo', persona: 'Nonna' }[t] })),
      two.length ? h('div', { class: 'two' }, two) : null,
      t === 'promemoria' && !add.v.timer ? addField('Intervallo minimo (ore) · facoltativo', addInput('addGap', 'gap', { type: 'number', min: '1', max: '72', inputmode: 'numeric', placeholder: 'es. 6' })) : null,
      t === 'promemoria' ? h('button', { type: 'button', id: 'addTimer', class: 'tg' + (add.v.timer ? ' on' : ''), role: 'switch', 'aria-checked': String(!!add.v.timer),
        onclick: () => { add.v.timer = !add.v.timer; add.error = ''; renderAdd(); } }, icon('timer', { size: 22, cls: 'e' }), h('span', { id: 'addTimerTxt' }, add.v.timer ? timerBanner(add.v.mins) : 'Rendilo un timer (durata in minuti)')) : null,
      mode === 'newlist' ? h('p', { class: 'hint' }, 'Senza passphrase viene generata una chiave casuale a 256 bit.') : null,
      people,
      add.error ? h('p', { id: mode === 'join' ? 'notice' : 'formError', class: 'err', role: 'alert' }, add.error) : null,
      h('button', { type: 'submit', id: mode === 'join' ? 'joinBtn' : mode === 'newlist' ? 'newList' : 'addSave', class: 'save' }, icon('check', { size: 22, width: 3.2, color: '#1F4D38' }), mode === 'join' ? 'Unisciti' : mode === 'newlist' ? 'Crea lista' : 'Salva')));
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
}

async function saveAdd() {
  if (add.type === 'voce' && add.mode === 'newlist') {
    const kind = KINDS[add.v.kind] ? add.v.kind : 'lista';
    await createList(String(add.v.name || '').trim() || (kind === 'lista' ? 'Nuova lista' : KINDS[kind].label), add.v.pass, kind);
    return;
  }
  if (add.type === 'voce' && add.mode === 'join') {
    if (!pendingJoin && !String(add.v.join || '').trim()) { add.error = 'Incolla il link o la chiave.'; renderAdd(); return; }
    await joinFromInput(pendingJoin ? pendingJoin.token : add.v.join, pendingJoin ? add.v.joinPass : '');
    return;
  }
  const fam = family();
  const ul = userLists();
  const premiKids = Object.fromEntries(ul.filter(l => listKind(l) === 'premi').map(l => [l.id, premiView(l.state).kids.map(k => k.name)]));
  const res = buildAdd(add.type, add.v, { members: fam.members, lists: ul.map(l => ({ id: l.id, kind: listKind(l), title: listLabel(l) })), premiKids, today: ymd(now()) });
  if (res.error) { add.error = res.error; renderAdd(); $('#formError')?.scrollIntoView?.({ block: 'nearest' }); return; }
  const type = add.type, v = add.v;
  const famOps = [], byList = new Map();
  for (const w of res.writes) {
    const id = (w.prefix || '') + nextId();
    const op = w.prefix === '' ? (s => opSet(s, clock, id, w.fields)) : setRec(id, w.fields);
    if (w.room === 'family') famOps.push(op); else { if (!byList.has(w.room)) byList.set(w.room, []); byList.get(w.room).push(op); }
  }
  if (type === 'evento') calSel = v.date;
  if (type === 'missione' && v.who) premiKid = v.who;
  for (const [id, ops] of byList) applyOps(id, ops);
  if (famOps.length) { const fid = await ensureFamily(); applyOps(fid, famOps); }
  if (type === 'persona' && v.role === 'bambino') {      // un bambino nuovo è subito disponibile in ogni lista Premi
    const nm = res.writes[0].fields.text;
    for (const pl of userLists().filter(x => listKind(x) === 'premi')) if (!premiView(pl.state).kids.some(k => k.name === nm)) applyOps(pl.id, [setRec('kid_' + nextId(), { text: nm, stars: 0 })]);
  }
  closeAdd();
  render(); scheduleSync();
}

// ---- Render + nav ---------------------------------------------------------------------

const TITLES = { oggi: 'Oggi', liste: 'Liste', calendario: 'Calendario', routine: 'Routine', spese: 'Spese', impostazioni: 'Impostazioni' };
/** ＋ in alto: tipo e valori preselezionati in base alla schermata (lista aperta, giorno e persona del calendario...). */
function addContext() {
  const cur = screen === 'liste' && currentId ? lists.get(currentId) : null;
  const kind = cur ? listKind(cur) : '';
  const type = defaultAddType(screen, kind);
  const preset = cur ? (kind === 'premi' ? { premi: cur.id, who: premiKid || '' } : { list: cur.id })
    : screen === 'calendario' ? { who: calWho, date: calSel || ymd(now()) } : {};
  if (defaultAddMode(screen, !!cur) === 'newlist') preset.mode = 'newlist';   // v7: dalla griglia Liste il ＋ propone «Nuova lista»
  return { type, preset };
}
function updateNav() {
  const idx = NAV_SCREENS.indexOf(screen);
  document.querySelectorAll('#nav .nv').forEach((b, i) => { b.classList.toggle('on', i === idx); if (i === idx) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  document.documentElement.dataset.screen = screen;
  $('#title').textContent = TITLES[screen] || 'Oggi';
  // v6: in alto a sinistra l'icona monoline della sezione attiva, sul suo colore pastello (stesso box 44x44 ovunque)
  const si = SECTION_ICONS[screen] || SECTION_ICONS.oggi, logo = $('#logo');
  if (logo.dataset.icon !== si.icon) { logo.replaceChildren(icon(si.icon, { size: 26, color: si.fg })); logo.dataset.icon = si.icon; }
  logo.style.setProperty('background', si.bg); logo.dataset.section = screen;
  const set = screen === 'impostazioni';
  $('#setBtn').classList.toggle('on', set); $('#setBtn').setAttribute('aria-pressed', String(set));
  if (!liquid) return;
  if (idx < 0) liquid.hide(); else liquid.go(idx, SCREEN_COLORS[screen]);
}

let lastKey = '';
const NO_RESTORE = new Set(['joinInput', 'joinPass']);
function render() {
  const key = screen + '|' + currentId + '|' + setView + '|' + routineHist;
  const focusId = document.activeElement?.id;
  const keep = new Map();
  if (key === lastKey) for (const el of app.querySelectorAll('input[id], select[id]')) if (!NO_RESTORE.has(el.id) && el.type !== 'checkbox') keep.set(el.id, el.value);
  const views = { oggi: renderOggi, liste: renderListe, calendario: renderCalendario, spese: renderSpese, routine: renderRoutine, impostazioni: renderImpostazioni };
  const view = (views[screen] || renderOggi)();
  if (key !== lastKey) view.classList.add('enter');          // cambio scheda/schermata: 450 ms (solo quando cambia)
  const top = app.scrollTop;
  app.replaceChildren(view);
  if (key === lastKey) app.scrollTop = top;
  const bars = [...app.querySelectorAll('.prog i[data-to]')];
  if (bars.length) requestAnimationFrame(() => requestAnimationFrame(() => { for (const b of bars) { b.style.width = b.dataset.to + '%'; progPrev.set(b.dataset.list, Number(b.dataset.to)); } }));
  popId = null;
  for (const [id, v] of keep) { const el = document.getElementById(id); if (el && el.value !== v && v !== '') el.value = v; }
  if (focusId && key === lastKey) { const el = document.getElementById(focusId); if (el && el.matches('input,select')) el.focus(); }
  lastKey = key;
  updateNav();
}

// ---- v7: tasto Indietro (gesto/pulsante Android, browser) --------------------------------
// Cronologia con una sola guardia: [..precedente..] base(lp:'base') guardia(lp:'guard').
// La navigazione interna NON aggiunge voci: vive in memoria (sotto-viste + stack delle schede).
// Ogni Indietro consuma la guardia -> popstate -> l'app gestisce e, se resta, ri-arma la guardia con pushState.
// URL sempre location.pathname + location.search + location.hash: #key= e il sottopercorso /lista-privacy/ restano intatti.
const navStack = [];          // schede visitate prima di quella attuale
let navBack = false;          // true mentre l'Indietro cambia scheda (non registra nello stack)
let exitAsk = false;          // dialogo «Vuoi uscire da Liste Privacy?» aperto
let leaving = false;          // uscita consentita: i popstate successivi non ri-armano
let askDlg = null;            // { resolve, danger } dialogo di conferma in-app aperto
const here = () => location.pathname + location.search + location.hash;

function armHistory() {
  history.replaceState({ lp: 'base' }, '', here());
  history.pushState({ lp: 'guard' }, '', here());
}
function rearm() { if (!leaving && history.state?.lp !== 'guard') history.pushState({ lp: 'guard' }, '', here()); }

/** Dialogo di conferma in-app (sostituisce window.confirm: così l'Indietro può chiuderlo). Risolve true/false. */
function askConfirm(message, okLabel = 'Conferma') {
  return new Promise(resolve => {
    closeAsk(false);
    askDlg = { resolve };
    const root = $('#askRoot');
    root.replaceChildren(
      h('div', { class: 'dim', onclick: () => closeAsk(false) }),
      h('div', { class: 'askbox', id: 'askDlg', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'askMsg' },
        h('p', { class: 'askmsg', id: 'askMsg' }, message),
        h('div', { class: 'askrow' },
          h('button', { type: 'button', class: 'askbtn soft', id: 'askNo', onclick: () => closeAsk(false) }, 'Annulla'),
          h('button', { type: 'button', class: 'askbtn danger2', id: 'askYes', onclick: () => closeAsk(true) }, okLabel))));
    root.hidden = false;
    $('#askNo').focus({ preventScroll: true });
  });
}
function closeAsk(result) {
  if (!askDlg) return;
  const { resolve } = askDlg; askDlg = null;
  const root = $('#askRoot'); root.hidden = true; root.replaceChildren();
  resolve(result);
}

function showExit() {
  exitAsk = true;
  const root = $('#exitRoot');
  root.replaceChildren(
    h('div', { class: 'dim', onclick: stayInApp }),
    h('div', { class: 'askbox exit', id: 'exitDlg', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'exitMsg' },
      h('span', { class: 'askic', 'aria-hidden': 'true' }, icon('doorOut', { size: 30, color: '#8A3F24' })),
      h('p', { class: 'askmsg', id: 'exitMsg' }, 'Vuoi uscire da Liste Privacy?'),
      h('div', { class: 'askrow' },
        h('button', { type: 'button', class: 'askbtn stay', id: 'exitStay', onclick: stayInApp }, 'Resta'),
        h('button', { type: 'button', class: 'askbtn leave', id: 'exitLeave', onclick: leaveApp }, icon('doorOut', { size: 20 }), 'Esci'))));
  root.hidden = false;
  $('#exitStay').focus({ preventScroll: true });
}
function hideExit() {
  exitAsk = false;
  const root = $('#exitRoot'); root.hidden = true; root.replaceChildren();
}
function stayInApp() { hideExit(); rearm(); }
/** Esci: siamo sulla guardia -> -2 supera base e torna alla pagina precedente (se esiste). */
function leaveApp() { hideExit(); leaving = true; history.go(-2); }

const addOpen = () => !!add && !$('#sheet').hidden;
const settingsOpen = () => $('#settings').open;
function subviewOpen() {
  return (screen === 'liste' && !!currentId) || (screen === 'routine' && !!routineHist) || (screen === 'impostazioni' && !!setView);
}
function closeSubview() {
  if (screen === 'liste' && currentId) { currentId = null; shareOpen = false; premiEdit = false; }
  else if (screen === 'routine' && routineHist) routineHist = null;
  else if (screen === 'impostazioni' && setView) { setView = ''; shareRoom = null; }
  render(); app.scrollTop = 0;
}

function onPop(e) {
  if (leaving) return;
  // link #key= aperto nella stessa scheda: Chrome emette popstate (stato nullo) prima di hashchange. Non è un Indietro:
  // la voce nuova diventa la guardia; se era già l'app, si torna sulla guardia precedente e la si scarta tornando avanti.
  if (/key=/.test(location.hash)) { history.replaceState({ lp: 'guard' }, '', here()); return; }
  // Ogni altro popstate è un Indietro: l'app ri-arma sempre con pushState, che cancella le voci «Avanti».
  // 1. dialogo di uscita già aperto -> secondo Indietro: si esce (siamo sulla base, un passo ancora)
  if (exitAsk) { hideExit(); leaving = true; history.back(); return; }
  // 2. finestre/modali
  if (askDlg) { closeAsk(false); rearm(); return; }
  if (settingsOpen()) { $('#settings').close(); rearm(); return; }
  if (addOpen()) { closeAdd(true); rearm(); return; }
  // 3. sotto-viste
  if (subviewOpen()) { closeSubview(); rearm(); return; }
  // 4. Impostazioni o scheda diversa da Oggi -> scheda precedente visitata (o Oggi)
  if (screen !== 'oggi') {
    let prev = navStack.pop();
    while (prev && prev === screen) prev = navStack.pop();
    navBack = true;
    try { go(prev && TITLES[prev] ? prev : 'oggi'); } finally { navBack = false; }
    app.scrollTop = 0;
    rearm(); return;
  }
  // 5. radice Oggi -> conferma di uscita
  rearm();
  showExit();
}

// ---- Avvio ---------------------------------------------------------------------

async function handleHash() {
  const m = /key=([A-Za-z0-9_.-]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState({ lp: 'guard' }, '', location.pathname + location.search);   // v7: la voce resta la guardia
  await joinFromInput(m[1], '');
}

async function init() {
  store = await openStore();
  let device = await store.getMeta('device');
  if (!device) { device = Array.from(randomBytes(4), b => b.toString(16).padStart(2, '0')).join(''); await store.setMeta('device', device); }
  deviceId = device;
  clock = new Clock(device);
  const savedRelay = await store.getMeta('relay');
  if (typeof savedRelay === 'string') relayUrl = savedRelay;
  familyId = (await store.getMeta('familyId')) || null;
  demoLoaded = !!(await store.getMeta('demoLoaded'));
  if ((await store.getMeta('meteo')) !== undefined) await store.delMeta('meteo');   // v6: Meteo rimosso (pulizia della preferenza v5)
  for (const l of await store.listLists()) {
    lists.set(l.id, l);
    for (const r of Object.values(l.state)) for (const c of Object.values(r.f)) clock.observe(c.t);
  }
  $('#settingsForm').addEventListener('submit', async e => {
    if (e.submitter?.value !== 'save') return;
    const v = $('#relayInput').value.trim().replace(/\/+$/, '');
    relayUrl = v; await store.setMeta('relay', v); scheduleSync(50); render();
  });
  $('#importFile').addEventListener('change', async e => {
    const file = e.target.files?.[0]; e.target.value = '';
    if (file) await importText(await file.text());
  });
  const navItems = [...document.querySelectorAll('#nav .nv')];
  // v6: icone da src/icons.js (barra: solo icone su telefono, etichetta accanto da 700 px; aria-label sempre)
  navItems.forEach((b, i) => { const s = NAV_SCREENS[i]; b.setAttribute('aria-label', TITLES[s]); b.prepend(icon(SECTION_ICONS[s].icon, { size: 24 })); });
  $('#addTop').replaceChildren(icon('plus', { size: 26, color: '#6B3320' }));
  $('#setBtn').replaceChildren(icon('gear', { size: 24, color: '#4A3F6B' }));
  navItems.forEach((b, i) => b.addEventListener('click', () => {
    const s = NAV_SCREENS[i];
    if (s === 'liste') go('liste', null);       // «Liste» apre sempre la griglia
    else { if (s === 'routine') routineHist = null; go(s); }
  }));
  $('#addTop').addEventListener('click', e => { const { type, preset } = addContext(); openAdd(type, e.currentTarget, preset); });
  $('#setBtn').addEventListener('click', () => (screen === 'impostazioni' ? go(prevScreen === 'impostazioni' ? 'oggi' : prevScreen) : go('impostazioni')));
  liquid = new Liquid($('#navIn'), navItems);
  window.addEventListener('online', () => scheduleSync(100));
  window.addEventListener('offline', () => setStatus('offline'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSync(100); });
  window.addEventListener('hashchange', handleHash);
  document.addEventListener('keydown', e => { if (e.key !== 'Escape') return; if (askDlg) closeAsk(false); else if (exitAsk) stayInApp(); else if (add) closeAdd(); });
  setInterval(() => { if (!document.hidden) syncAll(); }, 15000);
  setInterval(() => {
    // v6: un timer arrivato a zero conta come esecuzione nello storico
    for (const [rid, tm] of timers) if (tm.end && Date.now() >= tm.end) {
      timers.delete(rid);
      const r = family().routines.find(x => x.id === rid);
      if (r) famMutate(setRec('h_' + nextId(), { rid, ts: Date.now(), by: r.who || '', del: false })); else render();
    }
    for (const el of document.querySelectorAll('[data-timer]')) {
      const r = family().routines.find(x => x.id === el.dataset.timer);
      if (r) el.textContent = timerLeft(r);
    }
  }, 1000);
  setStatus(relayUrl ? 'ok' : 'local');
  render();
  await handleHash();
  armHistory();
  window.addEventListener('popstate', onPop);
  // ritorno dalla cache (Avanti dopo essere usciti): ri-arma la guardia
  window.addEventListener('pageshow', e => { if (e.persisted) { leaving = false; hideExit(); if (history.state?.lp === 'guard') return; if (history.state?.lp === 'base') rearm(); else armHistory(); } });
  if (relayUrl) scheduleSync(100);
  document.documentElement.dataset.ready = '1';
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(console.error);
init().catch(e => { console.error(e); app.textContent = 'Errore di avvio: ' + e.message; });
