// Each curb's next sweep, by the address nearest the car on it (map/sides.js rep), through the same Recollect calls
// sweep/check.js makes for the car's own address. A Recollect address's events carry flags for both curbs of its
// block (EVEN / ODD / both), so a curb's sweeps are its own parity's and the whole-street ones.
//
// Recollect's address-suggest is fuzzy, so a suggestion only counts if it is the same house number on the same
// street ("22 Elm Pl, Somerville" for "22 Elm Place"). A number Recollect does not index falls back to the nearest
// same-parity numbers (+-2, +-4, +-6), as check.js nearestSameSideAddress does for the car's own address.
// Cached 7 days per address, fetched for 45 days ahead and filtered at read time: schedules are set for the season.
import { suggestAddress, fetchSweepEvents, parseSweepFlags } from '../integrations/recollect.js';

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OFFSETS = [0, 2, -2, 4, -4, 6, -6];
const AHEAD_DAYS = 45, WINDOW_DAYS = 30;
const cache = new Map();
export const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

const SUFFIX = { street: 'st', avenue: 'ave', av: 'ave', place: 'pl', road: 'rd', terrace: 'ter', terr: 'ter', court: 'ct',
  square: 'sq', circle: 'cir', lane: 'ln', drive: 'dr', boulevard: 'blvd', parkway: 'pkwy', highway: 'hwy', park: 'park',
  way: 'way', row: 'row', extension: 'ext', north: 'n', south: 's', east: 'e', west: 'w' };
/** "Elm Place" / "22 Elm Pl, Somerville" -> "elm pl" */
export function streetKey(s) {
  return String(s || '').toLowerCase().split(',')[0].replace(/^\s*\d+[a-z]?\s+/, '').replace(/[.']/g, '')
    .split(/\s+/).filter(Boolean).map((w) => SUFFIX[w] || w).join(' ');
}
/** does a Recollect suggestion name exactly house `num` on `street`? */
export function sameAddress(name, num, street) {
  const m = String(name || '').match(/^\s*(\d+)/);
  return !!m && +m[1] === num && streetKey(name) === streetKey(street);
}

/** the sweep events for a curb's address over [today, today + 45], or null if Recollect knows no house near it.
 *  A cache hit from an earlier day still covers [today, its day + 45], over 30 days ahead for the 7-day TTL. */
async function eventsFor(num, street, today, deps, signal) {
  const key = `${num} ${street}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let place = null;
  for (const d of OFFSETS) {
    signal?.throwIfAborted();
    const n = num + d;
    if (n <= 0) continue;
    place = (await deps.suggestAddress(`${n} ${street}`)).find((s) => sameAddress(s.name, n, street)) || null;
    if (place) break;
  }
  const value = place ? { name: place.name, events: deps.parseSweepFlags(await deps.fetchSweepEvents(place.place_id, today, addDays(today, AHEAD_DAYS))) } : null;
  if (cache.size >= 2000) cache.delete(cache.keys().next().value);
  cache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * curbs (map/sides.js) -> the same curbs with next: { date, time } | null (the curb's next sweep), status ('known' |
 * 'unknown': whether Recollect knows a house on it) and place (the Recollect address used); index.js bandCurbs colours them. Events before `from` do not count (the cron passes tomorrow
 * after noon: the day's 8 AM - 12 PM sweep is over) or after from + 30. Status is counted from `today`. At most
 * `limit` curbs are looked up, nearest first, 3 at a time; `signal` stops the lookups (the DM's map budget).
 */
export async function scheduleCurbs(curbs, { today, from = today, limit = 10, signal, deps = { suggestAddress, fetchSweepEvents, parseSweepFlags } }) {
  const todo = curbs.slice(0, limit), out = new Array(todo.length);
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      signal?.throwIfAborted();
      const k = i++, c = todo[k];
      try {
        const got = await eventsFor(c.rep.num, c.street, today, deps, signal);
        if (!got) { out[k] = { ...c, next: null, status: 'unknown', place: null }; continue; }
        const last = addDays(from, WINDOW_DAYS);
        const mine = got.events.filter((e) => (e.side === c.parity || e.side === 'both') && e.date >= from && e.date <= last).sort((a, b) => (a.date < b.date ? -1 : 1));
        out[k] = { ...c, next: mine[0] ? { date: mine[0].date, time: mine[0].time } : null, status: 'known', place: got.name };
      } catch (e) {
        if (signal?.aborted) throw e;
        out[k] = { ...c, next: null, status: 'unknown', place: null, error: e.message };
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return out;
}
export function _resetScheduleCache() { cache.clear(); }
