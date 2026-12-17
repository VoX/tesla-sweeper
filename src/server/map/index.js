// The move-your-car map (VoX 2026-12-17): where the car is, and the nearby curbs it could move to, coloured by their
// next sweep, as a PNG for the DM, plus the numbered list the DM prints. map/nearby.js (OSM), map/sides.js (curbs),
// map/schedule.js (Recollect), map/render.js (SVG -> PNG). Any failure throws: the caller sends the text DM alone.
import { fetchNearby } from './nearby.js';
import { curbsNear } from './sides.js';
import { scheduleCurbs, addDays } from './schedule.js';
import { moveMapSvg, svgToPng } from './render.js';
import { formatDay } from '../notifications/planner.js';

export const MAP_R = 200, PICKS = 3;
export const LOOKUPS = 48;   // the nearest curbs given a schedule (the rest are not drawn); each address cached a week

/** the curbs worth moving to, numbered: not the car's own curb (the nearest block of its street and side), clear,
 *  nearest first; at most PICKS */
export function pickCurbs(scheduled, { carStreet = null, carSide = null } = {}) {
  const mine = carStreet ? scheduled.filter((c) => c.street === carStreet && c.parity === carSide) : [];
  const ownCurb = mine.length ? mine.reduce((a, b) => (b.distM < a.distM ? b : a)) : null;
  const own = (c) => c === ownCurb;
  // clear only (no sweep for 5+ days): an amber curb can sweep the same morning as the car's own, which would
  // contradict the DM; amber curbs are still drawn
  const picks = scheduled.filter((c) => !own(c) && c.status === 'clear').sort((a, b) => a.distM - b.distM).slice(0, PICKS);
  const n = new Map(picks.map((c, i) => [c, i + 1]));
  return { curbs: scheduled.map((c) => ({ ...c, n: n.get(c) ?? null, own: own(c) })), picks };
}

/** the DM's list: "1. Elm Street, even side near #12 (~60 m): next sweep Fri, Dec 25" (the house names the block) */
export function pickLines(picks) {
  return picks.map((c, i) => {
    const when = c.next ? `next sweep ${formatDay(c.next.date)}` : 'no sweeping in the next 30 days';
    return `${i + 1}. ${c.street}, ${c.parity} side near #${c.rep.num} (~${Math.max(10, Math.round(c.distM / 10) * 10)} m): ${when}`;
  });
}

/**
 * { lat, lng, todayET, pastNoon (the cron's noon / evening runs), carStreet, carSide (the car's own curb, left out of the
 *   picks), title, subtitle, signal (stops Overpass and Recollect: the DM's budget) } -> { png (Buffer), lines (string[]), picks, curbs }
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
  const { curbs: drawn, picks } = pickCurbs(scheduled, { carStreet, carSide });
  const svg = moveMapSvg({ car, R: MAP_R, streets: near.streets, buildings: near.buildings, curbs: drawn, title, subtitle });
  signal?.throwIfAborted();
  return { png: await D.svgToPng(svg), svg, lines: pickLines(picks), picks, curbs: drawn };
}
