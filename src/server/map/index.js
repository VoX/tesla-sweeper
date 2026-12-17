// The move-your-car map (VoX 2026-12-17): where the car is, and the nearby curbs it could move to, coloured by their
// next sweep, as a PNG for the DM, the car's own curb bold. map/nearby.js (OSM), map/sides.js (curbs),
// map/schedule.js (Recollect), map/render.js (SVG -> PNG). Any failure throws: the caller sends the text DM alone.
import { fetchNearby } from './nearby.js';
import { curbsNear } from './sides.js';
import { scheduleCurbs, addDays } from './schedule.js';
import { moveMapSvg, svgToPng } from './render.js';

export const MAP_R = 200;
export const LOOKUPS = 48;   // the nearest curbs given a schedule (the rest are not drawn); each address cached a week

/** the curbs with own: true on the car's curb, the nearest block of its street and side (drawn bold) */
export function markOwn(scheduled, { carStreet = null, carSide = null } = {}) {
  const mine = carStreet ? scheduled.filter((c) => c.street === carStreet && c.parity === carSide) : [];
  const ownCurb = mine.length ? mine.reduce((a, b) => (b.distM < a.distM ? b : a)) : null;
  return scheduled.map((c) => ({ ...c, own: c === ownCurb }));
}

/**
 * { lat, lng, todayET, pastNoon (the cron's noon / evening runs), carStreet, carSide (the car's own curb, left out of the
 *   curb, drawn bold), title, subtitle, signal (stops Overpass and Recollect: the DM's budget) } -> { png (Buffer), svg, curbs }
 * deps: injectable for tests ({ fetchNearby, scheduleCurbs, svgToPng })
 */
export async function buildMoveMap({ lat, lng, todayET, pastNoon = false, carStreet = null, carSide = null, title = '', subtitle = '', signal }, deps = {}) {
  const D = { fetchNearby, scheduleCurbs, svgToPng, ...deps };
  const near = await D.fetchNearby(lat, lng, { signal });
  const car = { lat, lng };
  const curbs = curbsNear({ streets: near.streets, buildings: near.addressed, car });
  if (!curbs.length) throw new Error('no curbs with OSM house numbers near the car');
  // after noon the day's 8 AM - 12 PM sweep is over: a curb swept today is clear until its next one
  const scheduled = await D.scheduleCurbs(curbs, { today: todayET, from: pastNoon ? addDays(todayET, 1) : todayET, limit: LOOKUPS, signal });
  const drawn = markOwn(scheduled, { carStreet, carSide });
  const svg = moveMapSvg({ car, R: MAP_R, streets: near.streets, buildings: near.buildings, curbs: drawn, title, subtitle });
  signal?.throwIfAborted();
  return { png: await D.svgToPng(svg), svg, curbs: drawn };
}
