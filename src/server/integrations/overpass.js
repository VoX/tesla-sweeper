// OSM-based side detection. Picks the closest named drivable
// highway segment to a lat/lng, takes the 2D cross-product sign to know
// which side of A→B the pin is on, then takes the OSM buildings and address
// points on addr:street=<road> and tallies even-vs-odd house numbers per side to
// map cross sign → odd/even parity. Beats houseNum%2 when a car parks
// across from its own address.

import { fetchNearby } from '../map/nearby.js';

// Since 2026-12-17 the data comes from map/nearby.js: one Overpass query per ~100 m cell (named drivable streets,
// buildings and address points round it), kept on disk 30 days, tried on two servers with backoff. Before, every
// check made two Overpass queries of its own against one server with no backoff, and in the 60 days to 12-17 the
// service log had 205 '[fallback] OSM no-data' lines (128 Overpass 502, 77 timeouts) in 140 cron runs: the side was
// mostly the parity of the geocoded house number, which is often the house across the street (VoX 12-17: a car
// outside #12 called odd off #9). A car parked in its usual spots now never waits on Overpass.
// `signal` bounds the wait on a cache miss (check.js), after which the caller falls back as before.
export async function whichSide(lat, lng, { signal } = {}) {
  const near = await fetchNearby(lat, lng, { signal });
  return sideFromData(near, lat, lng);
}

const ROAD_M = 50, HOUSES_M = 80;

/**
 * The car's side from OSM data (pure): the nearest named drivable street segment within ROAD_M, the car's side of it
 * (cross-product sign), and that street's addressed buildings and address points within HOUSES_M of the foot voting
 * which side is even. near: map/nearby.js parseNearby's { streets: [{ name, geom, id }], addressed: [{ num, street,
 * lat, lng }] }. Same result fields as before the cell cache.
 */
export function sideFromData(near, lat, lng) {
  const P = { lat, lng };
  let best = null;
  for (const st of near?.streets || []) {
    const g = st.geom;
    for (let i = 0; i < g.length - 1; i++) {
      const r = projectPointToSegment(P, g[i], g[i + 1]);
      const m = haversineMeters(lat, lng, r.foot.lat, r.foot.lng);
      if (!best || m < best.m) best = { st, A: g[i], B: g[i + 1], m, ...r };
    }
  }
  if (!best || best.m > ROAD_M) return { side: 'unknown', error: 'no nearby roads in OSM' };

  const cross = crossSign(best.A, best.B, P);
  const wayName = best.st.name || '';
  const f = best.foot;
  const buildings = (near.addressed || []).filter((b) => b.street === wayName && Number.isFinite(b.num)
    && haversineMeters(f.lat, f.lng, b.lat, b.lng) <= HOUSES_M);

  let leftEven = 0, leftOdd = 0, rightEven = 0, rightOdd = 0;
  const leftBuildings = [], rightBuildings = [];
  for (const b of buildings) {
    const s = crossSign(best.A, best.B, b);
    if (s > 0) {
      leftBuildings.push(b);
      if (b.num % 2 === 0) leftEven++; else leftOdd++;
    } else if (s < 0) {
      rightBuildings.push(b);
      if (b.num % 2 === 0) rightEven++; else rightOdd++;
    }
  }
  // Vote-count which hypothesis fits the buildings observed: "left of
  // A→B is the even curb" gets one vote per left-even and one per right-
  // odd; the inverse hypothesis gets the mirror. Handles single-side-
  // data and corner-lot mixed addressing in one expression. Tie → null.
  const leftIsEven = leftEven + rightOdd;
  const leftIsOdd = leftOdd + rightEven;
  const evenSideSign = leftIsEven > leftIsOdd ? +1 : leftIsOdd > leftIsEven ? -1 : null;

  const side = (evenSideSign != null && cross !== 0)
    ? (cross === evenSideSign ? 'even' : 'odd')
    : 'unknown';

  // Closest building on each side — for response display.
  const nearestOf = (arr) => {
    let bb = null, bd = Infinity;
    for (const b of arr) {
      const d = haversineMeters(f.lat, f.lng, b.lat, b.lng);
      if (d < bd) { bd = d; bb = b; }
    }
    return bb ? bb.num : null;
  };
  const leftRep = nearestOf(leftBuildings);
  const rightRep = nearestOf(rightBuildings);
  const carNum = cross > 0 ? leftRep : cross < 0 ? rightRep : null;
  const oppositeNum = cross > 0 ? rightRep : cross < 0 ? leftRep : null;

  return {
    side,
    road_name: wayName || 'unknown',
    perpendicular_offset_m: Math.round(best.m * 10) / 10,
    cross_sign: cross,
    car_house_number: carNum,
    opposite_house_number: oppositeNum,
    buildings_seen: buildings.length,
    side_parity: { left_even: leftEven, left_odd: leftOdd, right_even: rightEven, right_odd: rightOdd },
    even_side: evenSideSign === +1 ? 'left of A→B' : evenSideSign === -1 ? 'right of A→B' : 'unknown',
    way_id: best.st.id ?? null,
    segment: { A: best.A, B: best.B, t: best.t, foot: best.foot },
  };
}

// Project P onto segment AB (lat/lng treated as planar — fine at street scale).
// Returns { dist, t (clamped 0..1), foot (the projection point) }.
export function projectPointToSegment(P, A, B) {
  const dx = B.lng - A.lng, dy = B.lat - A.lat;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) {
    return { dist: Math.hypot(P.lng - A.lng, P.lat - A.lat), t: 0, foot: { lat: A.lat, lng: A.lng } };
  }
  let t = ((P.lng - A.lng) * dx + (P.lat - A.lat) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const fx = A.lng + dx * t, fy = A.lat + dy * t;
  return { dist: Math.hypot(P.lng - fx, P.lat - fy), t, foot: { lat: fy, lng: fx } };
}

export function crossSign(A, B, P) {
  const dx = B.lng - A.lng, dy = B.lat - A.lat;
  const px = P.lng - A.lng, py = P.lat - A.lat;
  const c = dx * py - dy * px;
  return c > 0 ? 1 : c < 0 ? -1 : 0;
}


export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (d) => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat/2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng/2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
