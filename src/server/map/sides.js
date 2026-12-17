// The move map's street sides (pure: no network). From OSM's nearby named drivable streets and addressed buildings,
// a street's two curbs are told apart the way integrations/overpass.js whichSide does for the car's own curb: a
// building's side of the street line (cross-product sign) voted against its house-number parity. Lat/lng are
// treated as planar at street scale, as overpass.js does (a cross product's sign survives scaling one axis).
//
// Per WAY, not per street: a street is often several OSM ways, digitised either way round, and a divided road is two
// one-way carriageways drawn in their travel directions (so one runs against the other). Each way's odd side is
// voted by the buildings nearest that way; a way with no buildings of its own (a short piece, a bridge) takes its
// side from the nearest decided way of the street by comparing their local directions.
//
// A curb is one BLOCK of one side of a street (map/schedule.js looks its schedule up by its address nearest the car,
// and a schedule is a block's): a way between junctions with other streets, at most BLOCK_CAP_M each way from that
// address. Every block with a numbered house on that side is a curb (VoX 12-17: sides that could be coloured were
// missing when each side of a street got only its block nearest the car).
import { projectPointToSegment, crossSign, haversineMeters } from '../integrations/overpass.js';

export const BLOCK_CAP_M = 120;

/** the nearest point of a polyline ([{lat,lng}]) to P -> { dist (deg), foot, i (segment index), seg: [A, B] } */
export function nearestOnLine(P, line) {
  let best = null;
  for (let i = 0; i < line.length - 1; i++) {
    const r = projectPointToSegment(P, line[i], line[i + 1]);
    if (!best || r.dist < best.dist) best = { ...r, i, seg: [line[i], line[i + 1]] };
  }
  return best;
}

const nodeKey = (p) => `${p.lat.toFixed(7)},${p.lng.toFixed(7)}`;
const metres = (a, b) => haversineMeters(a.lat, a.lng, b.lat, b.lng);
const lerp = (a, b, t) => ({ lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t });

/**
 * the block of `line` round the point `foot` on its segment i: walking out both ways from the foot, up to and
 * including the first vertex that is a junction (`isJunction`), the line's end, or `cap` metres along the line.
 */
export function blockAround(line, foot, i, isJunction, cap = BLOCK_CAP_M) {
  const walk = (dir) => {
    const pts = [];
    let prev = foot, run = 0, k = dir < 0 ? i : i + 1;
    while (k >= 0 && k < line.length) {
      const v = line[k], d = metres(prev, v);
      if (run + d > cap) { pts.push(lerp(prev, v, (cap - run) / d)); break; }
      pts.push(v);
      run += d;
      if (isJunction(v)) break;
      prev = v;
      k += dir;
    }
    return pts;
  };
  return [...walk(-1).reverse(), foot, ...walk(1)];
}

/** the vertex range [s, e] of the block holding segment i: from the junction at or before vertex i (else the start)
 *  to the junction after it (else the end) */
export function blockRange(line, i, isJunction) {
  let s = i, e = i + 1;
  while (s > 0 && !isJunction(line[s])) s--;
  while (e < line.length - 1 && !isJunction(line[e])) e++;
  return [s, e];
}

/**
 * streets: [{ name, geom: [{lat,lng}] }] (one entry per OSM way), buildings: [{ num, street, lat, lng }]
 * (addressed buildings' centroids), car: { lat, lng }
 * -> curbs, one per block per side: [{ street, parity: 'odd'|'even', rep: { num, lat, lng } (the block's building
 *    on that side nearest the car), distM (car to the block), ways: [{ geom (the block), sign: 1|-1 (the curb's side
 *    of geom: + left of its direction) }] }], nearest first. A street none of whose ways the buildings decide has none.
 */
export function curbsNear({ streets, buildings, car }) {
  const byName = new Map(), namesAt = new Map();
  for (const s of streets) {
    if (!s.name || !Array.isArray(s.geom) || s.geom.length < 2) continue;
    if (!byName.has(s.name)) byName.set(s.name, []);
    byName.get(s.name).push(s.geom);
    for (const p of s.geom) {
      const k = nodeKey(p);
      if (!namesAt.has(k)) namesAt.set(k, new Set());
      namesAt.get(k).add(s.name);
    }
  }
  const curbs = [];
  for (const [name, ways] of byName) {
    const isJunction = (p) => [...(namesAt.get(nodeKey(p)) || [])].some((n) => n !== name);
    // each building to its nearest way, and its side of that way
    const votes = ways.map(() => ({ oddLeft: 0, oddRight: 0 })), members = [];
    for (const b of buildings) {
      if (b.street !== name || !Number.isFinite(b.num)) continue;
      let best = null, w = -1;
      ways.forEach((line, k) => { const r = nearestOnLine(b, line); if (r && (!best || r.dist < best.dist)) { best = r; w = k; } });
      if (!best) continue;
      const s = crossSign(best.seg[0], best.seg[1], b);
      if (!s) continue;
      const odd = b.num % 2 === 1;
      if ((s > 0) === odd) votes[w].oddLeft++; else votes[w].oddRight++;
      members.push({ ...b, way: w, sign: s });
    }
    const oddSign = votes.map((v) => (v.oddLeft > v.oddRight ? 1 : v.oddRight > v.oddLeft ? -1 : 0));
    if (!oddSign.some(Boolean)) continue;
    // an undecided way: the nearest decided way's odd side, flipped if the two run opposite ways there
    oddSign.forEach((s, k) => {
      if (s) return;
      const line = ways[k], m = Math.floor((line.length - 1) / 2), mid = lerp(line[m], line[m + 1], 0.5);
      const dir = [line[m + 1].lng - line[m].lng, line[m + 1].lat - line[m].lat];
      let best = null;
      ways.forEach((other, j) => {
        if (!oddSign[j] || j === k) return;
        const r = nearestOnLine(mid, other);
        if (r && (!best || r.dist < best.r.dist)) best = { r, j };
      });
      if (!best) return;
      const [A, B] = best.r.seg, dot = dir[0] * (B.lng - A.lng) + dir[1] * (B.lat - A.lat);
      oddSign[k] = dot >= 0 ? oddSign[best.j] : -oddSign[best.j];
    });
    for (const parity of ['odd', 'even']) {
      const sideOf = (w) => (parity === 'odd' ? oddSign[w] : -oddSign[w]);
      // the curb's buildings: its parity, on its side of its own way (one on the wrong side for its number is noise)
      const mine = members.filter((b) => (b.num % 2 === 1) === (parity === 'odd') && b.sign === sideOf(b.way))
        .sort((a, b) => metres(car, a) - metres(car, b));
      // nearest first, so each block's first house is its address nearest the car; later houses on a block it has
      const seen = new Set();
      for (const rep of mine) {
        const line = ways[rep.way], at = nearestOnLine(rep, line);
        const key = `${rep.way}:${blockRange(line, at.i, isJunction).join('-')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const block = blockAround(line, at.foot, at.i, isJunction);
        const near = nearestOnLine(car, block);
        curbs.push({ street: name, parity, rep: { num: rep.num, lat: rep.lat, lng: rep.lng },
          distM: Math.round(metres(car, near.foot)), ways: [{ geom: block, sign: sideOf(rep.way) }] });
      }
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
