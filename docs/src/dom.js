// Helper DOM: nessun innerHTML con dati utente (solo textContent). Stili dinamici via CSSOM (compatibile con CSP style-src 'self').
const NS = 'http://www.w3.org/2000/svg';

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') el.className = v;
    else if (k === 'style') { for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, sv); }
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

// Icone: [tag, attributi] in viewBox 24.
const ICONS = {
  home: [['path', { d: 'M4 11l8-7 8 7v9a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z' }]],
  list: [['path', { d: 'M9 6h11M9 12h11M9 18h11' }], ['circle', { cx: 4.5, cy: 6, r: 1.4, fill: 'currentColor' }], ['circle', { cx: 4.5, cy: 12, r: 1.4, fill: 'currentColor' }], ['circle', { cx: 4.5, cy: 18, r: 1.4, fill: 'currentColor' }]],
  cal: [['rect', { x: 3.5, y: 5, width: 17, height: 15.5, rx: 3 }], ['path', { d: 'M3.5 10h17M8 3v4M16 3v4' }]],
  receipt: [['path', { d: 'M6 3h12v18l-3-2-3 2-3-2-3 2z' }], ['path', { d: 'M9 8h6M9 12h6' }]],
  more: [['circle', { cx: 5, cy: 12, r: 2, fill: 'currentColor', stroke: 'none' }], ['circle', { cx: 12, cy: 12, r: 2, fill: 'currentColor', stroke: 'none' }], ['circle', { cx: 19, cy: 12, r: 2, fill: 'currentColor', stroke: 'none' }]],
  shield: [['path', { d: 'M12 2.5l8 3v6c0 5-3.4 8.7-8 10-4.6-1.3-8-5-8-10v-6z' }], ['path', { d: 'M8.5 12l2.5 2.5 4.8-5' }]],
  lock: [['rect', { x: 5, y: 11, width: 14, height: 10, rx: 2.5 }], ['path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' }]],
  back: [['path', { d: 'M15 5l-7 7 7 7' }]],
  next: [['path', { d: 'M9 5l7 7-7 7' }]],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  check: [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]],
  x: [['path', { d: 'M7 7l10 10M17 7L7 17' }]],
  share: [['circle', { cx: 18, cy: 5, r: 3 }], ['circle', { cx: 6, cy: 12, r: 3 }], ['circle', { cx: 18, cy: 19, r: 3 }], ['path', { d: 'M8.6 10.5l6.8-4M8.6 13.5l6.8 4' }]],
  play: [['path', { d: 'M8 5.5v13l10-6.5z', fill: 'currentColor' }]],
  pause: [['path', { d: 'M8 5v14M16 5v14' }]],
  timer: [['circle', { cx: 12, cy: 13, r: 8 }], ['path', { d: 'M12 9v4l2.5 2M9.5 2.5h5' }]],
  heart: [['path', { d: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z' }]],
  gear: [['circle', { cx: 12, cy: 12, r: 3 }], ['path', { d: 'M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1' }]],
  users: [['circle', { cx: 9, cy: 8, r: 3.5 }], ['path', { d: 'M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5' }], ['path', { d: 'M16 4.8a3.3 3.3 0 0 1 0 6.4M18.5 14.8c1.6.8 2.6 2.4 3 5.2' }]],
  star: [['path', { d: 'M12 2.8l2.8 5.8 6.4.9-4.6 4.5 1.1 6.3L12 17.3l-5.7 3 1.1-6.3L2.8 9.5l6.4-.9z' }]],
};

export function icon(name, { size = 20, color = 'currentColor', width = 2.2, cls = '' } = {}) {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('width', size); s.setAttribute('height', size); s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', color); s.setAttribute('stroke-width', width);
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
  if (cls) s.setAttribute('class', cls);
  for (const [tag, attrs] of ICONS[name] || []) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    s.append(e);
  }
  return s;
}

export function starIcon(size = 18) {
  const s = icon('star', { size, color: '#C9901A', width: 1.6, cls: 'star' });
  s.setAttribute('fill', '#FFD166');
  return s;
}
