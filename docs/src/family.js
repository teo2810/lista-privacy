// Logica "famiglia" pura (niente DOM): palette, date, importi, statistiche, dati demo. Testabile in Node.
import { fv, recordsByPrefix, visibleItems, getField } from './merge.js';

// Colore dominante di ogni schermata (indicatore liquido della nav).
export const SCREEN_COLORS = {
  oggi: '#FFD3C2',      // pesca
  liste: '#C9EFE0',     // menta
  calendario: '#E4DDF8',// lilla
  routine: '#F8D4E4',   // rosa
  spese: '#E3EFC4',     // lime
};
// v5: 5 voci dirette, nessun «Altro». Impostazioni non è una voce della barra (si apre dall'ingranaggio).
export const NAV_SCREENS = ['oggi', 'liste', 'calendario', 'routine', 'spese'];

export const KINDS = {
  spesa: { label: 'Spesa', dot: '#1E9A6E', unit: 'presi', icon: 'basket', tile: '#D3F1E3', open: 'da prendere' },
  compiti: { label: 'Compiti', dot: '#E0A33A', unit: 'fatti', icon: 'book', tile: '#DCEAFB', open: 'da fare' },
  premi: { label: 'Premi', dot: '#F2B63D', unit: 'fatte', icon: 'star', tile: '#FFEFB8', open: 'da fare' },
  todo: { label: 'To-do', dot: '#5B8FC7', unit: 'fatti', icon: 'checkSquare', tile: '#E6DEF8', open: 'da fare' },
  regali: { label: 'Regali', dot: '#D9668F', unit: 'presi', icon: 'gift', tile: '#FADCE8', open: 'idee' },
  gita: { label: 'Gita', dot: '#E89A78', unit: 'pronte', icon: 'umbrella', tile: '#FFE0CF', open: 'da portare' },
  lista: { label: 'Lista', dot: '#3FA3C2', unit: 'fatte', icon: 'note', tile: '#D3EDF7', open: 'da fare' },
};
export const FAMILY_KIND = 'famiglia';

// v4: colore persona evidente. ring = anello/bordo/fascia; bg/fg = avatar (testo >= 4,5:1); tint/bd = sfondo e bordo eventi.
export const PALETTE = [
  { dot: '#E89A78', ring: '#E89A78', bg: '#F6D9CC', fg: '#8A3F24', tint: '#FDEBE3', bd: '#F2C6B2' },   // pesca (Mamma)
  { dot: '#7FA9DC', ring: '#7FA9DC', bg: '#CFE0F2', fg: '#2B5585', tint: '#E6F0FB', bd: '#BDD3EF' },   // azzurro (Papà)
  { dot: '#E0B53A', ring: '#E0B53A', bg: '#F7E8B8', fg: '#6B5008', tint: '#FDF3D6', bd: '#EFD98F' },   // giallo (Lia)
  { dot: '#7FC496', ring: '#7FC496', bg: '#D4EBD8', fg: '#2B6A41', tint: '#E3F5E9', bd: '#B5E0C3' },   // verde (Nico)
  { dot: '#8A6FD1', ring: '#8A6FD1', bg: '#E4DDF8', fg: '#4A3C86', tint: '#EFEAFB', bd: '#CFC3F0' },
  { dot: '#D9668F', ring: '#D9668F', bg: '#F8DCE6', fg: '#8A2E50', tint: '#FCEAF0', bd: '#F0C2D3' },
  { dot: '#3FA3C2', ring: '#3FA3C2', bg: '#D3EDF7', fg: '#1F5E73', tint: '#E6F5FA', bd: '#B5DEEC' },
  { dot: '#1E9A6E', ring: '#1E9A6E', bg: '#C9EFE0', fg: '#13664A', tint: '#E3F6EE', bd: '#A9E0CA' },
];
export const FAMILY_COLOR = { dot: '#1E9A6E', ring: '#1E9A6E', bg: '#E3F3EB', fg: '#13664A', tint: '#E3F6EE', bd: '#A9E0CA' };

export const EXPENSE_CATS = [
  { id: 'Alimentari', color: '#1E9A6E' },
  { id: 'Casa', color: '#E0A33A' },
  { id: 'Bambini', color: '#8A6FD1' },
  { id: 'Salute', color: '#D9668F' },
  { id: 'Altro', color: '#5B8FC7' },
];
export const catColor = id => (EXPENSE_CATS.find(c => c.id === id) || EXPENSE_CATS[EXPENSE_CATS.length - 1]).color;

export function hashIndex(s, n) { let x = 0; for (const ch of String(s)) x = (x * 31 + ch.codePointAt(0)) >>> 0; return x % n; }

/** Colori di una persona: dal membro della famiglia con quel nome, altrimenti da un hash del nome. */
export function personColor(name, members = []) {
  if (!name) return FAMILY_COLOR;
  const m = members.find(x => x.name === name);
  return PALETTE[m ? m.color % PALETTE.length : hashIndex(name, PALETTE.length)];
}
export const initial = name => (String(name || '?').trim()[0] || '?').toUpperCase();

// ---- Date ---------------------------------------------------------------
export const WEEKDAYS = ['domenica', 'lunedì', 'martedì', 'mercoledì', 'giovedì', 'venerdì', 'sabato'];
export const WD_SHORT = ['Dom', 'Lun', 'Mar', 'Mer', 'Gio', 'Ven', 'Sab'];
export const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
const p2 = n => String(n).padStart(2, '0');
export const ymd = d => d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
export const hhmm = d => p2(d.getHours()) + ':' + p2(d.getMinutes());
export function parseYmd(s) { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1); }
export function addDays(d, n) { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; }
export function daysBetween(a, b) { return Math.round((parseYmd(b) - parseYmd(a)) / 86400000); }
export const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
export const longDate = d => (WEEKDAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()]).toUpperCase();
export const shortDay = s => { const d = parseYmd(s); return WD_SHORT[d.getDay()] + ' ' + d.getDate(); };
export function relDays(n) { return n === 0 ? 'oggi' : n === 1 ? 'domani' : n < 0 ? (n === -1 ? 'ieri' : (-n) + ' giorni fa') : 'tra ' + n + ' giorni'; }

// ---- Testi senza ripetizioni --------------------------------------------------
const norm = s => String(s || '').trim().toLocaleLowerCase('it');
/** true se il nome compare nel testo come parola intera (es. «Lia» in «Compleanno di Lia»). */
export function mentions(text, name) {
  const n = norm(name); if (!n) return false;
  const esc = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(^|[^\\p{L}\\p{N}])' + esc + '($|[^\\p{L}\\p{N}])', 'u').test(norm(text));
}
/** Persona da mostrare accanto a un evento: vuota se è già nel titolo («Compleanno di Lia»). */
export const whoShown = (e) => (e.who && !mentions(e.text, e.who) ? e.who : '');
/** Unisce i pezzi di una riga di dettaglio scartando vuoti e doppioni (senza distinguere maiuscole). */
export function uniqueParts(parts) {
  const seen = new Set(); const out = [];
  for (const p of parts) { const k = norm(p); if (!k || seen.has(k)) continue; seen.add(k); out.push(String(p).trim()); }
  return out;
}

/** Griglia del mese (settimane da lunedì): [{ date:'YYYY-MM-DD', day, out }]. */
export function monthGrid(year, month) {
  const first = new Date(year, month, 1);
  const start = addDays(first, -((first.getDay() + 6) % 7));
  const last = new Date(year, month + 1, 0);
  const cells = [];
  for (let d = start; ; d = addDays(d, 1)) {
    cells.push({ date: ymd(d), day: d.getDate(), out: d.getMonth() !== month });
    if (cells.length % 7 === 0 && d >= last) break;
  }
  return cells;
}

// ---- Importi --------------------------------------------------------------
export function formatEuro(cents) {
  const neg = cents < 0; const c = Math.abs(Math.round(cents));
  const int = String(Math.floor(c / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return (neg ? '- ' : '') + '€ ' + int + ',' + p2(c % 100);
}
/** "12,50" | "12.5" | "€ 1.234,56" | "1.000" | "1.000.000" -> centesimi, oppure null. */
export const MAX_EXPENSE_CENTS = 100000000; // € 1.000.000,00 per singola spesa (ben sotto il limite dei dati)
/** Messaggio in italiano se l'importo (centesimi) non è accettabile, altrimenti ''. */
export function checkAmount(cents) {
  if (cents == null || !Number.isFinite(cents)) return 'Inserisci descrizione e importo (es. 12,50).';
  if (cents === 0) return 'L\'importo deve essere maggiore di zero (es. 12,50).';
  if (cents < 0) return 'L\'importo non può essere negativo: scrivilo senza il segno meno (es. 12,50).';
  if (cents > MAX_EXPENSE_CENTS) return 'Importo troppo alto: il massimo per una spesa è ' + formatEuro(MAX_EXPENSE_CENTS) + '. Non è stato salvato.';
  return '';
}
/** Gruppi delle migliaia validi: "123", "1.234", "1.234.567" (primo gruppo 1-3 cifre, gli altri esattamente 3). */
const THOUSANDS = /^\d{1,3}(\.\d{3})+$/;
const PLAIN = /^\d+$/;
export function parseEuro(s) {
  let t = String(s || '').replace(/[€\s\u00a0\u202f']/g, '');
  if (!t) return null;
  let sign = 1;
  if (t[0] === '-' || t[0] === '\u2212') { sign = -1; t = t.slice(1); }
  let euros;
  if (t.includes(',')) {
    // virgola = decimali (1-2 cifre); i punti prima sono separatori delle migliaia
    const parts = t.split(',');
    if (parts.length !== 2 || !/^\d{1,2}$/.test(parts[1])) return null;
    if (!(PLAIN.test(parts[0]) || THOUSANDS.test(parts[0]))) return null;
    euros = parts[0].replace(/\./g, '') + '.' + parts[1];
  } else if (THOUSANDS.test(t)) {
    // punto seguito da gruppi di esattamente 3 cifre = separatore delle migliaia: "1.000" -> 1000, "1.000.000" -> 1000000
    euros = t.replace(/\./g, '');
  } else if (/^\d+(\.\d{1,2})?$/.test(t)) {
    // punto con 1-2 cifre dopo = decimale (comportamento precedente): "12.5", "1.50"
    euros = t;
  } else return null;
  return sign * Math.round(Number(euros) * 100);
}

// ---- Viste dei record famiglia ----------------------------------------------
export function familyView(states) {
  const all = p => states.flatMap(s => recordsByPrefix(s, p));
  const members = all('m_').filter(r => fv(r, 'text')).map(r => ({ id: r.id, name: fv(r, 'text'), color: fv(r, 'color', 0), kind: fv(r, 'kind') || 'adulto' }));
  const events = all('e_').filter(r => fv(r, 'text') && fv(r, 'date')).map(r => ({ id: r.id, text: fv(r, 'text'), date: fv(r, 'date'), time: fv(r, 'time'), who: fv(r, 'who'), note: fv(r, 'note') }))
    .sort((a, b) => (a.date + (a.time || '99') < b.date + (b.time || '99') ? -1 : 1));
  const expenses = all('x_').filter(r => fv(r, 'text')).map(r => ({ id: r.id, text: fv(r, 'text'), amount: fv(r, 'amount', 0), cat: fv(r, 'cat') || 'Altro', who: fv(r, 'who'), date: fv(r, 'date') }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const routines = all('r_').filter(r => fv(r, 'text')).map(r => ({ id: r.id, text: fv(r, 'text'), time: fv(r, 'time'), day: fv(r, 'day'), who: fv(r, 'who'), kind: fv(r, 'kind') || 'promemoria', mins: fv(r, 'mins', 0), date: fv(r, 'date'), icon: fv(r, 'icon'), note: fv(r, 'note'), gap: fv(r, 'gap', 0) }))
    .sort((a, b) => ((a.time || '99') < (b.time || '99') ? -1 : 1));
  // v6: storico delle routine (h_ = un'esecuzione: rid routine, ts in ms, by persona). Cancellato solo dal pannello storico.
  const history = all('h_').filter(r => fv(r, 'rid') && Number(fv(r, 'ts', 0)) > 0).map(r => ({ id: r.id, rid: fv(r, 'rid'), ts: Number(fv(r, 'ts', 0)), by: fv(r, 'by') }))
    .sort((a, b) => b.ts - a.ts);
  return { members, events, expenses, routines, history };
}

export function premiView(state) {
  const kids = recordsByPrefix(state, 'kid_').filter(r => fv(r, 'text')).map(r => ({ id: r.id, name: fv(r, 'text'), bonus: fv(r, 'stars', 0) }));
  const missions = visibleItems(state);
  for (const k of kids) {
    k.stars = k.bonus + missions.filter(m => m.who === k.name && m.done).reduce((s, m) => s + (m.stars || 1), 0);
    k.open = missions.filter(m => m.who === k.name && !m.done).length;
  }
  return { kids, missions, goal: getField(state, 'goal') || 'Premio', target: getField(state, 'target') || 10 };
}

export function monthExpenses(expenses, today) {
  const pre = ymd(today).slice(0, 7);
  const list = expenses.filter(e => (e.date || '').startsWith(pre));
  const total = list.reduce((s, e) => s + e.amount, 0);
  const byCat = new Map();
  for (const e of list) byCat.set(e.cat, (byCat.get(e.cat) || 0) + e.amount);
  const cats = [...byCat].map(([id, amount]) => ({ id, amount, color: catColor(id), pct: total > 0 ? Math.round((amount / total) * 100) : 0 }))
    .sort((a, b) => b.amount - a.amount);
  return { list, total, cats };
}

export const routineDone = (r, today) => r.date === ymd(today);

/** Prossimo evento da adesso in poi (oggi dopo l'ora attuale, o nei giorni seguenti). */
export function nextEvent(events, now) {
  const t = ymd(now), h = hhmm(now);
  return events.find(e => e.date > t || (e.date === t && (e.time || '23:59') >= h)) || null;
}

// ---- Dati demo (inventati) ---------------------------------------------------
export function demoData(today = new Date()) {
  const d = n => ymd(addDays(today, n));
  let xmas = new Date(today.getFullYear(), 11, 25);
  if (ymd(xmas) < ymd(today)) xmas = new Date(today.getFullYear() + 1, 11, 25);
  const month = ymd(today).slice(0, 8);
  const day = n => month + p2(Math.max(1, Math.min(today.getDate(), n)));
  // v6: storico demo relativo ad «adesso» (inventato): sciroppo ~2 h fa e ieri sera, zaino stamattina, denti ieri sera
  const H = 3600000, tNow = today.getTime();
  const at = (n, h, m) => { const x = addDays(today, n); x.setHours(h, m, 0, 0); return x.getTime(); };
  const zaino = Math.min(at(0, 7, 25), tNow - 5 * 60000);
  const siropPrev = Math.min(at(-1, 20, 5), tNow - 9 * H);
  const denti = Math.min(at(-1, 20, 35), tNow - 8 * H);
  return {
    lists: [
      { kind: 'spesa', title: 'Spesa', items: [
        { text: 'Latte', note: '1 confezione', who: 'Mamma' }, { text: 'Pane', note: '1 pagnotta' },
        { text: 'Frutta', note: 'Banane, mele', who: 'Papà' }, { text: 'Detersivo', note: '1 flacone' },
        { text: 'Yogurt', note: '2 vasetti', done: true }] },
      { kind: 'compiti', title: 'Compiti', items: [
        { text: 'Esercizi di matematica', note: 'Pagina 42', who: 'Nico' }, { text: 'Ricerca sugli animali', note: 'Per venerdì', who: 'Lia' },
        { text: 'Disegno di Natale', note: 'Arte', who: 'Lia', done: true }] },
      { kind: 'premi', title: 'Premi', goal: 'Serata film', target: 10,
        kids: [{ name: 'Lia', stars: 7 }, { name: 'Nico', stars: 5 }],
        items: [
          { text: 'Rifare il letto', note: 'Ogni mattina', who: 'Lia', icon: 'bed', stars: 1, done: true },
          { text: 'Lavare i denti', note: 'Mattina e sera', who: 'Lia', icon: 'tooth', stars: 1 },
          { text: 'Leggere 10 minuti', note: 'Il libro della biblioteca', who: 'Lia', icon: 'book', stars: 2 },
          { text: 'Riordinare i giochi', note: 'Prima di cena', who: 'Lia', icon: 'blocks', stars: 1 },
          { text: 'Apparecchiare la tavola', note: 'Per la cena', who: 'Nico', icon: 'utensils', stars: 1 },
          { text: 'Annaffiare le piante', note: 'In salotto', who: 'Nico', icon: 'plant', stars: 1 }] },
      { kind: 'todo', title: 'To-do', items: [
        { text: 'Prenotare la revisione auto', note: 'Entro fine mese', who: 'Papà' },
        { text: 'Rinnovare abbonamento bus', note: 'Fatto in tabaccheria', who: 'Mamma', done: true }] },
      { kind: 'regali', title: 'Regali Lia', items: [
        { text: 'Puzzle degli animali', note: '200 pezzi', who: 'Mamma' }, { text: 'Libro di fiabe', who: 'Papà' },
        { text: 'Pastelli acquerellabili', note: 'Scatola da 24', who: 'Mamma' }] },
      { kind: 'gita', title: 'Gita al mare', items: [
        { text: 'Crema solare', who: 'Mamma' }, { text: 'Secchiello e paletta', who: 'Nico' }, { text: 'Asciugamani', note: '4', who: 'Papà' },
        { text: 'Cappellini', who: 'Lia' }, { text: 'Merenda', note: 'Frutta e acqua' }] },
    ],
    members: [
      { name: 'Mamma', color: 0, kind: 'adulto' }, { name: 'Papà', color: 1, kind: 'adulto' },
      { name: 'Lia', color: 2, kind: 'bambino' }, { name: 'Nico', color: 3, kind: 'bambino' }],
    events: [
      { text: 'Piscina', date: d(0), time: '16:30', who: 'Nico', note: 'con Papà' },
      { text: 'Riunione scuola', date: d(0), time: '18:00', who: 'Mamma' },
      { text: 'Compleanno di Lia', date: d(2), time: '', who: 'Lia', note: 'Lista regali collegata' },
      { text: 'Dentista', date: d(5), time: '09:00', who: 'Papà' },
      { text: 'Natale', date: ymd(xmas), time: '', who: '', note: 'Tutta la famiglia' }],
    expenses: [
      { text: 'Spesa settimanale', amount: 9840, cat: 'Alimentari', who: 'Mamma', date: day(2) },
      { text: 'Mercato', amount: 4579, cat: 'Alimentari', who: 'Papà', date: day(5) },
      { text: 'Supermercato', amount: 9000, cat: 'Alimentari', who: 'Mamma', date: day(9) },
      { text: 'Bolletta luce', amount: 8546, cat: 'Casa', who: 'Papà', date: day(3) },
      { text: 'Lampadine e pile', amount: 4000, cat: 'Casa', who: 'Papà', date: day(7) },
      { text: 'Libri di scuola', amount: 5855, cat: 'Bambini', who: 'Mamma', date: day(8) }],
    routines: [
      { text: 'Preparare lo zaino', time: '07:30', who: 'Nico', kind: 'promemoria', icon: 'backpack', date: d(0), history: [{ ts: zaino, by: 'Nico' }] },
      { text: 'Timer schermo', time: '18:00', who: 'Nico', kind: 'timer', mins: 30, icon: 'timer' },
      { text: 'Apparecchiare la tavola', time: '19:30', who: 'Papà', kind: 'promemoria', icon: 'utensils' },
      { text: 'Sciroppo', time: '20:00', who: 'Lia', kind: 'promemoria', icon: 'pill', note: 'al bisogno', gap: 6, history: [{ ts: tNow - 2 * H, by: 'Lia' }, { ts: siropPrev, by: 'Lia' }] },
      { text: 'Lavare i denti', time: '20:30', who: 'Lia', kind: 'promemoria', icon: 'tooth', history: [{ ts: denti, by: 'Lia' }] }],
  };
}

// ---- v4: finestra «Aggiungi» comune (logica pura, testabile) --------------------
export const ADD_TYPES = [
  { id: 'voce', label: 'Voce lista', icon: 'checkSquare' },
  { id: 'evento', label: 'Evento', icon: 'calCheck' },
  { id: 'spesa', label: 'Spesa', icon: 'receipt' },
  { id: 'missione', label: 'Missione', icon: 'star' },
  { id: 'promemoria', label: 'Promemoria', icon: 'alarm' },
  { id: 'persona', label: 'Persona', icon: 'userPlus' },
];
/** v7: griglia 2x4 della finestra «Aggiungi»: i 6 tipi + «Nuova lista» e «Unisciti» come tessere (niente link piccoli in fondo). */
export const ADD_TILES = [
  { id: 'voce', label: 'Voce lista', icon: 'checkSquare' },
  { id: 'newlist', label: 'Nuova lista', icon: 'listPlus' },
  { id: 'evento', label: 'Evento', icon: 'calCheck' },
  { id: 'spesa', label: 'Spesa', icon: 'receipt' },
  { id: 'missione', label: 'Missione', icon: 'star' },
  { id: 'promemoria', label: 'Promemoria', icon: 'alarm' },
  { id: 'persona', label: 'Persona', icon: 'userPlus' },
  { id: 'join', label: 'Unisciti', icon: 'link' },
];
/** v7: modo preselezionato dal ＋: griglia Liste (nessuna lista aperta) -> «Nuova lista», altrimenti il tipo della schermata. */
export function defaultAddMode(screen, listOpen = false) {
  return screen === 'liste' && !listOpen ? 'newlist' : 'item';
}
/** v7: stack interno delle schede visitate per il tasto Indietro (max 20, niente doppioni consecutivi). */
export const NAV_STACK_MAX = 20;
export function pushNav(stack, s) {
  if (stack[stack.length - 1] === s) return stack;
  stack.push(s);
  while (stack.length > NAV_STACK_MAX) stack.shift();
  return stack;
}
/** Tipo preselezionato in base alla schermata da cui si apre la finestra. */
export function defaultAddType(screen, listKind = '') {
  if (screen === 'liste') return listKind === 'premi' ? 'missione' : 'voce';
  return { calendario: 'evento', spese: 'spesa', routine: 'promemoria', impostazioni: 'persona', oggi: 'voce' }[screen] || 'voce';
}
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
/**
 * Valida i campi della finestra e dice cosa salvare.
 * v = { name, qty, list, date, time, amount, cat, stars, premi, color, role, who }
 * ctx = { members:[{name,color}], lists:[{id,kind,title}], premiKids:{ [listId]: [nomi] }, today:'YYYY-MM-DD' }
 * -> { error } | { writes: [{ room: 'family'|listId, prefix, fields }], go }
 */
export function buildAdd(type, v, ctx) {
  const name = String(v.name || '').trim().slice(0, 120);
  const who = v.who || '';
  if (type === 'spesa') {
    const amount = parseEuro(v.amount);
    if (!name) return { error: 'Inserisci descrizione e importo (es. 12,50).' };
    const bad = checkAmount(amount);
    if (bad) return { error: bad };
    const cat = EXPENSE_CATS.some(c => c.id === v.cat) ? v.cat : 'Altro';
    return { writes: [{ room: 'family', prefix: 'x_', fields: { text: name, amount, cat, who, date: ctx.today } }], go: 'spese' };
  }
  if (!name) return { error: type === 'persona' ? 'Inserisci il nome (o un soprannome).' : 'Inserisci un nome.' };
  if (type === 'voce') {
    const l = ctx.lists.find(x => x.id === v.list && x.kind !== 'premi');
    if (!l) return { error: 'Scegli una lista (o creane una con «Nuova lista»).' };
    return { writes: [{ room: l.id, prefix: '', fields: { text: name, note: String(v.qty || '').trim().slice(0, 80), who, done: false, del: false } }], go: 'liste' };
  }
  if (type === 'evento' || type === 'promemoria') {
    const date = v.date || ctx.today;
    if (!YMD.test(date)) return { error: 'Scegli il giorno.' };
    const time = v.time && HM.test(v.time) ? v.time : '';
    if (v.time && !time) return { error: 'Ora non valida (es. 16:30).' };
    if (type === 'promemoria' && v.timer) {
      const mins = Number(v.mins);
      if (!Number.isInteger(mins) || mins < 1 || mins > 240) return { error: 'I minuti del timer devono essere tra 1 e 240.' };
      return { writes: [{ room: 'family', prefix: 'r_', fields: { text: name, time, day: '', who, kind: 'timer', mins, icon: 'timer', note: '', date: '' } }], go: 'routine' };
    }
    if (type === 'evento') return { writes: [{ room: 'family', prefix: 'e_', fields: { text: name, date, time, who, note: '' } }], go: 'calendario' };
    const gs = String(v.gap ?? '').trim(), gap = gs === '' ? 0 : Number(gs);
    if (gs !== '' && (!Number.isInteger(gap) || gap < 1 || gap > 72)) return { error: 'L\'intervallo minimo deve essere tra 1 e 72 ore (oppure vuoto).' };
    return { writes: [{ room: 'family', prefix: 'r_', fields: { text: name, time, day: date, who, kind: 'promemoria', mins: 0, icon: 'alarm', note: '', date: '', gap } }], go: 'routine' };
  }
  if (type === 'missione') {
    const l = ctx.lists.find(x => x.id === v.premi && x.kind === 'premi');
    if (!l) return { error: 'Scegli una lista Premi (o creane una con «Nuova lista»).' };
    if (!who) return { error: 'Scegli per chi è la missione.' };
    const stars = Math.min(5, Math.max(1, Math.round(Number(v.stars) || 1)));
    const writes = [];
    if (!(ctx.premiKids?.[l.id] || []).includes(who)) writes.push({ room: l.id, prefix: 'kid_', fields: { text: who, stars: 0 } });
    writes.push({ room: l.id, prefix: '', fields: { text: name, who, stars, icon: 'star', note: stars + (stars === 1 ? ' stellina' : ' stelline'), done: false, del: false } });
    return { writes, go: 'liste' };
  }
  if (type === 'persona') {
    if (ctx.members.some(m => m.name.toLocaleLowerCase('it') === name.toLocaleLowerCase('it'))) return { error: 'C\'è già una persona con questo nome.' };
    const used = new Set(ctx.members.map(m => m.color));
    const free = [...PALETTE.keys()].find(i => !used.has(i)) ?? ctx.members.length % PALETTE.length;
    const color = Number.isInteger(v.color) && v.color >= 0 && v.color < PALETTE.length ? v.color : free;
    return { writes: [{ room: 'family', prefix: 'm_', fields: { text: name.slice(0, 40), color, kind: v.role === 'bambino' ? 'bambino' : 'adulto' } }], go: null };
  }
  return { error: 'Tipo sconosciuto.' };
}

/** Testo dell'interruttore Timer: minuti reali del campo, oppure un invito se vuoto o fuori da 1-240. */
export function timerBanner(mins) {
  const n = Number(mins);
  if (String(mins ?? '').trim() === '' || !Number.isInteger(n) || n < 1 || n > 240) return 'Timer attivo: scegli da 1 a 240 minuti';
  return 'Timer attivo: dura ' + n + (n === 1 ? ' minuto' : ' minuti');
}


/** v5: riepilogo Routine di oggi («Oggi · X di Y fatte»): i timer contano come da fare finché non scadono. */
export function routineProgress(routines, today) {
  const total = routines.length;
  const done = routines.filter(r => r.kind !== 'timer' && routineDone(r, today)).length;
  return { done, total, pct: total ? Math.round((done / total) * 100) : 0 };
}

// ---- v6: storico routine (logica pura) -------------------------------------------
const MON3 = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];
export const shortDate = s => { const d = parseYmd(s); return d.getDate() + ' ' + MON3[d.getMonth()]; };
/** «oggi 14:20» · «ieri 14:20» · «8 dic 14:20» (domani: «domani 14:20»). */
export function whenLabel(ts, now = new Date()) {
  const d = new Date(ts), n = daysBetween(ymd(now), ymd(d));
  const pre = n === 0 ? 'oggi' : n === -1 ? 'ieri' : n === 1 ? 'domani' : d.getDate() + ' ' + MON3[d.getMonth()];
  return pre + ' ' + hhmm(d);
}
/** «adesso» · «12 min fa» · «2 h fa» · «3 g fa». */
export function agoLabel(ts, now = new Date()) {
  const m = Math.floor((now.getTime() - ts) / 60000);
  if (m < 1) return 'adesso';
  if (m < 60) return m + ' min fa';
  const h = Math.floor(m / 60);
  return h < 24 ? h + ' h fa' : Math.floor(h / 24) + ' g fa';
}
/** Esecuzioni di una routine, dalla più recente. */
export const routineHistory = (history, rid) => history.filter(x => x.rid === rid).sort((a, b) => b.ts - a.ts);
/** Ultima esecuzione e prossima ora possibile (intervallo minimo facoltativo in ore). */
export function routineLast(entries, gapH, now = new Date()) {
  if (!entries.length) return null;
  const ts = entries[0].ts;
  const out = { ts, last: 'Ultima: ' + whenLabel(ts, now) + ' · ' + agoLabel(ts, now), next: '', ready: true };
  const g = Number(gapH) || 0;
  if (g > 0) {
    const nt = ts + g * 3600000, nd = new Date(nt);
    const dd = daysBetween(ymd(now), ymd(nd));
    const when = dd === 0 ? 'dalle ' + hhmm(nd) : dd === 1 ? 'domani dalle ' + hhmm(nd) : dd === -1 ? 'da ieri ' + hhmm(nd) : 'dal ' + whenLabel(nt, now);
    out.ready = now.getTime() >= nt;
    out.next = out.ready ? 'Pronta ora (' + when + ')' : 'Prossima ' + when;
  }
  return out;
}

/** v5: esportazione/importazione JSON delle stanze (solo locale: il file resta sul dispositivo dell'utente). */
export const EXPORT_FORMAT = 'liste-privacy-export';
export function buildExport(lists, meta = {}, now = new Date()) {
  return { format: EXPORT_FORMAT, version: 1, exported: now.toISOString(), meta: { familyId: meta.familyId || null },
    lists: lists.map(l => ({ id: l.id, secret: l.secret, kind: l.kind, salt: l.salt ?? null, title: l.title || '', listKind: l.listKind || '', state: l.state || {}, created: l.created || 0 })) };
}
/** Valida un export: -> { lists, meta } oppure { error }. Le stanze senza id/segreto validi vengono scartate. */
export function parseExport(data) {
  if (!data || data.format !== EXPORT_FORMAT || !Array.isArray(data.lists)) return { error: 'File non valido: non è un export di Liste Privacy.' };
  const lists = data.lists.filter(l => l && /^[0-9a-f]{32}$/.test(String(l.id)) && typeof l.secret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(l.secret)
    && (l.kind === 'key' || l.kind === 'passphrase') && l.state && typeof l.state === 'object');
  if (!lists.length) return { error: 'Il file non contiene liste da importare.' };
  return { lists, skipped: data.lists.length - lists.length, meta: data.meta || {} };
}
/** Messaggio dopo l'import (singolare/plurale): «Importate 6 stanze, 1 scartata». */
export function importMessage(n, skipped = 0) {
  const parts = [];
  if (n) parts.push((n === 1 ? 'Importata 1 stanza' : 'Importate ' + n + ' stanze'));
  if (skipped) parts.push(skipped + (skipped === 1 ? ' scartata' : ' scartate'));
  if (!n) return 'Nessuna stanza valida nel file' + (skipped ? ' (' + parts[0] + ')' : '') + '.';
  return parts.join(', ') + '.';
}
