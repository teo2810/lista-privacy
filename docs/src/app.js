// Liste Privacy · organizzatore di famiglia. UI + orchestrazione.
// Nessun innerHTML con dati utente (solo textContent) -> niente XSS da liste condivise.
// Ogni lista (Spesa, Compiti, Premi, To-do, ...) e lo "spazio famiglia" (membri, calendario, spese, routine)
// sono stanze cifrate end-to-end: stessi record LWW, stesso sync a delta cifrati, stessa condivisione con #key=.
import { relay as defaultRelay } from '../config.js';
import {
  generateSecret, secretFromPassphrase, deriveKeys, randomBytes, b64uEncode, b64uDecode,
  encodeKeyToken, encodePassphraseToken, parseKeyToken, extractKeyToken, buildShareLink,
} from './crypto.js';
import { Clock, opSet, opDone, opDelete, opMeta, newItemId, visibleItems, getTitle, getField } from './merge.js';
import { openStore, newListRecord } from './store.js';
import { syncOnce, recordVersion } from './sync.js';
import { h, icon, starIcon } from './dom.js';
import { Liquid, MOTION } from './liquid.js';
import {
  SCREEN_COLORS, KINDS, FAMILY_KIND, PALETTE, EXPENSE_CATS, catColor, personColor, initial,
  ymd, hhmm, parseYmd, addDays, daysBetween, cap, longDate, shortDay, relDays, monthGrid, MONTHS, WEEKDAYS,
  formatEuro, parseEuro, checkAmount, whoShown, ADD_TYPES, defaultAddType, buildAdd, timerBanner, uniqueParts, familyView, premiView, monthExpenses, routineDone, nextEvent, demoData,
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
let screen = 'oggi';          // oggi | liste | calendario | spese | routine | altro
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

// Badge unico in tutte le schermate: dice dove stanno i dati ADESSO, quindi stesso stato => stesso testo ovunque.
// Senza relay (o prima di ogni sync) = «Solo locale»; con il relay = Sincronizzato / Offline / Errore. I dati condivisi sono sempre cifrati.
const STATUS = {
  local: ['Solo locale', '', 'Dati solo su questo dispositivo. Condividendo, viaggiano cifrati.'],
  syncing: ['Sync…', '', 'Sincronizzazione cifrata in corso.'],
  ok: ['Sincronizzato', 'ok', 'Sincronizzato: sul relay passano solo dati cifrati.'],
  offline: ['Offline', '', 'Offline: le modifiche restano qui e partono appena torni in linea.'],
  error: ['Errore sync', 'err', 'Errore di sincronizzazione: riprovo a breve.'],
};
function statusPill() {
  const [txt, cls, tip] = STATUS[syncState];
  return h('span', { id: 'status', class: 'pill ' + cls, role: 'status', 'data-state': syncState, title: tip }, icon('lock', { size: 12, width: 2.6 }), h('span', { class: 'pt' }, txt));
}
function setStatus(s) {
  syncState = s;
  const el = $('#status');
  if (el) el.replaceWith(statusPill());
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
  if (s !== screen) { formOpen = ''; formError = ''; }
  screen = s;
  if (id !== undefined) { currentId = id; shareOpen = false; premiEdit = false; }
  render();
  if (s !== 'oggi' || id !== undefined) scrollTo(0, 0);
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
    ...d.routines.map(r => setRec('r_' + nextId(), { text: r.text, time: r.time, who: r.who, kind: r.kind, mins: r.mins || 0, icon: r.icon || '', note: r.note || '', date: r.date || '' })),
  ]);
  demoLoaded = true; await store.setMeta('demoLoaded', true);
  go('oggi', null);
  scheduleSync(200);
}

// ---- Pezzi di UI ------------------------------------------------------------------

const avatar = (name, members, cls = 'a22') => { const c = personColor(name, members); return h('div', { class: cls + ' ring', style: { background: c.bg, color: c.fg, '--pc': c.ring }, title: name }, initial(name)); };
const whoPill = (name, members) => h('span', { class: 'who' }, avatar(name, members, 'wa'), h('span', { class: 'wn' }, name));
const plusBtn = (id, label, type, preset) => h('button', { id, class: 'addtop', 'aria-label': label, title: label, onclick: e => openAdd(typeof type === 'function' ? type() : type, e.currentTarget, typeof preset === 'function' ? preset() : preset) }, icon('plus', { size: 24, width: 3, color: '#6B3320' }));
const dot = color => h('span', { class: 'dot', style: { background: color } });
function topBar({ back, title, bold, sub, pill, extra }) {
  return h('div', { class: 'top' + (back ? ' has-back' : '') + (extra ? ' has-extra' : '') },
    back ? h('button', { id: back.id, class: 'back', 'aria-label': 'Indietro', onclick: back.fn }, icon('back', { size: 18, width: 2.6 })) : null,
    h('h1', { class: 'h1' }, title, bold ? h('b', {}, bold) : null), extra || null, pill || null, sub ? h('div', { class: 'sub' }, sub) : null);
}
function whoOptions(members, sel = '', none = 'Nessuno') {
  return [h('option', { value: '' }, none), ...members.map(m => { const o = h('option', { value: m.name }, m.name); if (m.name === sel) o.selected = true; return o; })];
}
const field = (label, input) => h('label', { class: 'fl' }, h('span', { class: 'fll' }, label), input);
function shareCard(l, p = '', title = 'Condividi cifrata') {
  const token = l.kind === 'passphrase' ? encodePassphraseToken(b64uDecode(l.salt)) : encodeKeyToken(b64uDecode(l.secret));
  const link = buildShareLink(location.origin + location.pathname, token);
  const wrap = h('div', { class: 'sharewrap' });
  const copy = h('button', { id: p + 'copyBtn', class: 'sb2', onclick: async () => {
    shareOpen = true;
    try { await navigator.clipboard.writeText(link); render(); const b = $('#' + p + 'copyBtn'); if (b) b.textContent = 'Copiato!'; } catch { render(); }
  } }, 'Copia link');
  wrap.append(h('div', { class: 'share' },
    h('div', { class: 'si' }, icon('share', { size: 20, color: '#23355C' })),
    h('div', { class: 'stx' }, h('div', { class: 'st1' }, title), h('div', { class: 'st2' }, l.kind === 'passphrase'
      ? 'Link col solo salt: la passphrase si comunica a parte.' : 'Link cifrato: la chiave dopo # non va al server.')),
    copy));
  wrap.append(h('div', { class: 'sharerow' },
    h('button', { id: p + 'shareBtn', class: 'linkbtn', 'aria-expanded': String(shareOpen), onclick: () => { shareOpen = !shareOpen; render(); } }, shareOpen ? 'Nascondi link e chiave' : 'Mostra link e chiave'),
    h('button', { id: p + 'deleteListBtn', class: 'linkbtn danger', onclick: async () => {
      if (!confirm('Eliminare dal dispositivo? Le altre copie e il relay restano.')) return;
      await store.deleteList(l.id); lists.delete(l.id); keyCache.delete(l.id);
      if (currentId === l.id) currentId = null;
      render();
    } }, 'Rimuovi da questo dispositivo')));
  if (shareOpen) {
    wrap.append(h('div', { id: p + 'sharePanel', class: 'card sharepanel' },
      h('p', {}, l.kind === 'passphrase'
        ? 'Passphrase: invia il link e comunica la passphrase a parte. Il link contiene solo il salt.'
        : 'Chi ha questo link legge e modifica. La chiave sta dopo il # e non viene mai inviata al server.'),
      h('div', { id: p + 'shareLink', class: 'linkbox' }, link),
      h('p', { class: 'hint' }, 'Oppure condividi solo la chiave:'), h('div', { id: p + 'shareKey', class: 'linkbox' }, token)));
  }
  return wrap;
}

// ---- Oggi ---------------------------------------------------------------------

function listSummary(l) {
  const k = listKind(l);
  if (k === 'premi') { const pv = premiView(l.state); return pv.kids.length ? pv.kids.map(x => x.name + ' ' + x.stars).join(' · ') : 'Nessun bambino'; }
  const open = visibleItems(l.state).filter(i => !i.done).length;
  return k === 'spesa' || k === 'lista' ? open + (open === 1 ? ' voce' : ' voci') : open + ' da fare';
}

function renderOggi() {
  const t = now(), today = ymd(t);
  const fam = family();
  const ul = userLists();
  const openItems = ul.filter(l => !['premi'].includes(listKind(l))).reduce((s, l) => s + visibleItems(l.state).filter(i => !i.done).length, 0);
  const evToday = fam.events.filter(e => e.date === today);
  const reminders = fam.routines.filter(r => r.kind === 'promemoria' && !routineDone(r, t)).length;
  const nx = nextEvent(fam.events, t);
  const badges = new Map();
  for (const l of ul) if (listKind(l) === 'premi') for (const k of premiView(l.state).kids) badges.set(k.name, (badges.get(k.name) || 0) + k.open);

  const wrap = h('div', { class: 'screen s-oggi' });
  wrap.append(h('div', { class: 'hd' },
    h('div', { class: 'brand' }, h('div', { class: 'logo' }, icon('shield', { size: 22, color: '#23355C' })),
      h('div', {}, h('h1', { class: 'h1' }, 'Liste ', h('b', {}, 'Privacy')), h('div', { class: 'sub' }, 'Organizzatore di famiglia'))),
    statusPill()));

  const hero = h('section', { class: 'hero' },
    h('div', { class: 'd' }, longDate(t)),
    h('h2', { class: 't' }, 'Oggi in famiglia'),
    h('div', { class: 'stats' },
      h('div', { class: 'st' }, h('div', { class: 'n num', id: 'statItems' }, String(openItems)), h('div', { class: 'l' }, 'voci nelle liste')),
      h('div', { class: 'st' }, h('div', { class: 'n num rose', id: 'statEvents' }, String(evToday.length)), h('div', { class: 'l' }, evToday.length === 1 ? 'evento oggi' : 'eventi oggi')),
      h('div', { class: 'st' }, h('div', { class: 'n num', id: 'statReminders' }, String(reminders)), h('div', { class: 'l' }, reminders === 1 ? 'promemoria' : 'promemoria'))),
    h('div', { class: 'next', id: 'nextEvent' }, nx
      ? [dot(personColor(nx.who, fam.members).dot), 'Prossimo · ' + (nx.date === today ? (nx.time || 'oggi') : shortDay(nx.date)) + ' ' + nx.text + (whoShown(nx) ? ' · ' + whoShown(nx) : '')]
      : [dot('#B8A9C9'), 'Nessun evento in arrivo']));
  const hfam = h('div', { class: 'hfam' });
  for (const m of fam.members.slice(0, 5)) {
    const c = PALETTE[m.color % PALETTE.length];
    const b = badges.get(m.name);
    hfam.append(h('button', { class: 'hf', 'data-who': m.name, onclick: () => { calWho = m.name; go('calendario'); } },
      h('div', { class: 'hav', style: { background: c.bg, color: c.fg, '--pc': c.ring } }, initial(m.name), b ? h('i', {}, String(b)) : null), h('span', {}, m.name)));
  }
  hfam.append(h('button', { class: 'hf', id: 'addMemberHome', 'aria-label': 'Aggiungi', onclick: e => openAdd('persona', e.currentTarget.querySelector('.hav')) }, h('div', { class: 'hav add' }, icon('plus', { size: 20, width: 3, color: '#5A4F63' })), h('span', {}, 'Aggiungi')));
  hero.append(hfam);
  wrap.append(hero);

  if (!ul.length && !familyRoom()) {
    wrap.append(h('section', { class: 'card start' },
      h('h2', {}, 'Benvenuti!'),
      h('p', {}, 'Tutto resta su questo dispositivo, cifrato quando lo condividi. Crea la prima lista oppure prova l\'app con una famiglia di esempio.'),
      h('div', { class: 'btnrow' },
        h('button', { id: 'startNew', onclick: e => openAdd('voce', e.currentTarget, { mode: 'newlist' }) }, 'Crea una lista'),
        h('button', { id: 'demoBtnHome', class: 'soft', onclick: () => loadDemo() }, 'Prova con dati demo'))));
  }

  const grid = h('div', { class: 'grid' });
  // v4: tutta la card è un solo bersaglio grande (apre la griglia delle liste): righe compatte, niente scroll
  const listsCard = h('button', { class: 'card cardbtn', id: 'cardListe', onclick: () => go('liste', null) },
    h('span', { class: 'ct' }, h('span', { class: 'ic', style: { background: '#C9EFE0' } }, icon('list', { size: 17, color: '#1E7A58' })), 'Liste'));
  const lul = h('span', { id: 'lists', class: 'rows' });
  if (!ul.length) lul.append(h('span', { class: 'small' }, 'Nessuna lista.'));
  for (const l of ul.slice(0, 4)) {
    const k = listKind(l);
    lul.append(h('span', { class: 'li', 'data-id': l.id },
      dot((KINDS[k] || KINDS.lista).dot), h('span', { class: 'lt' }, listLabel(l)),
      h('span', { class: 'c' }, k === 'premi' ? [starIcon(12), listSummary(l)] : listSummary(l))));
  }
  listsCard.append(lul);
  grid.append(listsCard);

  const upcoming = fam.events.filter(e => e.date >= today && (e.date > today || (e.time || '23:59') >= hhmm(t))).slice(0, 3);
  grid.append(h('button', { class: 'card cardbtn', id: 'cardCal', onclick: () => go('calendario') },
    h('span', { class: 'ct' }, h('span', { class: 'ic', style: { background: '#E4DDF8' } }, icon('cal', { size: 17, color: '#4A3C86' })), 'Calendario'),
    upcoming.length ? upcoming.map(e => { const c = personColor(e.who, fam.members); return h('span', { class: 'ev', style: { '--pc': c.ring, '--bg': c.tint } }, h('span', { class: 'tm num' }, e.date === today ? (e.time || 'Oggi') : shortDay(e.date)),
      h('span', {}, h('span', { class: 'tx' }, e.text), h('span', { class: 'wh' }, e.date === today ? (whoShown(e) || (e.who ? 'oggi' : 'Famiglia')) : relDays(daysBetween(today, e.date))))); })
      : h('span', { class: 'small' }, 'Nessun evento in arrivo')));

  const mx = monthExpenses(fam.expenses, t);
  grid.append(h('button', { class: 'card cardbtn', id: 'cardSpese', onclick: () => go('spese') },
    h('span', { class: 'ct' }, h('span', { class: 'ic', style: { background: '#FBF0D9' } }, icon('receipt', { size: 17, color: '#B07A12' })), 'Spese'),
    h('span', { class: 'big num' }, formatEuro(mx.total)), h('span', { class: 'small' }, cap(MONTHS[t.getMonth()]) + ' · famiglia'),
    h('span', { class: 'bar' }, mx.cats.length ? mx.cats.map(c => h('i', { style: { flex: String(c.amount), background: c.color } })) : h('i', { style: { flex: '1', background: '#EFEEE9' } })),
    h('span', { class: 'leg' }, mx.cats.slice(0, 2).map(c => h('span', {}, h('i', { style: { background: c.color } }), c.id + ' ' + c.pct + '%')))));

  const timerR = fam.routines.find(r => r.kind === 'timer');
  const remind = fam.routines.find(r => r.kind === 'promemoria' && !routineDone(r, t));
  grid.append(h('section', { class: 'card' },
    h('button', { class: 'ct', onclick: () => go('routine') }, h('span', { class: 'ic', style: { background: '#F8E4EC' } }, icon('heart', { size: 17, color: '#C9557F' })), 'Routine'),
    timerR ? timerBox(timerR) : null,
    remind ? h('div', { class: 'med' }, remind.text + (remind.time ? ' · ' + remind.time : ''), h('span', {}, [remind.who, remind.note].filter(Boolean).join(' · ') || 'promemoria')) : null,
    !timerR && !remind ? h('div', { class: 'small' }, 'Nessuna routine per oggi') : null));
  wrap.append(grid);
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
function timerBox(r) {
  const running = !!timers.get(r.id)?.end;
  return h('div', { class: 'timer' }, icon('timer', { size: 18, color: '#7A5270' }),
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
  const wrap = h('div', { class: 'screen s-liste' });
  const cur = currentId ? lists.get(currentId) : null;
  // «+» nell'intestazione: apre la finestra «Aggiungi» (Voce lista, o Missione se la lista aperta è Premi)
  const addBtn = plusBtn('addTop', 'Aggiungi', () => defaultAddType('liste', cur ? listKind(cur) : ''), () => cur ? (listKind(cur) === 'premi' ? { premi: cur.id, who: premiKid || '' } : { list: cur.id }) : {});
  wrap.append(topBar({ back: { id: 'backBtn', fn: () => (currentId ? go('liste', null) : go('oggi')) }, title: 'Le mie ', bold: 'liste',
    sub: ul.length + (ul.length === 1 ? ' lista' : ' liste') + ' · condivise con la famiglia', pill: statusPill(), extra: addBtn }));
  if (cur) { wrap.append(listKind(cur) === 'premi' ? renderPremi(cur) : renderList(cur)); return wrap; }
  // griglia 2 colonne di schede grandi: icona, nome 22 px, conteggio, avatar con anello del colore persona
  const members = family().members;
  const grid = h('div', { class: 'lgrid', id: 'listGrid' });
  for (const l of ul) {
    const k = listKind(l); const K = KINDS[k] || KINDS.lista;
    grid.append(h('button', { class: 'ltile', 'data-id': l.id, 'data-kind': k, style: { background: K.tile }, onclick: () => openList(l.id) },
      h('span', { class: 'ti', 'aria-hidden': 'true' }, K.icon),
      h('span', { class: 'go', 'aria-hidden': 'true' }, icon('next', { size: 16, width: 3, color: '#3E3650' })),
      h('span', { class: 'tn' }, listLabel(l)),
      h('span', { class: 'tc' }, tileCount(l)),
      h('span', { class: 'avs' }, listParticipants(l).map(w => avatar(w, members, 'a')))));
  }
  grid.append(h('button', { id: 'tab-new', class: 'ltile newtile', 'aria-label': 'Nuova lista', onclick: e => openAdd('voce', e.currentTarget, { mode: 'newlist' }) },
    h('span', { class: 'ti', 'aria-hidden': 'true' }, icon('plus', { size: 28, width: 3, color: '#6A5A86' })), h('span', { class: 'tn' }, 'Nuova lista')));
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
  wrap.append(shareCard(l));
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
  } else head.append(h('p', { class: 'kempty' }, 'Aggiungi un bambino per iniziare a raccogliere stelline.'));
  wrap.append(head);

  wrap.append(h('div', { class: 'ksec' }, h('h2', {}, 'Missioni di oggi'),
    h('button', { id: 'premiEdit', class: 'klink', onclick: () => { premiEdit = !premiEdit; render(); } }, premiEdit ? 'Fine' : 'Modifica')));
  const ul = h('ul', { id: 'items', class: 'kgrp' });
  const missions = pv.missions.filter(m => !kid || m.who === kid.name);
  missions.forEach((m, i) => {
    ul.append(h('li', { class: 'item kit' + (m.done ? ' done' : ''), 'data-id': m.id },
      h('div', { class: 'kic', style: { background: KIC[i % KIC.length] }, 'aria-hidden': 'true' }, m.icon || '⭐'),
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
  if (kid) wrap.append(h('button', { id: 'missionOpen', class: 'addopen', onclick: e => openAdd('missione', e.currentTarget, { premi: l.id, who: kid.name }) }, icon('plus', { size: 18, width: 2.6 }), 'Nuova missione per ' + kid.name));
  if (premiEdit || !pv.kids.length) {
    wrap.append(h('form', { id: 'kidForm', class: 'card formcard', onsubmit: e => {
      e.preventDefault(); const n = $('#kidInput').value.trim(); if (!n) return;
      premiKid = n; mutate(x => opSet(x.state, clock, 'kid_' + nextId(), { text: n, stars: 0 }));
    } }, h('h2', {}, 'Aggiungi un bambino'), field('Nome', h('input', { id: 'kidInput', type: 'text', maxlength: '40', autocomplete: 'off' })), h('button', { type: 'submit' }, 'Aggiungi')));
    wrap.append(h('form', { id: 'goalForm', class: 'card formcard', onsubmit: e => {
      e.preventDefault(); const g = $('#goalInput').value.trim() || 'Premio'; const tg = Number($('#targetInput').value) || 10;
      mutate(x => opMeta(x.state, clock, { goal: g, target: tg }));
    } }, h('h2', {}, 'Premio da raggiungere'),
      field('Premio', h('input', { id: 'goalInput', type: 'text', maxlength: '80', value: pv.goal })),
      field('Stelline necessarie', h('input', { id: 'targetInput', type: 'number', min: '1', max: '99', value: String(pv.target) })),
      h('button', { type: 'submit' }, 'Salva premio')));
  }
  wrap.append(shareCard(l));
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
  wrap.append(topBar({ title: 'Calendario', sub: 'Eventi e promemoria della famiglia', pill: statusPill(),
    extra: plusBtn('calAdd', 'Aggiungi', 'evento', () => ({ who: calWho, date: calSel })) }));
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
  ag.append(h('div', { class: 'agd' }, (calSel === today ? 'OGGI · ' + WEEKDAYS[sd.getDay()].toUpperCase() + ' ' + sd.getDate() : longDate(sd))));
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
  wrap.append(topBar({ title: 'Spese', sub: cap(MONTHS[t.getMonth()]) + ' ' + t.getFullYear() + ' · famiglia', pill: statusPill() }));
  wrap.append(h('section', { class: 'shead' },
    h('div', { class: 'd' }, 'TOTALE DEL MESE'),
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
  if (!mx.list.length) ul.append(h('li', { class: 'hint' }, 'Nessuna spesa questo mese.'));
  wrap.append(ul);
  wrap.append(h('button', { id: 'expenseOpen', class: 'addopen', onclick: e => openAdd('spesa', e.currentTarget) }, icon('plus', { size: 18, width: 2.6 }), 'Nuova spesa'));
  return wrap;
}

// ---- Routine -----------------------------------------------------------------------

function renderRoutine() {
  const t = now();
  const fam = family();
  const wrap = h('div', { class: 'screen s-routine' });
  wrap.append(topBar({ back: { id: 'routineBack', fn: () => go('altro') }, title: 'Routine', sub: 'Abitudini, timer e promemoria locali', pill: statusPill() }));
  const ul = h('ul', { id: 'routines', class: 'kgrp' });
  fam.routines.forEach((r, i) => {
    const done = routineDone(r, t);
    ul.append(h('li', { class: 'kit' + (done ? ' done' : ''), 'data-id': r.id },
      h('div', { class: 'kic', style: { background: KIC[(i + 3) % KIC.length] }, 'aria-hidden': 'true' }, r.icon || (r.kind === 'timer' ? '⏱️' : '🔔')),
      h('div', { class: 'txt' }, h('span', { class: 'nm' }, r.text),
        h('div', { class: 'q' }, [r.day && r.day !== ymd(t) ? shortDay(r.day) : '', r.time, r.who, r.kind === 'timer' ? 'timer ' + r.mins + ' min' : (done ? 'Fatto oggi!' : r.note || 'promemoria')].filter(Boolean).join(' · '),
          r.kind === 'timer' && timers.has(r.id) ? [' · ', h('span', { 'data-timer': r.id }, timerLeft(r))] : null)),
      h('div', { class: 'rt' },
        h('button', { class: 'del', 'aria-label': 'Elimina ' + r.text, onclick: () => famMutate(setRec(r.id, { del: true })) }, icon('x', { size: 16, width: 2.4 })),
        r.kind === 'timer'
          ? h('button', { class: 'kcb play', 'aria-label': timers.get(r.id)?.end ? 'Pausa' : 'Avvia timer', onclick: () => toggleTimer(r) }, icon(timers.get(r.id)?.end ? 'pause' : 'play', { size: 20, color: '#6B4E00' }))
          : h('button', { class: 'kcb' + (done ? ' on' : ''), 'aria-pressed': String(done), 'aria-label': 'Fatto oggi: ' + r.text, onclick: () => famMutate(setRec(r.id, { date: done ? '' : ymd(now()) })) },
            done ? icon('check', { size: 20, width: 3.2, color: '#1F5A3A' }) : null))));
  });
  if (!fam.routines.length) ul.append(h('li', { class: 'hint' }, 'Nessuna routine. Aggiungine una qui sotto.'));
  wrap.append(ul);
  wrap.append(h('button', { id: 'routineOpen', class: 'addopen', onclick: e => openAdd('promemoria', e.currentTarget) }, icon('plus', { size: 18, width: 2.6 }), 'Nuovo promemoria'));
  wrap.append(h('button', { id: 'timerOpen', class: 'addopen', onclick: e => openAdd('promemoria', e.currentTarget, { timer: true }) }, icon('plus', { size: 18, width: 2.6 }), 'Nuovo timer'));
  return wrap;
}

// ---- Altro -------------------------------------------------------------------------

function renderAltro() {
  const fam = family();
  const fr = familyRoom();
  const wrap = h('div', { class: 'screen s-altro' });
  wrap.append(topBar({ title: 'Altro', sub: 'Famiglia, condivisione e impostazioni', pill: statusPill() }));

  const mem = h('section', { class: 'card sect' }, h('h2', { class: 'ct' }, h('span', { class: 'ic', style: { background: '#E4DDF8' } }, icon('users', { size: 17, color: '#4A3C86' })), 'Famiglia'));
  const ml = h('ul', { id: 'members', class: 'rows' });
  for (const m of fam.members) {
    const c = PALETTE[m.color % PALETTE.length];
    ml.append(h('li', { class: 'mrow' }, h('div', { class: 'a22 big ring', style: { background: c.bg, color: c.fg, '--pc': c.ring } }, initial(m.name)),
      h('span', { class: 'nm' }, m.name), h('span', { class: 'small' }, m.kind === 'bambino' ? 'bambino' : 'adulto'),
      h('button', { class: 'del', 'aria-label': 'Rimuovi ' + m.name, onclick: () => famMutate(setRec(m.id, { del: true })) }, icon('x', { size: 16, width: 2.4 }))));
  }
  if (!fam.members.length) ml.append(h('li', { class: 'hint' }, 'Nessun membro: aggiungi le persone di casa (solo nomi o soprannomi).'));
  mem.append(ml);
  mem.append(h('button', { id: 'memberOpen', class: 'addopen', onclick: e => openAdd('persona', e.currentTarget) }, icon('plus', { size: 18, width: 2.6 }), 'Aggiungi persona'));
  wrap.append(mem);

  wrap.append(h('button', { id: 'goRoutine', class: 'card cardbtn rowbtn', onclick: () => go('routine') },
    h('span', { class: 'ic', style: { background: '#F8E4EC' } }, icon('heart', { size: 17, color: '#C9557F' })),
    h('span', { class: 'rbt' }, h('span', { class: 'nm' }, 'Routine'), h('span', { class: 'small' }, fam.routines.length + ' tra timer e promemoria')), icon('next', { size: 18, color: '#61706A' })));

  const sh = h('section', { class: 'card sect' }, h('h2', { class: 'ct' }, h('span', { class: 'ic', style: { background: '#E4DDF8' } }, icon('share', { size: 17, color: '#4A3C86' })), 'Famiglia condivisa'),
    h('p', { class: 'hint' }, 'Membri, calendario, spese e routine stanno in uno spazio cifrato end-to-end. Condividi il link con chi vive con te: la chiave dopo # non va al server.'));
  if (fr) sh.append(shareCard(fr, 'fam', 'Condividi la famiglia'));
  else sh.append(h('button', { id: 'famCreate', onclick: async () => { await ensureFamily(); render(); } }, 'Crea lo spazio famiglia'));
  wrap.append(sh);

  wrap.append(h('section', { class: 'card sect' }, h('h2', { class: 'ct' }, h('span', { class: 'ic', style: { background: '#E3F3EB' } }, icon('gear', { size: 17, color: '#1E8A63' })), 'Sincronizzazione'),
    h('p', { class: 'hint', id: 'relayInfo' }, relayUrl ? 'Relay: ' + relayUrl : 'Solo locale: nessun server di sync impostato.'),
    h('button', { id: 'settingsBtn', class: 'soft', onclick: () => { $('#relayInput').value = relayUrl; $('#settings').showModal(); } }, 'Server di sync (relay)')));

  wrap.append(h('section', { class: 'card sect' }, h('h2', {}, 'Dati di esempio'),
    h('p', { class: 'hint' }, 'Carica una famiglia inventata (Lia, Nico, Mamma, Papà) per provare l\'app. Si aggiunge ai tuoi dati, che restano intatti.'),
    h('button', { id: 'demoBtn', class: 'soft', disabled: demoLoaded, onclick: () => loadDemo() }, demoLoaded ? 'Dati demo già caricati' : 'Carica dati demo')));

  wrap.append(h('section', { class: 'card sect privacy' }, h('h2', {}, 'Privacy'),
    h('ul', { class: 'bul' },
      h('li', {}, 'Tutto è salvato solo su questo dispositivo (IndexedDB) e funziona offline.'),
      h('li', {}, 'Quello che condividi viaggia cifrato AES-GCM: il relay vede solo blob opachi.'),
      h('li', {}, 'Nessun account, nessuna pubblicità, nessun tracciamento.'))));
  return wrap;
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
    v: { timer: !!preset.timer, mins: '30', kind: 'lista', pass: '', join: preset.join || '', joinPass: '', name: '', qty: '', list: vlist, premi: vpremi, date: preset.date || ymd(now()), time: '', amount: '', cat: EXPENSE_CATS[0].id, stars: '1', color: null, role: 'adulto', who: preset.who || '' } };
  const root = $('#sheet');
  if (reopen) { renderAdd(); return; }
  root.replaceChildren();
  const dim = h('div', { class: 'dim', onclick: () => closeAdd() });
  const win = h('div', { class: 'win', id: 'addSheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'addTitle' });
  root.append(dim, win);
  renderAdd();
  root.hidden = false;
  app.inert = true; $('#nav').inert = true;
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
    root.hidden = true; root.replaceChildren(); root.dataset.anim = 'closed'; app.inert = false; $('#nav').inert = false; delete document.documentElement.dataset.sheet; add = null;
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
  const tileMode = t === 'voce' && add.mode !== 'item';          // nuova lista / unisciti: nessuna tessera selezionata
  const types = h('div', { class: 'types', role: 'radiogroup', 'aria-label': 'Cosa vuoi aggiungere?' }, ADD_TYPES.map(ty =>
    h('button', { type: 'button', class: 'ty' + (ty.id === t && !tileMode ? ' on' : ''), role: 'radio', 'aria-checked': String(ty.id === t && !tileMode), 'data-type': ty.id,
      onclick: () => { add.type = ty.id; add.mode = 'item'; add.error = ''; renderAdd(); } }, h('span', { class: 'e', 'aria-hidden': 'true' }, ty.icon), ty.label)));
  const two = [];
  const mode = t === 'voce' ? add.mode : 'item';
  if (mode === 'newlist') {
    two.push(addField('Tipo', addSelect('newKind', 'kind', Object.entries(KINDS).map(([k, v]) => [k, v.icon + ' ' + v.label]))),
      addField('Passphrase (facoltativa)', addInput('newPass', 'pass', { type: 'password', autocomplete: 'new-password' })));
  } else if (mode === 'join') {
    if (pendingJoin) two.push(addField('Passphrase', addInput('joinPass', 'joinPass', { type: 'password', autocomplete: 'current-password' })));
  } else if (t === 'voce') {
    two.push(addField('Quantità', addInput('addQty', 'qty', { type: 'text', maxlength: '80', placeholder: '1 confezione' })),
      addField('Lista', addSelect('addList', 'list', listOpts(l => listKind(l) !== 'premi').map(l => [l.id, (KINDS[listKind(l)] || KINDS.lista).icon + ' ' + listLabel(l)]))));
  } else if (t === 'evento' || t === 'promemoria') {
    const tm = t === 'promemoria' && add.v.timer;
    two.push(tm ? addField('Minuti', addInput('addMins', 'mins', { type: 'number', min: '1', max: '240', inputmode: 'numeric' })) : addField('Giorno', addInput('addDate', 'date', { type: 'date' })),
      addField('Ora', addInput('addTime', 'time', { type: 'time' })));
  } else if (t === 'spesa') {
    two.push(addField('Importo €', addInput('addAmount', 'amount', { type: 'text', inputmode: 'decimal', placeholder: '0,00' })),
      addField('Categoria', addSelect('addCat', 'cat', EXPENSE_CATS.map(c => [c.id, c.id]))));
  } else if (t === 'missione') {
    two.push(addField('Stelline', addSelect('addStars', 'stars', [1, 2, 3, 4, 5].map(n => [String(n), '⭐'.repeat(n) + ' ' + n]))),
      addField('Lista Premi', addSelect('addPremi', 'premi', listOpts(l => listKind(l) === 'premi').map(l => [l.id, '⭐ ' + listLabel(l)]))));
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
      t === 'promemoria' ? h('button', { type: 'button', id: 'addTimer', class: 'tg' + (add.v.timer ? ' on' : ''), role: 'switch', 'aria-checked': String(!!add.v.timer),
        onclick: () => { add.v.timer = !add.v.timer; add.error = ''; renderAdd(); } }, h('span', { class: 'e', 'aria-hidden': 'true' }, '⏱️'), h('span', { id: 'addTimerTxt' }, add.v.timer ? timerBanner(add.v.mins) : 'Rendilo un timer (durata in minuti)')) : null,
      mode === 'newlist' ? h('p', { class: 'hint' }, 'Senza passphrase viene generata una chiave casuale a 256 bit.') : null,
      people,
      t === 'voce' ? h('div', { class: 'modes' }, [['item', 'Aggiungi una voce'], ['newlist', 'Crea una nuova lista'], ['join', 'Unisciti con link o chiave']].filter(([m]) => m !== mode).map(([m, label]) =>
        h('button', { type: 'button', class: 'linkbtn', id: 'mode-' + m, onclick: () => { add.mode = m; add.error = ''; notice = ''; renderAdd(); $('#addSheet input')?.focus({ preventScroll: true }); } }, label))) : null,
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
  closeAdd();
  render(); scheduleSync();
}

// ---- Render + nav ---------------------------------------------------------------------

const NAV = ['oggi', 'liste', 'calendario', 'spese', 'altro'];
function screenColor() {
  if (screen === 'liste') {
    const l = currentId && lists.get(currentId);
    return l && !isFamily(l) ? SCREEN_COLORS[listKind(l)] || SCREEN_COLORS.lista : SCREEN_COLORS.liste;
  }
  return SCREEN_COLORS[screen] || SCREEN_COLORS.altro;
}
function updateNav() {
  const idx = Math.max(0, NAV.indexOf(screen === 'routine' ? 'altro' : screen));
  document.querySelectorAll('#nav .nv').forEach((b, i) => { b.classList.toggle('on', i === idx); if (i === idx) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  document.documentElement.dataset.screen = screen;
  liquid?.go(idx, screenColor());
}

let lastKey = '';
const NO_RESTORE = new Set(['joinInput', 'joinPass']);
function render() {
  const key = screen + '|' + currentId;
  const focusId = document.activeElement?.id;
  const keep = new Map();
  if (key === lastKey) for (const el of app.querySelectorAll('input[id], select[id]')) if (!NO_RESTORE.has(el.id) && el.type !== 'checkbox') keep.set(el.id, el.value);
  const views = { oggi: renderOggi, liste: renderListe, calendario: renderCalendario, spese: renderSpese, routine: renderRoutine, altro: renderAltro };
  const view = (views[screen] || renderOggi)();
  if (key !== lastKey) view.classList.add('enter');          // cambio scheda/schermata: 450 ms (solo quando cambia)
  app.replaceChildren(view);
  const bars = [...app.querySelectorAll('.prog i[data-to]')];
  if (bars.length) requestAnimationFrame(() => requestAnimationFrame(() => { for (const b of bars) { b.style.width = b.dataset.to + '%'; progPrev.set(b.dataset.list, Number(b.dataset.to)); } }));
  popId = null;
  for (const [id, v] of keep) { const el = document.getElementById(id); if (el && el.value !== v && v !== '') el.value = v; }
  if (focusId && key === lastKey) { const el = document.getElementById(focusId); if (el && el.matches('input,select')) el.focus(); }
  lastKey = key;
  updateNav();
}

// ---- Avvio ---------------------------------------------------------------------

async function handleHash() {
  const m = /key=([A-Za-z0-9_.-]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  await joinFromInput(m[1], '');
}

async function init() {
  store = await openStore();
  let device = await store.getMeta('device');
  if (!device) { device = Array.from(randomBytes(4), b => b.toString(16).padStart(2, '0')).join(''); await store.setMeta('device', device); }
  clock = new Clock(device);
  const savedRelay = await store.getMeta('relay');
  if (typeof savedRelay === 'string') relayUrl = savedRelay;
  familyId = (await store.getMeta('familyId')) || null;
  demoLoaded = !!(await store.getMeta('demoLoaded'));
  for (const l of await store.listLists()) {
    lists.set(l.id, l);
    for (const r of Object.values(l.state)) for (const c of Object.values(r.f)) clock.observe(c.t);
  }
  $('#settingsForm').addEventListener('submit', async e => {
    if (e.submitter?.value !== 'save') return;
    const v = $('#relayInput').value.trim().replace(/\/+$/, '');
    relayUrl = v; await store.setMeta('relay', v); scheduleSync(50); render();
  });
  const navItems = [...document.querySelectorAll('#nav .nv')];
  navItems.forEach((b, i) => b.addEventListener('click', () => {
    const s = NAV[i];
    if (s === 'liste') go('liste', null);       // v4: «Liste» apre sempre la griglia
    else go(s);
  }));
  liquid = new Liquid($('#nav'), navItems);
  window.addEventListener('online', () => scheduleSync(100));
  window.addEventListener('offline', () => setStatus('offline'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSync(100); });
  window.addEventListener('hashchange', handleHash);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && add) closeAdd(); });
  setInterval(() => { if (!document.hidden) syncAll(); }, 15000);
  setInterval(() => {
    for (const el of document.querySelectorAll('[data-timer]')) {
      const r = family().routines.find(x => x.id === el.dataset.timer);
      if (r) el.textContent = timerLeft(r);
    }
  }, 1000);
  syncState = relayUrl ? 'ok' : 'local';
  render();
  await handleHash();
  if (relayUrl) scheduleSync(100);
  document.documentElement.dataset.ready = '1';
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(console.error);
init().catch(e => { console.error(e); app.textContent = 'Errore di avvio: ' + e.message; });
