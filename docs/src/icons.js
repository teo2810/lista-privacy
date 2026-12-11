// v6: set unico di icone SVG monoline (viewBox 24, tratto 1.9, estremi e angoli arrotondati, nessun riempimento).
// Tutte le icone dell'app passano da qui: nessuna emoji nell'interfaccia. Dati puri + una funzione DOM (icon) per il browser.
export const STROKE = 1.9;
const NS = 'http://www.w3.org/2000/svg';
const P = d => ['path', { d }];
const C = (cx, cy, r) => ['circle', { cx, cy, r }];
const R = (x, y, width, height, rx) => ['rect', { x, y, width, height, rx }];

/** name -> elementi [tag, attributi]: solo tratto (stroke="currentColor", fill="none" sull'svg). */
export const ICONS = {
  // navigazione e sezioni
  home: [P('M4 10.6 12 4l8 6.6V19a1.5 1.5 0 0 1-1.5 1.5H15v-5.5H9v5.5H5.5A1.5 1.5 0 0 1 4 19z')],
  list: [P('M9.5 6.5h10M9.5 12h10M9.5 17.5h10'), P('M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01')],
  cal: [R(3.5, 5, 17, 15.5, 3), P('M3.5 10h17M8 3v4M16 3v4')],
  calCheck: [R(3.5, 5, 17, 15.5, 3), P('M3.5 10h17M8 3v4M16 3v4'), P('M9 15l2 2 4-4')],
  heart: [P('M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.2a4.3 4.3 0 0 1 7.5 2.6C19.5 15.4 12 20 12 20z')],
  receipt: [P('M6 3.5h12v17l-2.4-1.5-1.8 1.5-1.8-1.5-1.8 1.5-1.8-1.5L6 20.5z'), P('M9 8h6M9 11.5h6M9 15h3.5')],
  gear: [C(12, 12, 3), P('M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z')],
  // azioni
  plus: [P('M12 5v14M5 12h14')],
  back: [P('M15 5l-7 7 7 7')],
  next: [P('M9 5l7 7-7 7')],
  check: [P('M5 12.5l4.5 4.5L19 7.5')],
  x: [P('M7 7l10 10M17 7L7 17')],
  play: [P('M8.5 5.8v12.4a.8.8 0 0 0 1.2.7l9.6-6.2a.8.8 0 0 0 0-1.4L9.7 5.1a.8.8 0 0 0-1.2.7z')],
  pause: [P('M9 5.5v13M15 5.5v13')],
  trash: [P('M4.5 7h15M10 3.5h4M6.5 7l.9 12.6A1.5 1.5 0 0 0 8.9 21h6.2a1.5 1.5 0 0 0 1.5-1.4L17.5 7M10 11v6M14 11v6')],
  upload: [P('M12 15V4M7.5 8.5 12 4l4.5 4.5M4.5 15v3.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V15')],
  download: [P('M12 4v11M7.5 10.5 12 15l4.5-4.5M4.5 15v3.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V15')],
  history: [P('M3.8 12a8.2 8.2 0 1 0 2.4-5.8'), P('M3.8 4.2v4h4'), P('M12 8v4l2.8 1.8')],
  clock: [C(12, 12, 8.5), P('M12 7.5V12l3 2')],
  listPlus: [P('M9.5 6.5h10M9.5 11h6M9.5 17.5h4'), P('M4.5 6.5h.01M4.5 11h.01M4.5 17.5h.01'), P('M16.5 14v6.5M13.25 17.25h6.5')],
  doorOut: [P('M10 4.5H6A1.5 1.5 0 0 0 4.5 6v12A1.5 1.5 0 0 0 6 19.5h4'), P('M15.5 8.5 19 12l-3.5 3.5M19 12H9.5')],
  // impostazioni
  lock: [R(5, 10.5, 14, 10, 2.5), P('M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2')],
  link: [P('M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1.2 1.2'), P('M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1.2-1.2')],
  users: [C(9, 8, 3.5), P('M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5'), P('M16 4.8a3.3 3.3 0 0 1 0 6.4M18.5 14.8c1.6.8 2.6 2.4 3 5.2')],
  user: [C(12, 8, 3.5), P('M5 20c.9-3.8 3.6-5.8 7-5.8s6.1 2 7 5.8')],
  userPlus: [C(10, 8, 3.5), P('M3.5 20c.8-3.6 3.4-5.5 6.5-5.5 1.6 0 3 .5 4.1 1.4'), P('M18.5 13v6M15.5 16h6')],
  phone: [R(6.5, 2.5, 11, 19, 2.5), P('M11 18.5h2')],
  server: [R(4, 4, 16, 7, 2), R(4, 13, 16, 7, 2), P('M8 7.5h.01M8 16.5h.01')],
  shield: [P('M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6z'), P('M8.8 12l2.3 2.3 4.2-4.6')],
  // liste
  basket: [P('M3.5 9.5h17l-1.6 8.9a2 2 0 0 1-2 1.6H7.1a2 2 0 0 1-2-1.6z'), P('M8 9.5l3-5.5M16 9.5l-3-5.5'), P('M9.5 13.5v3M14.5 13.5v3')],
  book: [P('M12 6.6C10.4 5.1 7.9 4.5 4 4.5v14c3.9 0 6.4.6 8 2.1 1.6-1.5 4.1-2.1 8-2.1v-14c-3.9 0-6.4.6-8 2.1z'), P('M12 6.6v14')],
  star: [P('M12 3.2l2.7 5.5 6 .9-4.35 4.25 1.03 6L12 17l-5.38 2.85 1.03-6L3.3 9.6l6-.9z')],
  checkSquare: [R(3.5, 3.5, 17, 17, 4), P('M8 12.3l2.8 2.8L16 9.5')],
  gift: [R(3.5, 8.5, 17, 4, 1.5), P('M5 12.5v6.5a1.5 1.5 0 0 0 1.5 1.5h11a1.5 1.5 0 0 0 1.5-1.5v-6.5M12 8.5v12'), P('M12 8.5C10.6 5 6.5 4.6 6.5 7c0 1.3 2.4 1.5 5.5 1.5zM12 8.5C13.4 5 17.5 4.6 17.5 7c0 1.3-2.4 1.5-5.5 1.5z')],
  umbrella: [P('M12 3.5a8.5 8.5 0 0 1 8.5 8.5h-17A8.5 8.5 0 0 1 12 3.5z'), P('M12 12v6.5a2 2 0 0 0 4 0')],
  note: [R(5, 3.5, 14, 17, 2.5), P('M9 8.5h6M9 12h6M9 15.5h3.5')],
  // routine e missioni
  bell: [P('M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z'), P('M10 21h4')],
  alarm: [C(12, 13, 7.2), P('M12 9.5V13l2.5 1.6M5 3.8 2.6 6.2M19 3.8l2.4 2.4')],
  timer: [C(12, 13.5, 7.5), P('M12 10v3.5l2.4 1.5M10 2.5h4M12 2.5V6M18.4 6.6l1.4-1.4')],
  backpack: [P('M6 10.5a6 6 0 0 1 12 0V19a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19z'), P('M9.5 4.9V4.5a2.5 2.5 0 0 1 5 0v.4'), P('M9 20.5v-4.5h6v4.5')],
  utensils: [P('M7 3.5v5.5a2 2 0 0 0 2 2 2 2 0 0 0 2-2V3.5M9 3.5v17'), P('M17 20.5v-17c-2 1.2-3 3.6-3 6.5v3.5h3')],
  pill: [P('M10.6 20.4a4.95 4.95 0 0 1-7-7l6.8-6.8a4.95 4.95 0 0 1 7 7z'), P('M7 10l7 7')],
  tooth: [P('M12 5.6C10.6 4.3 9.1 3.5 7.6 3.5 5.1 3.5 4 5.5 4 7.6c0 2.4 1 3.9 1.5 5.9s.6 7 2.6 7c1.6 0 1.4-4.6 3.9-4.6s2.3 4.6 3.9 4.6c2 0 2.1-5 2.6-7s1.5-3.5 1.5-5.9c0-2.1-1.1-4.1-3.6-4.1-1.5 0-3 .8-4.4 2.1z')],
  sparkle: [P('M12 3.5l1.8 5.2 5.2 1.8-5.2 1.8L12 17.5l-1.8-5.2L5 10.5l5.2-1.8z'), P('M18.5 16.5v4M16.5 18.5h4')],
  bed: [P('M3 18.5v-12M3 14.5h18v4M21 14.5V12a2.5 2.5 0 0 0-2.5-2.5H11v5'), C(7, 11.5, 1.8)],
  blocks: [R(3.5, 12.5, 8, 8, 1.6), R(12.5, 12.5, 8, 8, 1.6), R(8, 3.5, 8, 8, 1.6)],
  plant: [P('M12 20.5V11'), P('M12 11c0-4 2.5-6.5 7-6.5 0 4-2.5 6.5-7 6.5z'), P('M12 14c0-3-2-5-5.5-5 0 3 2 5 5.5 5z'), P('M7.5 20.5h9')],
};

/** Icona di ogni sezione (in alto a sinistra e nella barra) + colori: fondo pastello e tratto scuro (contrasto >= 4,5:1). */
export const SECTION_ICONS = {
  oggi: { icon: 'home', bg: '#FFD3C2', fg: '#8A3F24' },
  liste: { icon: 'list', bg: '#C9EFE0', fg: '#13664A' },
  calendario: { icon: 'cal', bg: '#E4DDF8', fg: '#4A3C86' },
  routine: { icon: 'heart', bg: '#F8D4E4', fg: '#8A2E50' },
  spese: { icon: 'receipt', bg: '#E3EFC4', fg: '#4F5E12' },
  impostazioni: { icon: 'gear', bg: '#E4DDF8', fg: '#4A3C86' },
};

/** Emoji salvate dalle versioni precedenti (record v3-v5) -> icona monoline: i vecchi dati restano senza emoji a schermo. */
const LEGACY = { '\u{1F6CF}': 'bed', '\u{1F9B7}': 'tooth', '\u{1F4DA}': 'book', '\u{1F9F8}': 'blocks', '\u{1F37D}': 'utensils', '\u{1FAB4}': 'plant', '\u2B50': 'star', '\u{1F392}': 'backpack', '\u23F1': 'timer', '\u{1F48A}': 'pill', '\u23F0': 'alarm', '\u{1F514}': 'bell' };
/** Nome icona valido per un campo «icon» di un record (nome v6, emoji legacy o vuoto). */
export function iconName(v, fallback) {
  if (v && Object.prototype.hasOwnProperty.call(ICONS, v)) return v;
  const k = String(v || '').replace(/\uFE0F/g, '');
  if (k && LEGACY[k]) return LEGACY[k];
  return fallback;
}
/** Caratteri emoji/pittografici (per i test e per ripulire testi legacy). */
export const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\uFE0F\u20E3]/u;

/** Crea l'svg monoline. size in px; color = colore del tratto. */
export function icon(name, { size = 20, color = 'currentColor', cls = '' } = {}) {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('width', size); s.setAttribute('height', size); s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', color); s.setAttribute('stroke-width', String(STROKE));
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
  s.setAttribute('data-icon', name);
  if (cls) s.setAttribute('class', cls);
  for (const [tag, attrs] of ICONS[name] || ICONS.note) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    s.append(e);
  }
  return s;
}

/** Stellina dei Premi: stessa icona monoline, tratto oro. */
export function starIcon(size = 18) { return icon('star', { size, color: '#A86F00', cls: 'star' }); }
