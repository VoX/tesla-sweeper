// The move map as SVG, then PNG (resvg, system fonts: DejaVu Sans). North up, the car in the middle, R metres each
// way. Buildings in a light fill, the streets white on a grey casing, and each scheduled curb (map/schedule.js) as a
// coloured line set off the street on its own side: green clear, amber soon, red today / tomorrow, grey unknown; the
// car's own curb in the full colour and thicker, every other curb in a paler one (VoX 12-17). The car is a pin.
// A curb is the block its schedule belongs to (map/sides.js). The numbered curbs (the DM's list) get a badge beside
// the curb, kept clear of the car and of each other. Street names run along their street and are left out where
// they would collide. OSM attribution in the corner.
//
// resvg is a native module, loaded on first use (svgToPng): a missing or broken binding fails the map, which the DM
// survives, instead of failing the server's import of the cron.

// muted (VoX 12-17: 'a little more muted'): FULL for the car's own curb and the numbered badges, PALE for the rest
export const COLORS = { clear: '#3d8f5a', soon: '#c99a3a', sweep: '#bf4a43', unknown: '#8d959e' };
export const PALE = { clear: '#8fbf9d', soon: '#dcc08a', sweep: '#d99590', unknown: '#b9bec4' };
const ROAD = 14, CASING = 18, CURB_OFF = 10.5, CURB_W = 5, BADGE_OFF = 24, BG = '#f3f0e8';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** a projection centred on the car: lat/lng -> px (north up), `size` px across 2R metres */
export function projector(car, R, size) {
  const k = size / (2 * R), mLat = 110540, mLng = 111320 * Math.cos(car.lat * Math.PI / 180);
  return (p) => [size / 2 + (p.lng - car.lng) * mLng * k, size / 2 - (p.lat - car.lat) * mLat * k];
}

/** a px polyline with points at most `step` px apart */
export function densify(pts, step = 4) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / step));
    for (let j = 1; j <= n; j++) out.push([x0 + (x1 - x0) * j / n, y0 + (y1 - y0) * j / n]);
  }
  return out;
}

/** each point's unit normal to the LEFT of the line's lat/lng direction (crossSign > 0), in px (y down: (dy, -dx)) */
export function leftNormals(pts) {
  return pts.map((_, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    return [dy / L, -dx / L];
  });
}

/** a px polyline set off by d px (+ = left of its lat/lng direction) */
export function offsetLine(pts, d) {
  const n = leftNormals(pts);
  return pts.map((p, i) => [p[0] + n[i][0] * d, p[1] + n[i][1] * d]);
}

const path = (pts) => 'M' + pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('L');
const far = (p, list, d) => list.every((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) >= d);

/**
 * { car, R, size, streets, buildings, curbs (scheduled, with n: the list number or null), title, subtitle }
 * -> the SVG text
 */
export function moveMapSvg({ car, R = 200, size = 720, streets, buildings, curbs, title = '', subtitle = '' }) {
  const P = projector(car, R, size), mPerPx = (2 * R) / size, C = P(car);
  const L = [];
  L.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" font-family="DejaVu Sans">`);
  L.push(`<rect width="${size}" height="${size}" fill="${BG}"/>`);
  for (const b of buildings) L.push(`<path d="${path(b.outline.map(P))}Z" fill="#dcd6c8" stroke="#cbc4b4" stroke-width="0.8"/>`);
  for (const s of streets) L.push(`<path d="${path(s.geom.map(P))}" fill="none" stroke="#b9b3a6" stroke-width="${CASING}" stroke-linecap="round" stroke-linejoin="round"/>`);
  for (const s of streets) L.push(`<path d="${path(s.geom.map(P))}" fill="none" stroke="#ffffff" stroke-width="${ROAD}" stroke-linecap="round" stroke-linejoin="round"/>`);

  // the curbs (each its block); numbered ones collect badge candidates along it
  const avoid = [C, [C[0], C[1] - 27]];   // points a badge or a label keeps clear of (the pin's tip and head first)
  const badges = [];
  for (const c of curbs) {
    const col = COLORS[c.status] || COLORS.unknown, rep = P(c.rep), cands = [];
    for (const w of c.ways) {
      const pts = densify(w.geom.map(P)), nrm = leftNormals(pts);
      const seg = pts.map((p, i) => [p[0] + nrm[i][0] * CURB_OFF * w.sign, p[1] + nrm[i][1] * CURB_OFF * w.sign]);
      if (c.n != null) pts.forEach((p, i) => cands.push([p[0] + nrm[i][0] * BADGE_OFF * w.sign, p[1] + nrm[i][1] * BADGE_OFF * w.sign]));
      if (c.own) {
        // the car's curb: full colour, thicker, with a thin dark edge so it reads against a pale neighbour
        L.push(`<path d="${path(seg)}" fill="none" stroke="#2b2b2b" stroke-width="${CURB_W + 4}" stroke-linecap="round" stroke-linejoin="round" opacity="0.55"/>`);
        L.push(`<path d="${path(seg)}" fill="none" stroke="${col}" stroke-width="${CURB_W + 2}" stroke-linecap="round" stroke-linejoin="round"/>`);
      } else {
        L.push(`<path d="${path(seg)}" fill="none" stroke="${PALE[c.status] || PALE.unknown}" stroke-width="${CURB_W}" stroke-linecap="round" stroke-linejoin="round"/>`);
      }
    }
    if (c.n != null && cands.length) badges.push({ c, col, cands, rep });
  }
  // badges in list order: the candidate nearest the curb's address that keeps clear of the car and earlier badges
  const placedBadges = [];
  for (const b of badges.sort((x, y) => x.c.n - y.c.n)) {
    const inside = b.cands.filter((p) => p[0] > 16 && p[0] < size - 16 && p[1] > 70 && p[1] < size - 130);
    const pool = (inside.length ? inside : b.cands).sort((p, q) => Math.hypot(p[0] - b.rep[0], p[1] - b.rep[1]) - Math.hypot(q[0] - b.rep[0], q[1] - b.rep[1]));
    const at = pool.find((p) => far(p, avoid.slice(0, 2), 30) && far(p, placedBadges, 30)) || pool[0];
    placedBadges.push(at);
    avoid.push(at);
    L.push(`<circle cx="${at[0].toFixed(1)}" cy="${at[1].toFixed(1)}" r="11" fill="${b.col}" stroke="#ffffff" stroke-width="2.5"/>`);
    L.push(`<text x="${at[0].toFixed(1)}" y="${(at[1] + 4.5).toFixed(1)}" font-size="13" font-weight="bold" text-anchor="middle" fill="#ffffff">${b.c.n}</text>`);
  }

  // street names along their longest way, at the first spot (from the middle out) clear of everything placed
  const labelPts = [];
  const byName = new Map();
  for (const s of streets) { const px = s.geom.map(P); const len = px.reduce((a, p, i) => (i ? a + Math.hypot(p[0] - px[i - 1][0], p[1] - px[i - 1][1]) : 0), 0); if (!byName.has(s.name) || byName.get(s.name).len < len) byName.set(s.name, { px, len }); }
  // the picked curbs' streets first (the DM names them), then the car's, then the rest longest first
  const first = new Map(curbs.filter((c) => c.n != null).map((c) => [c.street, c.n]));
  for (const c of curbs) if (c.own && !first.has(c.street)) first.set(c.street, 99);
  const names = [...byName].sort((a, b) => (first.get(a[0]) ?? 1e9) - (first.get(b[0]) ?? 1e9) || b[1].len - a[1].len);
  // boxes a label stays out of: the legend and the scale bar (drawn after, on top)
  const legTop = size - 16 - 5 * 19 - 10;
  const blocked = [[0, legTop - 4, 252, size], [size - 32 - 50 / mPerPx - 6, size - 62, size, size]];
  const free = (q) => !blocked.some(([x0, y0, x1, y1]) => q[0] >= x0 && q[0] <= x1 && q[1] >= y0 && q[1] <= y1);
  for (const [name, { px }] of names) {
    const pts = densify(px, 3), half = name.length * 3.4 + 5;     // about 6.8 px a character at 11 px
    const order = []; const mid = Math.floor(pts.length / 2);
    for (let k = 0; k < pts.length; k += 6) { if (mid + k < pts.length) order.push(mid + k); if (k && mid - k >= 0) order.push(mid - k); }
    for (const i of order) {
      const a = pts[Math.max(0, i - 3)], b = pts[Math.min(pts.length - 1, i + 3)];
      let ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
      if (ang > Math.PI / 2) ang -= Math.PI; else if (ang < -Math.PI / 2) ang += Math.PI;
      const ux = Math.cos(ang), uy = Math.sin(ang), p = pts[i];
      const samples = [-1, -0.5, 0, 0.5, 1].map((f) => [p[0] + ux * half * f, p[1] + uy * half * f]);
      if (!samples.every((q) => q[0] > 6 && q[0] < size - 6 && q[1] > 66 && q[1] < size - 20)) continue;
      if (!samples.every((q) => free(q) && far(q, avoid, 26) && far(q, labelPts, 14))) continue;
      labelPts.push(...samples);
      const deg = (ang * 180 / Math.PI).toFixed(1);
      L.push(`<text x="${p[0].toFixed(1)}" y="${p[1].toFixed(1)}" dy="3.8" font-size="11" text-anchor="middle" transform="rotate(${deg} ${p[0].toFixed(1)} ${p[1].toFixed(1)})" fill="#3b3b3b" stroke="#ffffff" stroke-width="3" paint-order="stroke">${esc(name)}</text>`);
      break;
    }
  }

  // the car: a pin, its tip on the car's position
  const [px, py] = C;
  L.push(`<ellipse cx="${px}" cy="${py}" rx="6" ry="2.5" fill="#000000" opacity="0.25"/>`);
  L.push(`<path d="M${px},${py} C${px - 4},${py - 10} ${px - 13},${py - 17} ${px - 13},${py - 27} A13,13 0 1 1 ${px + 13},${py - 27} C${px + 13},${py - 17} ${px + 4},${py - 10} ${px},${py} Z" fill="#c0392b" stroke="#ffffff" stroke-width="2.5" stroke-linejoin="round"/>`);
  L.push(`<circle cx="${px}" cy="${py - 27}" r="5" fill="#ffffff"/>`);
  // title, legend, scale, attribution
  if (title) L.push(`<rect x="0" y="0" width="${size}" height="${subtitle ? 56 : 36}" fill="#ffffff" opacity="0.94"/><text x="14" y="24" font-size="18" font-weight="bold" fill="#1d1d1f">${esc(title)}</text>`);
  if (subtitle) L.push(`<text x="14" y="45" font-size="12.5" fill="#555">${esc(subtitle)}</text>`);
  const lg = [['clear', 'no sweeping for 5+ days'], ['soon', 'sweeping in 2-4 days'], ['sweep', 'sweeping today / tomorrow'], ['unknown', 'schedule unknown']];
  const ly = size - 16 - (lg.length + 1) * 19;
  L.push(`<rect x="10" y="${ly - 10}" width="236" height="${(lg.length + 1) * 19 + 14}" rx="6" fill="#ffffff" opacity="0.94"/>`);
  lg.forEach(([k, t], i) => { const y = ly + i * 19; L.push(`<line x1="20" y1="${y + 4}" x2="34" y2="${y + 4}" stroke="${PALE[k]}" stroke-width="5" stroke-linecap="round"/><line x1="36" y1="${y + 4}" x2="50" y2="${y + 4}" stroke="${COLORS[k]}" stroke-width="7" stroke-linecap="round"/><text x="58" y="${y + 8}" font-size="12" fill="#333">${t}</text>`); });
  { const y = ly + lg.length * 19; L.push(`<text x="20" y="${y + 8}" font-size="11.5" fill="#555">bold: the car's curb · pale: the others</text>`); }
  const bar = 50 / mPerPx;
  L.push(`<rect x="${size - 32 - bar}" y="${size - 58}" width="${bar + 24}" height="30" rx="4" fill="#ffffff" opacity="0.85"/>`);
  L.push(`<line x1="${size - 20 - bar}" y1="${size - 34}" x2="${size - 20}" y2="${size - 34}" stroke="#333" stroke-width="2"/><text x="${size - 20 - bar / 2}" y="${size - 40}" font-size="11" text-anchor="middle" fill="#333">50 m</text>`);
  L.push(`<text x="${size - 10}" y="${size - 12}" font-size="10" text-anchor="end" fill="#666" stroke="${BG}" stroke-width="3" paint-order="stroke">© OpenStreetMap contributors</text>`);
  L.push('</svg>');
  return L.join('\n');
}

let resvg = null;
export async function svgToPng(svg) {
  resvg ||= (await import('@resvg/resvg-js')).Resvg;
  return new resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' }, background: BG }).render().asPng();
}
