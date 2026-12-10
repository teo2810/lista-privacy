// Merge deterministico: LWW per campo con orologio ibrido (HLC) + tombstone.
// Commutativo, associativo, idempotente => convergenza indipendente dall'ordine dei delta.
//
// Stato:  { [id]: { id, f: { text:{v,t}, done:{v,t}, del:{v,t}, ... } } }
// Record sul filo = un item (stesso formato). Id riservato '_meta' per il titolo della lista.

export const META_ID = '_meta';

/** Timestamp: 'wall(15 cifre)-counter(4 hex)-device(8 hex)': l'ordine lessicografico e' totale. */
export function formatTs(wall, counter, device) {
  return String(wall).padStart(15, '0') + '-' + counter.toString(16).padStart(4, '0') + '-' + device;
}

function parseTs(t) {
  const [w, c] = t.split('-');
  return { wall: Number(w), counter: parseInt(c, 16) };
}

export class Clock {
  constructor(device, now = () => Date.now()) {
    this.device = device;
    this.now = now;
    this.wall = 0;
    this.counter = 0;
  }
  tick() {
    const n = this.now();
    if (n > this.wall) { this.wall = n; this.counter = 0; } else { this.counter++; }
    return formatTs(this.wall, this.counter, this.device);
  }
  observe(t) {
    const { wall, counter } = parseTs(t);
    if (wall > this.wall || (wall === this.wall && counter > this.counter)) { this.wall = wall; this.counter = counter; }
  }
}

function mergeRecord(a, b) {
  if (!a) return b;
  const f = { ...a.f };
  for (const [k, cell] of Object.entries(b.f)) {
    if (!f[k] || cell.t > f[k].t) f[k] = cell;
  }
  return { id: a.id, f };
}

export function sanitizeRecord(r) {
  if (!r || typeof r.id !== 'string' || !r.id || r.id.length > 64 || typeof r.f !== 'object' || !r.f) return null;
  const f = {};
  for (const [k, cell] of Object.entries(r.f)) {
    if (!['text', 'done', 'del', 'title'].includes(k) || !cell || typeof cell.t !== 'string' || !/^\d{15}-[0-9a-f]{4}-[0-9a-f]{8}$/.test(cell.t)) continue;
    let v = cell.v;
    if (k === 'text' || k === 'title') v = typeof v === 'string' ? v.slice(0, 500) : '';
    else v = v === true;
    f[k] = { v, t: cell.t };
  }
  return Object.keys(f).length ? { id: r.id, f } : null;
}

/** Applica record (gia' sanificati o no) a uno stato. Ritorna un NUOVO stato. */
export function applyRecords(state, records) {
  const out = { ...state };
  for (const raw of records) {
    const r = sanitizeRecord(raw);
    if (r) out[r.id] = mergeRecord(out[r.id], r);
  }
  return out;
}

export function mergeStates(a, b) {
  return applyRecords(a, Object.values(b));
}

// ---- Operazioni locali: ritornano il record da propagare ---------------------

export function opSet(state, clock, id, fields) {
  const f = {};
  for (const [k, v] of Object.entries(fields)) f[k] = { v, t: clock.tick() };
  const rec = { id, f };
  return { state: applyRecords(state, [rec]), record: rec };
}

export function opAdd(state, clock, id, text) {
  return opSet(state, clock, id, { text, done: false, del: false });
}
export const opText = (s, c, id, text) => opSet(s, c, id, { text });
export const opDone = (s, c, id, done) => opSet(s, c, id, { done });
export const opDelete = (s, c, id) => opSet(s, c, id, { del: true });
export const opTitle = (s, c, title) => opSet(s, c, META_ID, { title });

// ---- Viste -----------------------------------------------------------------

export function getTitle(state) {
  return state[META_ID]?.f.title?.v || '';
}

/** Item visibili, ordinati per creazione (primo timestamp di 'text' non e' tracciato: usa id con prefisso tempo). */
export function visibleItems(state) {
  return Object.values(state)
    .filter(r => r.id !== META_ID && r.f.text && !r.f.del?.v)
    .map(r => ({ id: r.id, text: r.f.text.v, done: r.f.done?.v === true }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Id item: tempo (ordine di creazione) + casuale, ordinabile. */
export function newItemId(now = Date.now(), rnd = crypto.getRandomValues(new Uint8Array(4))) {
  return now.toString(36).padStart(9, '0') + Array.from(rnd, b => b.toString(16).padStart(2, '0')).join('');
}

/** Stato completo come lista di record (per snapshot/compattazione). */
export function allRecords(state) {
  return Object.values(state);
}
