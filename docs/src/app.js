// UI + orchestrazione. Nessun innerHTML con dati utente (solo textContent) -> niente XSS da liste condivise.
import { relay as defaultRelay } from '../config.js';
import {
  generateSecret, secretFromPassphrase, deriveKeys, randomBytes, b64uEncode, b64uDecode,
  encodeKeyToken, encodePassphraseToken, parseKeyToken, extractKeyToken, buildShareLink,
} from './crypto.js';
import { Clock, opAdd, opDone, opDelete, opTitle, newItemId, visibleItems, getTitle } from './merge.js';
import { openStore, newListRecord } from './store.js';
import { syncOnce, recordVersion } from './sync.js';

const $ = sel => document.querySelector(sel);
const app = $('#app');
const statusEl = $('#status');

let store;
let clock;
let relayUrl = defaultRelay;
const lists = new Map();      // id -> list record (in memoria, salvato su IndexedDB a ogni modifica)
const keyCache = new Map();   // id -> { key, roomId }
let currentId = null;
let shareOpen = false;
let notice = '';              // messaggio d'errore/info mostrato in home
let pendingJoin = null;       // { token, salt } in attesa di passphrase
let syncing = false;
let syncTimer = null;
let syncState = 'local';      // local | syncing | ok | offline | error

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of children) if (c != null) el.append(c);
  return el;
}

// ---- Persistenza ------------------------------------------------------------

// Scritture IndexedDB tracciate: data-saving = numero di scritture in corso (utile a test e a chi ricarica subito).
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
  const next = fn(lists.get(id));
  lists.set(id, next);
  track(store.putList(next)).catch(() => {});
  return next;
}

async function keysFor(list) {
  if (!keyCache.has(list.id)) keyCache.set(list.id, await deriveKeys(b64uDecode(list.secret)));
  return keyCache.get(list.id);
}

// ---- Sync --------------------------------------------------------------------

function setStatus(s) {
  syncState = s;
  const map = { local: ['Solo locale', ''], syncing: ['Sync…', ''], ok: ['Sincronizzato', 'ok'], offline: ['Offline', ''], error: ['Errore sync', 'err'] };
  const [txt, cls] = map[s];
  statusEl.textContent = txt;
  statusEl.className = 'pill ' + cls;
  statusEl.dataset.state = s;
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
      const before = JSON.stringify(visibleItems(lists.get(l.id).state)) + getTitle(lists.get(l.id).state) + String(!!l.syncChecked);
      try {
        await syncOnce({
          relay: relayUrl, roomId, key,
          getList: () => lists.get(l.id),
          commit: fn => commit(l.id, fn),
          observe: t => clock.observe(t),
        });
      } catch (e) { failed = e; continue; }
      commit(l.id, x => (x.syncChecked ? x : { ...x, syncChecked: true }));   // il relay ha risposto almeno una volta per questa lista
      const after = JSON.stringify(visibleItems(lists.get(l.id).state)) + getTitle(lists.get(l.id).state) + String(!!lists.get(l.id).syncChecked);
      if (before !== after) render();
    }
  } finally { syncing = false; }
  if (failed) setStatus(failed instanceof TypeError || failed.name === 'AbortError' ? 'offline' : 'error');
  else setStatus('ok');
}

// ---- Azioni --------------------------------------------------------------------

async function createList(title, passphrase) {
  let secret, kind = 'key', salt = null;
  if (passphrase) {
    const s = randomBytes(16);
    secret = await secretFromPassphrase(passphrase, s);
    kind = 'passphrase'; salt = b64uEncode(s);
  } else secret = generateSecret();
  const { roomId } = await deriveKeys(secret);
  const list = newListRecord({ id: roomId, secret: b64uEncode(secret), kind, salt, title });
  await persist(list);
  commit(list.id, l => {
    const r = opTitle(l.state, clock, title);
    return { ...l, state: r.state, dirty: { ...l.dirty, [r.record.id]: recordVersion(r.record) } };
  });
  openList(list.id);
  scheduleSync(100);
}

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
    if (!passphrase) { pendingJoin = { token: input, salt: p.salt }; notice = ''; return render(); }
    const secret = await secretFromPassphrase(passphrase, p.salt);
    return await joinWithSecret(secret, 'passphrase', b64uEncode(p.salt));
  } catch {
    // qualunque errore di formato (anche quelli del browser, in inglese) => messaggio unico in italiano
    notice = 'Chiave non valida';
    render();
  }
}

function openList(id) { currentId = id; shareOpen = false; render(); }

function mutate(fn) {
  const id = currentId;
  commit(id, l => {
    const r = fn(l);
    return { ...l, state: r.state, dirty: { ...l.dirty, [r.record.id]: recordVersion(r.record) } };
  });
  render();
  scheduleSync();
}

// ---- Rendering --------------------------------------------------------------------

function listLabel(l) { return getTitle(l.state) || l.title || 'Lista condivisa'; }

function renderHome() {
  const ls = [...lists.values()].sort((a, b) => a.created - b.created);
  const wrap = h('div');
  wrap.append(h('h2', {}, 'Le tue liste'));
  const ul = h('ul', { id: 'lists' });
  if (!ls.length) ul.append(h('li', { class: 'hint' }, 'Nessuna lista. Creane una o unisciti con un link.'));
  for (const l of ls) {
    ul.append(h('li', {}, h('button', { class: 'ghost listbtn', 'data-id': l.id, onclick: () => openList(l.id) }, listLabel(l))));
  }
  wrap.append(ul);

  const newForm = h('form', { id: 'newForm', class: 'card', onsubmit: e => {
    e.preventDefault();
    const title = $('#newTitle').value.trim() || 'Nuova lista';
    createList(title, $('#newPass').value);
  } },
    h('h2', {}, 'Nuova lista'),
    h('label', {}, 'Nome', h('input', { id: 'newTitle', type: 'text', maxlength: '80', autocomplete: 'off' })),
    h('label', {}, 'Passphrase (facoltativa)', h('input', { id: 'newPass', type: 'password', autocomplete: 'new-password' })),
    h('p', { class: 'hint' }, 'Senza passphrase viene generata una chiave casuale a 256 bit.'),
    h('button', { id: 'newList', type: 'submit' }, 'Crea lista'));
  wrap.append(newForm);

  const joinForm = h('form', { id: 'joinForm', class: 'card', onsubmit: e => {
    e.preventDefault();
    joinFromInput(pendingJoin ? pendingJoin.token : $('#joinInput').value, pendingJoin ? $('#joinPass').value : '');
  } },
    h('h2', {}, 'Unisciti a una lista'),
    h('label', {}, 'Link o chiave', h('input', { id: 'joinInput', type: 'text', autocomplete: 'off', value: pendingJoin ? pendingJoin.token : '' })));
  if (pendingJoin) joinForm.append(h('label', {}, 'Passphrase', h('input', { id: 'joinPass', type: 'password', autocomplete: 'current-password' })));
  joinForm.append(h('button', { id: 'joinBtn', type: 'submit' }, 'Unisciti'));
  if (notice) joinForm.append(h('p', { id: 'notice', class: 'err' }, notice));
  wrap.append(joinForm);
  return wrap;
}

function renderList(l) {
  const wrap = h('div');
  const items = visibleItems(l.state);
  wrap.append(h('div', { class: 'row' },
    h('button', { id: 'backBtn', class: 'ghost', onclick: () => { currentId = null; render(); } }, '← Liste'),
    h('h2', { id: 'listTitle' }, listLabel(l))));
  const ul = h('ul', { id: 'items' });
  for (const it of items) {
    const cb = h('input', { type: 'checkbox', 'aria-label': 'Fatto', onchange: e => mutate(x => opDone(x.state, clock, it.id, e.target.checked)) });
    cb.checked = it.done;
    ul.append(h('li', { class: 'item' + (it.done ? ' done' : ''), 'data-id': it.id },
      cb, h('span', {}, it.text),
      h('button', { class: 'danger del', 'aria-label': 'Elimina', onclick: () => mutate(x => opDelete(x.state, clock, it.id)) }, '✕')));
  }
  if (!items.length) ul.append(h('li', { class: 'hint' }, 'Lista vuota.'));
  // Lista aperta da un link/chiave, relay contattato, ma nessun dato e nessuna voce: chiave o passphrase probabilmente sbagliata.
  if (l.joined && l.syncChecked && relayUrl && !l.cursor && !getTitle(l.state) && !items.length) {
    wrap.append(h('p', { id: 'emptyHint', class: 'hint' }, l.kind === 'passphrase'
      ? 'Nessun dato trovato sul relay. Se ti sei unito con un link, controlla la passphrase (con una passphrase errata si apre una lista diversa e vuota).'
      : 'Nessun dato trovato sul relay per questa chiave. Controlla di aver incollato la chiave o il link completo: con una chiave sbagliata si apre una lista diversa e vuota.'));
  }
  wrap.append(ul);
  wrap.append(h('form', { id: 'addForm', class: 'row', onsubmit: e => {
    e.preventDefault();
    const inp = $('#addInput');
    const text = inp.value.trim();
    if (!text) return;
    mutate(x => opAdd(x.state, clock, newItemId(), text));
    $('#addInput').focus();
  } }, h('input', { id: 'addInput', type: 'text', maxlength: '500', autocomplete: 'off', placeholder: 'Aggiungi voce…' }), h('button', { id: 'addBtn', type: 'submit' }, 'Aggiungi')));

  wrap.append(h('div', { class: 'row card' },
    h('button', { id: 'shareBtn', class: 'ghost', onclick: () => { shareOpen = !shareOpen; render(); } }, 'Condividi'),
    h('button', { id: 'deleteListBtn', class: 'danger', onclick: async () => {
      if (!confirm('Eliminare la lista da questo dispositivo? Le altre copie e il relay restano.')) return;
      await store.deleteList(l.id); lists.delete(l.id); keyCache.delete(l.id); currentId = null; render();
    } }, 'Rimuovi da questo dispositivo')));
  if (shareOpen) {
    const token = l.kind === 'passphrase' ? encodePassphraseToken(b64uDecode(l.salt)) : encodeKeyToken(b64uDecode(l.secret));
    const link = buildShareLink(location.origin + location.pathname, token);
    wrap.append(h('div', { id: 'sharePanel', class: 'card' },
      h('p', {}, l.kind === 'passphrase'
        ? 'Passphrase: invia il link e comunica la passphrase a parte. Il link contiene solo il salt.'
        : 'Chi ha questo link legge e modifica la lista. La chiave sta dopo il # e non viene mai inviata al server.'),
      h('div', { id: 'shareLink', class: 'linkbox' }, link),
      h('div', { class: 'row' }, h('button', { id: 'copyBtn', onclick: async () => { try { await navigator.clipboard.writeText(link); } catch {} } }, 'Copia link')),
      h('p', { class: 'hint' }, 'Oppure condividi solo la chiave: '), h('div', { id: 'shareKey', class: 'linkbox' }, token)));
  }
  return wrap;
}

function render() {
  const focusId = document.activeElement?.id;
  const keep = focusId === 'addInput' ? $('#addInput').value : null;
  app.replaceChildren(currentId && lists.has(currentId) ? renderList(lists.get(currentId)) : renderHome());
  if (keep != null) { const i = $('#addInput'); i.value = keep; i.focus(); }
  if (!currentId && pendingJoin) $('#joinPass')?.focus();
}

// ---- Avvio ---------------------------------------------------------------------

async function handleHash() {
  const m = /key=([A-Za-z0-9_.-]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);   // la chiave sparisce dalla barra indirizzi/cronologia
  await joinFromInput(m[1], '');
}

async function init() {
  store = await openStore();
  let device = await store.getMeta('device');
  if (!device) { device = Array.from(randomBytes(4), b => b.toString(16).padStart(2, '0')).join(''); await store.setMeta('device', device); }
  clock = new Clock(device);
  const savedRelay = await store.getMeta('relay');
  if (typeof savedRelay === 'string') relayUrl = savedRelay;
  for (const l of await store.listLists()) {
    lists.set(l.id, l);
    for (const r of Object.values(l.state)) for (const c of Object.values(r.f)) clock.observe(c.t);
  }
  $('#settingsBtn').addEventListener('click', () => { $('#relayInput').value = relayUrl; $('#settings').showModal(); });
  $('#settingsForm').addEventListener('submit', async e => {
    if (e.submitter?.value !== 'save') return;
    const v = $('#relayInput').value.trim().replace(/\/+$/, '');
    relayUrl = v; await store.setMeta('relay', v); scheduleSync(50);
  });
  window.addEventListener('online', () => scheduleSync(100));
  window.addEventListener('offline', () => setStatus('offline'));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSync(100); });
  window.addEventListener('hashchange', handleHash);
  setInterval(() => { if (!document.hidden) syncAll(); }, 15000);
  setStatus(relayUrl ? 'ok' : 'local');
  render();
  await handleHash();
  if (relayUrl) scheduleSync(100);
  document.documentElement.dataset.ready = '1';
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(console.error);
init().catch(e => { console.error(e); app.textContent = 'Errore di avvio: ' + e.message; });
