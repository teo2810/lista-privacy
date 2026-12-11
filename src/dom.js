// Helper DOM: nessun innerHTML con dati utente (solo textContent). Stili dinamici via CSSOM (compatibile con CSP style-src 'self').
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

// v6: le icone vivono in src/icons.js (set monoline unico); riesportate qui per compatibilità.
export { icon, starIcon } from './icons.js';
