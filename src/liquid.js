// Indicatore "liquido" della barra in basso: pillola SVG separata dietro le voci.
// Il bordo anteriore parte subito verso la nuova voce, la coda resta indietro (goccia con strozzatura,
// gradiente dal vecchio al nuovo colore), poi la coda recupera con un leggero rimbalzo. v4: ~750 ms (più lento, leggibile per i bambini).

// Durate v4 (ms), uniche per JS e CSS (le variabili CSS --t-* in style.css hanno gli stessi valori).
export const MOTION = Object.freeze({ liquid: 750, sheetOpen: 700, sheetClose: 550, screen: 450, progress: 550, check: 400 });
export const DURATION = MOTION.liquid;
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
export function easeOutBack(x, s = 1.3) { const y = x - 1; return 1 + (s + 1) * y * y * y + s * y * y; }
// Molla smorzata con velocita iniziale nulla: la coda parte piano, recupera e rimbalza leggermente (~7%).
export function spring(x) { return x >= 1 ? 1 : x <= 0 ? 0 : 1 - Math.exp(-6 * x) * (Math.cos(7 * x) + (6 / 7) * Math.sin(7 * x)); }

export function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
export function mix(a, b, t) {
  const A = hexToRgb(a), B = hexToRgb(b);
  return '#' + A.map((v, i) => Math.round(lerp(v, B[i], clamp(t))).toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** Bordi (coda, testa) della pillola al tempo p in [0,1] per uno spostamento da [a0,a1] a [b0,b1]. */
export function edgesAt(p, from, to) {
  const W = from[1] - from[0];
  const dir = to[0] >= from[0] ? 1 : -1;
  const leadS = dir > 0 ? from[1] : from[0], leadE = dir > 0 ? to[1] : to[0];
  const tailS = dir > 0 ? from[0] : from[1], tailE = dir > 0 ? to[0] : to[1];
  const lead = lerp(leadS, leadE, easeOutBack(clamp(p / 0.55)));
  let tail = lerp(tailS, tailE, spring(clamp((p - 0.22) / 0.78)));
  if (p >= 1) { tail = tailE; }
  const min = W * 0.82;
  if (dir > 0) tail = Math.min(tail, lead - min); else tail = Math.max(tail, lead + min);
  return { tail, head: p >= 1 ? leadE : lead, dir };
}

/** Path SVG: goccia tra due bordi x. hT/hH = semi-altezze coda/testa, k = allungamento 0..1. */
export function liquidPath(tail, head, cy, R, W) {
  const a = Math.min(tail, head), b = Math.max(tail, head);
  const len = b - a;
  const k = clamp((len - W) / (W * 1.4));
  const hT = R * (1 - 0.22 * k), hH = R * (1 - 0.03 * k), hN = R * (1 - 0.5 * k);
  const tailLeft = tail <= head;
  const rL = tailLeft ? hT : hH, rR = tailLeft ? hH : hT;
  const x0 = a + rL, x1 = b - rR;
  const f = n => Math.round(n * 100) / 100;
  if (x1 - x0 < 1) {
    const r = Math.min(R, len / 2);
    return 'M' + f(a + r) + ',' + f(cy - R) + 'H' + f(b - r) + 'A' + f(r) + ',' + f(R) + ' 0 0 1 ' + f(b - r) + ',' + f(cy + R) + 'H' + f(a + r) + 'A' + f(r) + ',' + f(R) + ' 0 0 1 ' + f(a + r) + ',' + f(cy - R) + 'Z';
  }
  const mx = x0 + (x1 - x0) * (tailLeft ? 0.42 : 0.58);
  const d1 = mx - x0, d2 = x1 - mx;
  return 'M' + f(x0) + ',' + f(cy - rL)
    + 'C' + f(x0 + d1 * 0.55) + ',' + f(cy - rL) + ' ' + f(mx - d1 * 0.45) + ',' + f(cy - hN) + ' ' + f(mx) + ',' + f(cy - hN)
    + 'C' + f(mx + d2 * 0.45) + ',' + f(cy - hN) + ' ' + f(x1 - d2 * 0.55) + ',' + f(cy - rR) + ' ' + f(x1) + ',' + f(cy - rR)
    + 'A' + f(rR) + ',' + f(rR) + ' 0 0 1 ' + f(x1) + ',' + f(cy + rR)
    + 'C' + f(x1 - d2 * 0.55) + ',' + f(cy + rR) + ' ' + f(mx + d2 * 0.45) + ',' + f(cy + hN) + ' ' + f(mx) + ',' + f(cy + hN)
    + 'C' + f(mx - d1 * 0.45) + ',' + f(cy + hN) + ' ' + f(x0 + d1 * 0.55) + ',' + f(cy + rL) + ' ' + f(x0) + ',' + f(cy + rL)
    + 'A' + f(rL) + ',' + f(rL) + ' 0 0 1 ' + f(x0) + ',' + f(cy - rL) + 'Z';
}

const NS = 'http://www.w3.org/2000/svg';
export class Liquid {
  constructor(nav, items) {
    this.nav = nav; this.items = items;
    this.svg = document.createElementNS(NS, 'svg');
    this.svg.setAttribute('class', 'liquid'); this.svg.setAttribute('aria-hidden', 'true');
    const defs = document.createElementNS(NS, 'defs');
    this.grad = document.createElementNS(NS, 'linearGradient');
    this.grad.setAttribute('id', 'liquidGrad'); this.grad.setAttribute('gradientUnits', 'userSpaceOnUse');
    this.s0 = document.createElementNS(NS, 'stop'); this.s0.setAttribute('offset', '0');
    this.s1 = document.createElementNS(NS, 'stop'); this.s1.setAttribute('offset', '1');
    this.grad.append(this.s0, this.s1); defs.append(this.grad);
    this.path = document.createElementNS(NS, 'path'); this.path.setAttribute('fill', 'url(#liquidGrad)');
    this.svg.append(defs, this.path);
    nav.prepend(this.svg);
    this.index = -1; this.color = null; this.raf = 0;
    this.reduce = globalThis.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
    addEventListener('resize', () => this.draw(this.rect(this.index), this.rect(this.index), 1, this.color, this.color));
  }
  rect(i) {
    const n = this.nav.getBoundingClientRect(), r = this.items[Math.max(0, i)].getBoundingClientRect();
    return [r.left - n.left, r.right - n.left, n.height];
  }
  draw(from, to, p, c0, c1) {
    const H = to[2], R = Math.min(28, (H - 16) / 2), cy = H / 2, W = to[1] - to[0];
    this.svg.setAttribute('viewBox', '0 0 ' + this.nav.clientWidth + ' ' + H);
    const { tail, head } = from[0] === to[0] ? { tail: to[0], head: to[1] } : edgesAt(p, from, to);
    this.path.setAttribute('d', liquidPath(tail, head, cy, R, W));
    this.grad.setAttribute('x1', String(tail)); this.grad.setAttribute('x2', String(head === tail ? tail + 1 : head));
    this.s0.setAttribute('stop-color', mix(c0, c1, clamp(p * 1.25 - 0.25)));
    this.s1.setAttribute('stop-color', mix(c0, c1, clamp(p * 2.2)));
  }
  /** Porta la pillola sulla voce i con il colore dato. */
  go(i, color) {
    if (i === this.index && color === this.color) return;
    const first = this.index < 0;
    const from = this.rect(first ? i : this.index), to = this.rect(i);
    const c0 = this.color || color;
    this.index = i; this.color = color;
    this.nav.dataset.color = color; this.nav.dataset.active = String(i);
    cancelAnimationFrame(this.raf);
    if (first || this.reduce.matches || !this.nav.getClientRects().length) { this.draw(to, to, 1, color, color); this.nav.dataset.liquid = 'idle'; return; }
    const t0 = performance.now();
    this.nav.dataset.liquid = 'moving';
    const tick = now => {
      const p = clamp((now - t0) / DURATION);
      this.draw(from, to, p, c0, color);
      if (p < 1) this.raf = requestAnimationFrame(tick); else this.nav.dataset.liquid = 'idle';
    };
    this.raf = requestAnimationFrame(tick);
  }
}
