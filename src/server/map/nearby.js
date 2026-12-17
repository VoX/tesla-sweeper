// The move map's OSM data: named drivable streets and buildings round the car, one Overpass query (out geom), and
// the addressed buildings' centroids for map/sides.js.
//
// Overpass is often busy (2026-12-17: overpass-api.de 502 "at capacity" twice before a 34 s answer; the kumi /
// private.coffee mirrors both "No such file /opt/osm/db"), and the map is drawn at cron time, so: the query is per
// grid cell (3 decimals, about 110 x 80 m) with the radius padded to cover any car inside the cell, and each cell's
// answer is kept on disk (data/map-cache/, 30 days: streets and buildings change on the order of months). A car
// parked in its usual spots never waits on Overpass. A miss retries with backoff inside a fixed budget; past it the
// caller sends the DM without a map.
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UA } from '../util/fetch.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.SWEEPER_DATA_DIR || join(__dirname, '..', '..', '..', 'data');
export const CACHE_DIR = join(DATA_DIR, 'map-cache');

export const DRIVABLE = '^(residential|primary|secondary|tertiary|unclassified|living_street|trunk|primary_link|secondary_link|tertiary_link|trunk_link)$';
export const CELL = 1e-3;            // degrees; the cache key rounds to this
export const FETCH_R = 270;          // metres round the cell centre: the map's 200 + the cell's half-diagonal (~70)
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ATTEMPT_MS = 45000;            // one Overpass call (it queues before running; 34 s seen)
const BACKOFF_MS = [0, 5000, 15000];  // three tries, ~2.5 min worst case

const mem = new Map();

/** the cache cell for a point: its key and centre */
export function cellOf(lat, lng) {
  const cLat = Math.round(lat / CELL) * CELL, cLng = Math.round(lng / CELL) * CELL;
  return { key: `${cLat.toFixed(3)},${cLng.toFixed(3)}`, lat: +cLat.toFixed(3), lng: +cLng.toFixed(3) };
}

/** the Overpass query for a radius round (lat, lng) */
export function nearbyQuery(lat, lng, R) {
  return `[out:json][timeout:25];(way(around:${R},${lat},${lng})[highway~"${DRIVABLE}"][name];way(around:${R},${lat},${lng})["building"];);out geom;`;
}

/** Overpass JSON -> { streets: [{ name, geom }], buildings: [{ outline }], addressed: [{ num, street, lat, lng }] } */
export function parseNearby(json) {
  const streets = [], buildings = [], addressed = [];
  for (const e of json?.elements || []) {
    if (e.type !== 'way' || !Array.isArray(e.geometry) || e.geometry.length < 2) continue;
    const geom = e.geometry.filter((n) => n && Number.isFinite(n.lat) && Number.isFinite(n.lon)).map((n) => ({ lat: n.lat, lng: n.lon }));
    if (geom.length < 2) continue;
    const t = e.tags || {};
    if (t.highway) { if (t.name) streets.push({ name: t.name, geom }); continue; }
    if (!t.building) continue;
    buildings.push({ outline: geom });
    const m = String(t['addr:housenumber'] || '').match(/^(\d+)/);
    if (m && t['addr:street']) {
      // the outline's vertex mean (a closed way repeats its first node: drop it so it is not counted twice)
      const ring = geom.length > 2 && geom[0].lat === geom[geom.length - 1].lat && geom[0].lng === geom[geom.length - 1].lng ? geom.slice(0, -1) : geom;
      const lat = ring.reduce((a, p) => a + p.lat, 0) / ring.length, lng = ring.reduce((a, p) => a + p.lng, 0) / ring.length;
      addressed.push({ num: parseInt(m[1], 10), street: t['addr:street'], lat, lng });
    }
  }
  return { streets, buildings, addressed };
}

function readDisk(key) {
  try {
    const j = JSON.parse(readFileSync(join(CACHE_DIR, `${key}.json`), 'utf8'));
    return j && Date.now() - j.at < TTL_MS ? j : null;
  } catch { return null; }
}
function writeDisk(key, value) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
    const f = join(CACHE_DIR, `${key}.json`), tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), value }), { mode: 0o600 });
    renameSync(tmp, f);
  } catch (e) { console.warn('[map] cache write failed:', e.message); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * the OSM data round (lat, lng), from the cell cache or Overpass.
 * deps (tests): { fetch, sleep, now }
 */
export async function fetchNearby(lat, lng, { fetch: f = globalThis.fetch, sleep: wait = sleep, cache = true } = {}) {
  const cell = cellOf(lat, lng);
  const m = cache && mem.get(cell.key);
  if (m && Date.now() - m.at < TTL_MS) return m.value;
  const d = cache && readDisk(cell.key);
  if (d) { mem.set(cell.key, d); return d.value; }
  const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(nearbyQuery(cell.lat, cell.lng, FETCH_R))}`;
  let last;
  for (const back of BACKOFF_MS) {
    if (back) await wait(back);
    try {
      const res = await f(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(ATTEMPT_MS) });
      if (!res.ok) { last = new Error(`Overpass ${res.status}`); continue; }
      const json = await res.json();
      // a 200 can carry a server-side error (the mirrors' "runtime error") and no elements: not cacheable
      if (json?.remark && /error/i.test(json.remark) && !(json.elements || []).length) { last = new Error(`Overpass: ${json.remark.slice(0, 120)}`); continue; }
      const value = parseNearby(json);
      if (cache) {
        if (mem.size >= 200) mem.delete(mem.keys().next().value);
        mem.set(cell.key, { at: Date.now(), value });
        writeDisk(cell.key, value);
      }
      return value;
    } catch (e) { last = e; }
  }
  throw last || new Error('Overpass unavailable');
}
export function _resetNearbyCache() { mem.clear(); }
