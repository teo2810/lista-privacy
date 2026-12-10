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
import { Liquid } from './liquid.js';
import {
  SCREEN_COLORS, KINDS, FAMILY_KIND, PALETTE, EXPENSE_CATS, catColor, personColor, initial,
  ymd, hhmm, parseYmd, addDays, daysBetween, cap, longDate, shortDay, relDays, monthGrid, MONTHS, WEEKDAYS,
  formatEuro, parseEuro, checkAmount, whoShown, uniqueParts, familyView, premiView, monthExpenses, routineDone, nextEvent, demoData,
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
let currentId = null;         // lista aperta in "Liste" (null = scheda Nuova)
let shareOpen = false;
let notice = '';
let pendingJoin = null;       // { token, salt } in attesa di passphrase
let newKind = 'lista';
let premiKid = null;
let premiEdit = false;
let calMonth = null;          // { y, m }
let calSel = null;            // 'YYYY-MM-DD'
let calWho = '';
let formOpen = '';
let formError = '';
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
  openList(roomId);
  scheduleSync(100);
}

async function joinFromInput(input, passphrase) {
  try {
    const p = parseKeyToken(extractKeyToken(input));
    if (p.type === 'key') return await joinWithSecret(p.secret, 'key', null);
    if (!passphrase) { pendingJoin = { token: input, salt: p.salt }; notice = ''; go('liste', null); return; }
    const secret = await secretFromPassphrase(passphrase, p.salt);
    return await joinWithSecret(secret, 'passphrase', b64uEncode(p.salt));
  } catch {
    notice = 'Chiave non valida';
    go('liste', null);
  }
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

const avatar = (name, members, cls = 'a22') => { const c = personColor(name, members); return h('div', { class: cls, style: { background: c.bg, color: c.fg }, title: name }, initial(name)); };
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
function openForm(key, label) {
  return h('button', { id: key + 'Open', class: 'addopen', onclick: () => { formOpen = formOpen === key ? '' : key; formError = ''; render(); } },
    icon(formOpen === key ? 'x' : 'plus', { size: 18, width: 2.6 }), formOpen === key ? 'Chiudi' : label);
}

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
    hfam.append(h('button', { class: 'hf', onclick: () => { calWho = m.name; go('calendario'); } },
      h('div', { class: 'hav', style: { background: c.bg, color: c.fg } }, initial(m.name), b ? h('i', {}, String(b)) : null), h('span', {}, m.name)));
  }
  hfam.append(h('button', { class: 'hf', id: 'addMemberHome', onclick: () => { formOpen = 'member'; go('altro'); } }, h('div', { class: 'hav add' }, '+'), h('span', {}, 'Aggiungi')));
  hero.append(hfam);
  wrap.append(hero);

  if (!ul.length && !familyRoom()) {
    wrap.append(h('section', { class: 'card start' },
      h('h2', {}, 'Benvenuti!'),
      h('p', {}, 'Tutto resta su questo dispositivo, cifrato quando lo condividi. Crea la prima lista oppure prova l\'app con una famiglia di esempio.'),
      h('div', { class: 'btnrow' },
        h('button', { id: 'startNew', onclick: () => go('liste', null) }, 'Crea una lista'),
        h('button', { id: 'demoBtnHome', class: 'soft', onclick: () => loadDemo() }, 'Prova con dati demo'))));
  }

  const grid = h('div', { class: 'grid' });
  const listsCard = h('section', { class: 'card' },
    h('button', { class: 'ct', onclick: () => go('liste', ul[0]?.id ?? null) }, h('span', { class: 'ic', style: { background: '#E3F3EB' } }, icon('list', { size: 17, color: '#1E8A63' })), 'Liste'));
  const lul = h('ul', { id: 'lists', class: 'rows' });
  if (!ul.length) lul.append(h('li', { class: 'hint' }, 'Nessuna lista.'));
  for (const l of ul.slice(0, 5)) {
    const k = listKind(l);
    lul.append(h('li', {}, h('button', { class: 'li listbtn', 'data-id': l.id, onclick: () => openList(l.id) },
      dot((KINDS[k] || KINDS.lista).dot), h('span', { class: 'lt' }, listLabel(l)),
      h('span', { class: 'c' }, k === 'premi' ? [starIcon(12), listSummary(l)] : listSummary(l)))));
  }
  listsCard.append(lul);
  grid.append(listsCard);

  const upcoming = fam.events.filter(e => e.date >= today && (e.date > today || (e.time || '23:59') >= hhmm(t))).slice(0, 2);
  grid.append(h('button', { class: 'card cardbtn', id: 'cardCal', onclick: () => go('calendario') },
    h('span', { class: 'ct' }, h('span', { class: 'ic', style: { background: '#E6EEF9' } }, icon('cal', { size: 17, color: '#3A6BA8' })), 'Calendario'),
    upcoming.length ? upcoming.map(e => h('span', { class: 'ev' }, h('span', { class: 'tm num' }, e.date === today ? (e.time || 'Oggi') : shortDay(e.date)),
      h('span', {}, h('span', { class: 'tx' }, e.text), h('span', { class: 'wh' }, e.date === today ? (whoShown(e) || (e.who ? 'oggi' : 'Famiglia')) : relDays(daysBetween(today, e.date))))))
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

function renderListe() {
  const ul = userLists();
  if (currentId && (!lists.has(currentId) || isFamily(lists.get(currentId)))) currentId = null;
  const wrap = h('div', { class: 'screen s-liste' });
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  for (const l of ul) {
    const k = listKind(l);
    const sel = l.id === currentId;
    const open = visibleItems(l.state).filter(i => !i.done).length;
    tabs.append(h('button', { class: 'tab' + (sel ? ' on' : ''), role: 'tab', 'aria-selected': String(sel), 'data-id': l.id, 'data-kind': k, onclick: () => openList(l.id) },
      k === 'premi' && sel ? starIcon(16) : null, h('span', { class: 'tl' }, listLabel(l)), k === 'premi' ? (sel ? null : h('span', { class: 'k' }, '⭐')) : h('span', { class: 'k' }, String(open))));
  }
  // «+ Nuova» (48 px) nell'intestazione, accanto al badge: sempre visibile e non toglie spazio alle schede,
  // che vanno a capo a tutta larghezza (niente scorrimento orizzontale, niente schede tagliate)
  const newBtn = h('button', { id: 'tab-new', class: 'newbtn' + (currentId ? '' : ' on'), 'aria-label': 'Nuova lista', title: 'Nuova lista', 'aria-pressed': String(!currentId), onclick: () => go('liste', null) }, icon('plus', { size: 24, width: 3 }));
  wrap.append(topBar({ back: { id: 'backBtn', fn: () => go('oggi') }, title: 'Le mie ', bold: 'liste',
    sub: ul.length + (ul.length === 1 ? ' lista' : ' liste') + ' · condivise con la famiglia', pill: statusPill(), extra: newBtn }));
  wrap.append(h('div', { class: 'tabrow' }, tabs));
  if (currentId) {
    const l = lists.get(currentId);
    wrap.append(listKind(l) === 'premi' ? renderPremi(l) : renderList(l));
  } else wrap.append(renderNew());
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
      h('i', { style: { width: (items.length ? Math.round((done / items.length) * 100) : 0) + '%' } }))));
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
  h('button', { id: 'addBtn', class: 'addb', type: 'submit', 'aria-label': 'Aggiungi' }, icon('plus', { size: 22, width: 2.8, color: '#6B3320' })));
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
        h('button', { class: 'kcb' + (m.done ? ' on' : ''), 'aria-pressed': String(m.done), 'aria-label': 'Fatto: ' + m.text, onclick: () => mutate(x => opDone(x.state, clock, m.id, !m.done)) },
          m.done ? icon('check', { size: 20, width: 3.2, color: '#1F5A3A' }) : null))));
  });
  if (!missions.length) ul.append(h('li', { class: 'hint' }, kid ? 'Nessuna missione per ' + kid.name + '.' : 'Nessuna missione.'));
  wrap.append(ul);
  if (kid) wrap.append(addRow('Nuova missione per ' + kid.name + '…', text => mutate(x => opSet(x.state, clock, nextId(), { text, who: kid.name, stars: 1, icon: '⭐', done: false, del: false }))));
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

function renderNew() {
  const wrap = h('div', { class: 'newwrap' });
  const chips = h('div', { class: 'kchips', role: 'radiogroup', 'aria-label': 'Tipo di lista' });
  for (const [k, v] of Object.entries(KINDS)) {
    chips.append(h('button', { type: 'button', class: 'kchip k-' + k + (newKind === k ? ' on' : ''), role: 'radio', 'aria-checked': String(newKind === k), 'data-kind': k, onclick: () => { newKind = k; render(); } }, v.label));
  }
  wrap.append(h('form', { id: 'newForm', class: 'card formcard', onsubmit: e => {
    e.preventDefault();
    const title = $('#newTitle').value.trim() || (newKind === 'lista' ? 'Nuova lista' : KINDS[newKind].label);
    createList(title, $('#newPass').value, newKind);
  } },
    h('h2', {}, 'Nuova lista'), chips,
    field('Nome', h('input', { id: 'newTitle', type: 'text', maxlength: '80', autocomplete: 'off', placeholder: KINDS[newKind].label })),
    field('Passphrase (facoltativa)', h('input', { id: 'newPass', type: 'password', autocomplete: 'new-password' })),
    h('p', { class: 'hint' }, 'Senza passphrase viene generata una chiave casuale a 256 bit.'),
    h('button', { id: 'newList', type: 'submit' }, 'Crea lista')));

  const joinForm = h('form', { id: 'joinForm', class: 'card formcard', onsubmit: e => {
    e.preventDefault();
    joinFromInput(pendingJoin ? pendingJoin.token : $('#joinInput').value, pendingJoin ? $('#joinPass').value : '');
  } },
    h('h2', {}, 'Unisciti a una lista'),
    field('Link o chiave', h('input', { id: 'joinInput', type: 'text', autocomplete: 'off', value: pendingJoin ? pendingJoin.token : '' })));
  if (pendingJoin) joinForm.append(field('Passphrase', h('input', { id: 'joinPass', type: 'password', autocomplete: 'current-password' })));
  joinForm.append(h('button', { id: 'joinBtn', type: 'submit' }, 'Unisciti'));
  if (notice) joinForm.append(h('p', { id: 'notice', class: 'err' }, notice));
  wrap.append(joinForm);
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
  wrap.append(topBar({ title: 'Calendario', sub: 'Eventi e promemoria della famiglia', pill: statusPill() }));
  const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filtra per persona' });
  chips.append(h('button', { class: 'chip' + (calWho ? '' : ' on'), 'aria-pressed': String(!calWho), onclick: () => { calWho = ''; render(); } }, 'Tutti'));
  for (const m of fam.members) chips.append(h('button', { class: 'chip' + (calWho === m.name ? ' on' : ''), 'aria-pressed': String(calWho === m.name), 'data-who': m.name, onclick: () => { calWho = m.name; render(); } }, dot(PALETTE[m.color % PALETTE.length].dot), m.name));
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
  const later = evs.filter(e => e.date > calSel).slice(0, 4);
  if (later.length) {
    ag.append(h('div', { class: 'agd mt' }, 'PROSSIMI'));
    for (const e of later) ag.append(agendaItem(e, fam.members, false, today));
  }
  wrap.append(ag);

  wrap.append(openForm('event', 'Nuovo evento'));
  if (formOpen === 'event') {
    wrap.append(h('form', { id: 'eventForm', class: 'card formcard', onsubmit: e => {
      e.preventDefault();
      const text = $('#evTitle').value.trim(); const date = $('#evDate').value;
      if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { formError = 'Inserisci titolo e data.'; render(); return; }
      formOpen = ''; formError = ''; calSel = date;
      famMutate(setRec('e_' + nextId(), { text, date, time: $('#evTime').value || '', who: $('#evWho').value, note: $('#evNote').value.trim() }));
    } },
      field('Titolo', h('input', { id: 'evTitle', type: 'text', maxlength: '120', autocomplete: 'off' })),
      h('div', { class: 'two' }, field('Data', h('input', { id: 'evDate', type: 'date', value: calSel })), field('Ora', h('input', { id: 'evTime', type: 'time' }))),
      field('Persona', h('select', { id: 'evWho' }, whoOptions(fam.members, calWho, 'Tutta la famiglia'))),
      field('Nota', h('input', { id: 'evNote', type: 'text', maxlength: '120', autocomplete: 'off' })),
      formError ? h('p', { class: 'err' }, formError) : null,
      h('button', { id: 'evSave', type: 'submit' }, 'Salva evento')));
  }
  return wrap;
}

function agendaItem(e, members, canDelete, today) {
  const c = personColor(e.who, members);
  // persona e nota mostrate una volta sola: «Tutta la famiglia» se non c'è persona, niente persona se è già nel titolo
  const detail = uniqueParts([whoShown(e) || (e.who ? '' : 'Tutta la famiglia'), e.note]).join(' · ');
  return h('div', { class: 'agi', style: { '--c': c.dot }, 'data-id': e.id },
    h('div', { class: 'h num' }, today ? shortDay(e.date) : (e.time || 'Tutto il giorno')),
    h('div', { class: 'agt' }, h('div', { class: 'n' }, e.text), detail ? h('div', { class: 's' }, detail) : null),
    today ? h('div', { class: 'tag', style: { background: c.bg, color: c.fg } }, relDays(daysBetween(today, e.date)))
      : e.who ? avatar(e.who, members) : null,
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
  wrap.append(openForm('expense', 'Nuova spesa'));
  if (formOpen === 'expense') {
    wrap.append(h('form', { id: 'expenseForm', class: 'card formcard', onsubmit: e => {
      e.preventDefault();
      const text = $('#exText').value.trim(); const amount = parseEuro($('#exAmount').value);
      const bad = !text ? 'Inserisci descrizione e importo (es. 12,50).' : checkAmount(amount);
      if (bad) { formError = bad; render(); return; }
      formOpen = ''; formError = '';
      famMutate(setRec('x_' + nextId(), { text, amount, cat: $('#exCat').value, who: $('#exWho').value, date: ymd(now()) }));
    } },
      field('Descrizione', h('input', { id: 'exText', type: 'text', maxlength: '120', autocomplete: 'off' })),
      h('div', { class: 'two' }, field('Importo €', h('input', { id: 'exAmount', type: 'text', inputmode: 'decimal', autocomplete: 'off', placeholder: '0,00' })),
        field('Categoria', h('select', { id: 'exCat' }, EXPENSE_CATS.map(c => h('option', { value: c.id }, c.id))))),
      field('Chi ha pagato', h('select', { id: 'exWho' }, whoOptions(fam.members))),
      formError ? h('p', { id: 'formError', class: 'err', role: 'alert' }, formError) : null,
      h('button', { id: 'exSave', type: 'submit' }, 'Salva spesa')));
  }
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
        h('div', { class: 'q' }, [r.time, r.who, r.kind === 'timer' ? 'timer ' + r.mins + ' min' : (done ? 'Fatto oggi!' : r.note || 'promemoria')].filter(Boolean).join(' · '),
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
  wrap.append(openForm('routine', 'Nuova routine'));
  if (formOpen === 'routine') {
    wrap.append(h('form', { id: 'routineForm', class: 'card formcard', onsubmit: e => {
      e.preventDefault();
      const text = $('#rtText').value.trim(); if (!text) { formError = 'Inserisci un nome.'; render(); return; }
      const kind = $('#rtKind').value;
      formOpen = ''; formError = '';
      famMutate(setRec('r_' + nextId(), { text, time: $('#rtTime').value || '', who: $('#rtWho').value, kind, mins: kind === 'timer' ? Number($('#rtMins').value) || 30 : 0, icon: kind === 'timer' ? '⏱️' : '🔔' }));
    } },
      field('Nome', h('input', { id: 'rtText', type: 'text', maxlength: '120', autocomplete: 'off' })),
      h('div', { class: 'two' }, field('Ora', h('input', { id: 'rtTime', type: 'time' })),
        field('Tipo', h('select', { id: 'rtKind' }, h('option', { value: 'promemoria' }, 'Promemoria'), h('option', { value: 'timer' }, 'Timer')))),
      h('div', { class: 'two' }, field('Persona', h('select', { id: 'rtWho' }, whoOptions(fam.members))), field('Minuti (timer)', h('input', { id: 'rtMins', type: 'number', min: '1', max: '240', value: '30' }))),
      formError ? h('p', { class: 'err' }, formError) : null,
      h('button', { id: 'rtSave', type: 'submit' }, 'Salva routine')));
  }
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
    ml.append(h('li', { class: 'mrow' }, h('div', { class: 'a22 big', style: { background: c.bg, color: c.fg } }, initial(m.name)),
      h('span', { class: 'nm' }, m.name), h('span', { class: 'small' }, m.kind === 'bambino' ? 'bambino' : 'adulto'),
      h('button', { class: 'del', 'aria-label': 'Rimuovi ' + m.name, onclick: () => famMutate(setRec(m.id, { del: true })) }, icon('x', { size: 16, width: 2.4 }))));
  }
  if (!fam.members.length) ml.append(h('li', { class: 'hint' }, 'Nessun membro: aggiungi le persone di casa (solo nomi o soprannomi).'));
  mem.append(ml);
  mem.append(openForm('member', 'Aggiungi persona'));
  if (formOpen === 'member') {
    mem.append(h('form', { id: 'memberForm', class: 'inform', onsubmit: e => {
      e.preventDefault(); const n = $('#memberName').value.trim(); if (!n) return;
      formOpen = '';
      const used = new Set(fam.members.map(m => m.color));
      const color = [...PALETTE.keys()].find(i => !used.has(i)) ?? fam.members.length % PALETTE.length;
      famMutate(setRec('m_' + nextId(), { text: n, color, kind: $('#memberKind').value }));
    } }, h('div', { class: 'two' }, field('Nome', h('input', { id: 'memberName', type: 'text', maxlength: '40', autocomplete: 'off' })),
      field('Ruolo', h('select', { id: 'memberKind' }, h('option', { value: 'adulto' }, 'Adulto'), h('option', { value: 'bambino' }, 'Bambino')))),
    h('button', { id: 'memberSave', type: 'submit' }, 'Aggiungi')));
  }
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

// ---- Render + nav ---------------------------------------------------------------------

const NAV = ['oggi', 'liste', 'calendario', 'spese', 'altro'];
function screenColor() {
  if (screen === 'liste') {
    const l = currentId && lists.get(currentId);
    return l && !isFamily(l) ? SCREEN_COLORS[listKind(l)] || SCREEN_COLORS.lista : SCREEN_COLORS.lista;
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
  app.replaceChildren((views[screen] || renderOggi)());
  for (const [id, v] of keep) { const el = document.getElementById(id); if (el && el.value !== v && v !== '') el.value = v; }
  if (focusId && key === lastKey) { const el = document.getElementById(focusId); if (el && el.matches('input,select')) el.focus(); }
  if (screen === 'liste' && !currentId && pendingJoin) $('#joinPass')?.focus();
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
    if (s === 'liste') go('liste', currentId && lists.has(currentId) ? currentId : (userLists()[0]?.id ?? null));
    else go(s);
  }));
  liquid = new Liquid($('#nav'), navItems);
  window.addEventListener('online', () => scheduleSync(100));
  window.addEventListener('offline', () => setStatus('offline'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSync(100); });
  window.addEventListener('hashchange', handleHash);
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
