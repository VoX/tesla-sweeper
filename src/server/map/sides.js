// The move map's street sides (pure: no network). From OSM's nearby named drivable streets and addressed buildings,
// each street's two curbs are told apart the way integrations/overpass.js whichSide does for the car's own curb: a
// building's side of the street line (cross-product sign) voted against its house-number parity. Each curb gets the
// address nearest the car on it (its schedule is looked up by that address, map/schedule.js) and the street's
// distance from the car. Lat/lng are treated as planar at street scale, as overpass.js does (a cross product's sign
// does not change when one axis is scaled).
//
// A street is often several OSM ways, and ways are digitised in either direction, so "left of the way" can mean
// opposite curbs on two ways of one street. orientWays turns them all one way first (chained through shared end
// nodes, the rest by direction against the longest), so one sign means one curb along the whole street.
import { projectPointToSegment, crossSign, haversineMeters } from '../integrations/overpass.js';

/** the nearest point of a polyline ([{lat,lng}]) to P -> { dist (deg), foot, seg: [A, B] } */
export function nearestOnLine(P, line) {
  let best = null;
  for (let i = 0; i < line.length - 1; i++) {
    const r = projectPointToSegment(P, line[i], line[i + 1]);
    if (!best || r.dist < best.dist) best = { ...r, seg: [line[i], line[i + 1]] };
  }
  return best;
}

const nodeKey = (p) => `${p.lat.toFixed(7)},${p.lng.toFixed(7)}`;
const lineLen = (L) => { let s = 0; for (let i = 1; i < L.length; i++) s += haversineMeters(L[i - 1].lat, L[i - 1].lng, L[i].lat, L[i].lng); return s; };

/** the ways of one street ([[{lat,lng}]]), each possibly reversed so they all run the same way */
export function orientWays(lines) {
  const n = lines.length;
  if (n < 2) return lines.slice();
  const out = lines.slice(), done = new Array(n).fill(false);
  let ref = 0;
  for (let i = 1; i < n; i++) if (lineLen(lines[i]) > lineLen(lines[ref])) ref = i;
  done[ref] = true;
  const queue = [ref];
  while (queue.length) {
    const a = queue.shift(), A = out[a], aS = nodeKey(A[0]), aE = nodeKey(A[A.length - 1]);
    for (let b = 0; b < n; b++) {
      if (done[b]) continue;
      const B = out[b], bS = nodeKey(B[0]), bE = nodeKey(B[B.length - 1]);
      if (bS === aE || bE === aS) { done[b] = true; queue.push(b); }
      else if (bE === aE || bS === aS) { out[b] = B.slice().reverse(); done[b] = true; queue.push(b); }
    }
  }
  const dir = (L) => [L[L.length - 1].lng - L[0].lng, L[L.length - 1].lat - L[0].lat];
  const r = dir(out[ref]);
  for (let b = 0; b < n; b++) {
    if (done[b]) continue;
    const d = dir(out[b]);
    if (d[0] * r[0] + d[1] * r[1] < 0) out[b] = out[b].slice().reverse();
  }
  return out;
}

/**
 * streets: [{ name, geom: [{lat,lng}] }] (one entry per OSM way; a name can span several ways)
 * buildings: [{ num, street, lat, lng }] (centroids of addressed buildings)
 * car: { lat, lng }
 * -> curbs: [{ street, parity: 'odd'|'even', sign: 1|-1 (left|right of the street's oriented ways), rep: { num, lat,
 *    lng } (the curb's building nearest the car), distM (car to the street), ways: [{ geom, sign }] }], nearest
 *    first. A street whose buildings do not settle which side is odd (a tie, or no numbers) has no curbs.
 */
export function curbsNear({ streets, buildings, car }) {
  const byName = new Map();
  for (const s of streets) {
    if (!s.name || !Array.isArray(s.geom) || s.geom.length < 2) continue;
    if (!byName.has(s.name)) byName.set(s.name, []);
    byName.get(s.name).push(s.geom);
  }
  const curbs = [];
  for (const [name, raw] of byName) {
    const lines = orientWays(raw);
    let oddLeft = 0, oddRight = 0;
    const placed = [];
    for (const b of buildings) {
      if (b.street !== name || !Number.isFinite(b.num)) continue;
      let best = null;
      for (const line of lines) { const r = nearestOnLine(b, line); if (r && (!best || r.dist < best.dist)) best = r; }
      if (!best) continue;
      const s = crossSign(best.seg[0], best.seg[1], b);
      if (!s) continue;
      const odd = b.num % 2 === 1;
      if ((s > 0) === odd) oddLeft++; else oddRight++;
      placed.push({ ...b, sign: s });
    }
    if (oddLeft === oddRight) continue;
    const oddSign = oddLeft > oddRight ? 1 : -1;
    let streetDist = Infinity;
    for (const line of lines) { const r = nearestOnLine(car, line); if (r) streetDist = Math.min(streetDist, haversineMeters(car.lat, car.lng, r.foot.lat, r.foot.lng)); }
    for (const parity of ['odd', 'even']) {
      const sign = parity === 'odd' ? oddSign : -oddSign;
      // the curb's buildings: its parity on its side (a building on the wrong side for its number is OSM noise)
      const mine = placed.filter((b) => (b.num % 2 === 1) === (parity === 'odd') && b.sign === sign);
      if (!mine.length) continue;
      mine.sort((a, b) => haversineMeters(car.lat, car.lng, a.lat, a.lng) - haversineMeters(car.lat, car.lng, b.lat, b.lng));
      curbs.push({ street: name, parity, sign, rep: { num: mine[0].num, lat: mine[0].lat, lng: mine[0].lng },
        distM: Math.round(streetDist), ways: lines.map((geom) => ({ geom, sign })) });
    }
  }
  curbs.sort((a, b) => a.distM - b.distM || a.street.localeCompare(b.street) || (a.parity < b.parity ? -1 : 1));
  return curbs;
}

/** a curb's status from its next sweep: 'sweep' today or tomorrow, 'soon' within 4 days, else 'clear' */
export function curbStatus(nextDate, todayET) {
  if (!nextDate) return 'clear';
  const d = Math.round((Date.parse(nextDate + 'T12:00:00Z') - Date.parse(todayET + 'T12:00:00Z')) / 86400000);
  return d <= 1 ? 'sweep' : d <= 4 ? 'soon' : 'clear';
}
